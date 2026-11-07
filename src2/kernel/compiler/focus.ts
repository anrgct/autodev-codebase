/**
 * Focus lens —— Loop body 的 State 投影适配器（设计 §4.5 / P3-D2 / D19 / CR-S12）
 *
 * 编译器为每条 FocusBinding 生成 get/set lens：
 *   get: (state) => state[field]        —— 把 State 投影为节点声明的输入契约
 *   set: (state, out) => ({...state, [field]: out})  —— 输出写回指定字段
 * 根路径 `$.`：get = 恒等，set = 整体替换（body 尾节点回写完整 State）。
 *
 * 契约校验沿用 D12 精确相等：read 字段契约 === 节点声明输入契约；
 * write 字段契约 === 节点声明输出契约（write `$.` 时 === State 契约）。
 * 路径限制为顶层字段（`$.field`）——阶段 3 领域 State 均为扁平结构；
 * 嵌套路径需求出现时再扩展（P3-D2 试金石判定范围）。
 */
import { ContractViolation } from "../../probes/schema-proto";
import { contractLabel, type ContractRef } from "../../contracts/contract";
import type { FocusBinding, LoopRegion, StateFieldDef } from "../plan/region";
import type { AnyStepDeclaration } from "../step/api";

/** 编译期生成的 lens（执行器用它包装 body 步骤） */
export interface FocusLens {
  readonly nodeId: string;
  readonly get: (state: unknown) => unknown;
  readonly set: (state: unknown, output: unknown) => unknown;
}

/** 解析 State 字段路径：`$.` → null（根）；`$.field` → field；其余 → 编译期错误 */
export function parseFieldPath(path: string, nodeId: string, what: string): string | null {
  if (path === "$." || path === "$") return null;
  if (path.startsWith("$.") && !path.slice(2).includes(".")) {
    const field = path.slice(2);
    if (field.length > 0) return field;
  }
  throw new ContractViolation({
    message: `focus ${what} path "${path}" on node "${nodeId}" must be "$." (root) or "$.field" (top-level field)`,
    phase: "compile",
    contractId: nodeId,
  });
}

/** 字段契约查找（fields 表；根路径返回 state 契约） */
export function fieldContract(
  region: LoopRegion,
  field: string | null,
): ContractRef {
  if (field === null) return region.state;
  const f = region.fields.find((x) => x.key === field);
  if (!f) {
    throw new ContractViolation({
      message: `focus path references unknown state field "${field}" (loop "${region.id}"); declared fields: ${region.fields.map((x) => x.key).join(", ") || "(none)"}`,
      phase: "compile",
      contractId: region.id,
    });
  }
  return f.contract;
}

/** D12 精确相等断言（focus 专用错误信息） */
function assertExact(
  actual: ContractRef,
  expected: ContractRef,
  nodeId: string,
  what: string,
): void {
  if (actual.contractId !== expected.contractId || actual.version !== expected.version) {
    throw new ContractViolation({
      message: `focus ${what} contract mismatch on node "${nodeId}": state path is ${contractLabel(actual)} but node declares ${contractLabel(expected)} (D12 exact equality)`,
      phase: "compile",
      contractId: expected.contractId,
    });
  }
}

/**
 * 生成全部 body 节点的 lens 并完成契约校验（P3-D2 试金石）。
 *
 * 规则：
 *   - body 内每个节点恰好一条 focus 绑定；
 *   - 每条绑定引用的节点必须存在于 body；
 *   - read/write 路径顶层字段或根；
 *   - read 字段契约 === 节点输入契约；write 字段契约 === 节点输出契约；
 *   - write 路径互异（多节点写同一路径 → 编译期错误，设计 §4.5）。
 *
 * @param declsById body 节点 id → 已解析声明
 */
export function compileFocusLenses(
  region: LoopRegion,
  declsById: ReadonlyMap<string, AnyStepDeclaration>,
): ReadonlyArray<FocusLens> {
  // fields 键唯一
  const seenFields = new Set<string>();
  for (const f of region.fields as ReadonlyArray<StateFieldDef>) {
    if (seenFields.has(f.key)) {
      throw new ContractViolation({
        message: `loop "${region.id}" declares duplicate state field "${f.key}"`,
        phase: "compile",
        contractId: region.id,
      });
    }
    seenFields.add(f.key);
  }

  // 绑定与 body 节点一一对应
  const byNode = new Map(region.focus.map((b) => [b.node, b]));
  for (const nodeId of declsById.keys()) {
    if (!byNode.has(nodeId)) {
      throw new ContractViolation({
        message: `loop "${region.id}" body node "${nodeId}" has no focus binding (every body node needs exactly one, P3-D2)`,
        phase: "compile",
        contractId: nodeId,
      });
    }
  }
  const seenWrite = new Map<string, string>(); // write path → nodeId
  const lenses: FocusLens[] = [];
  for (const binding of region.focus) {
    const decl = declsById.get(binding.node);
    if (!decl) {
      throw new ContractViolation({
        message: `focus binding references unknown body node "${binding.node}" (loop "${region.id}")`,
        phase: "compile",
        contractId: binding.node,
      });
    }
    // write 路径互异
    const prev = seenWrite.get(binding.write);
    if (prev !== undefined) {
      throw new ContractViolation({
        message: `focus write path conflict: nodes "${prev}" and "${binding.node}" both write "${binding.write}" (loop "${region.id}")`,
        phase: "compile",
        contractId: binding.node,
      });
    }
    seenWrite.set(binding.write, binding.node);

    // 契约精确相等（D12）
    const readField = parseFieldPath(binding.read, binding.node, "read");
    const writeField = parseFieldPath(binding.write, binding.node, "write");
    assertExact(fieldContract(region, readField), decl.input, binding.node, "read");
    assertExact(fieldContract(region, writeField), decl.output, binding.node, "write");

    lenses.push(makeLens(binding, readField, writeField));
  }
  return lenses;
}

/** 从绑定构造 lens（路径已校验） */
export function makeLens(
  binding: FocusBinding,
  readField: string | null,
  writeField: string | null,
): FocusLens {
  return {
    nodeId: binding.node,
    get: readField === null ? (s) => s : (s) => (s as Record<string, unknown>)?.[readField],
    set:
      writeField === null
        ? (_s, out) => out
        : (s, out) => ({ ...(s as Record<string, unknown>), [writeField]: out }),
  };
}
