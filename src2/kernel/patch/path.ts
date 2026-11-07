/**
 * PlanPath —— patch 的层级寻址语法（设计 §6.3 稳定寻址）
 *
 * 语法（`/` 分段，`:` 标记槽位）：
 *
 *   hit.rerank                            顶层节点（步骤或 Region）
 *   multi-hop:body/query.rewrite          进入 Region 的槽位后再取节点
 *   multi-hop:init                        槽位本身是目标（单步槽位的 setParams）
 *   multi-hop:terminate/gainBelow         Loop 终止规则（数据数组，仅 remove，P3-D4）
 *   call-to-search:subplan/query.parse    SubPlan 透传：斜杠之后是子计划自身的路径
 *   multi-hop:body/variants               嵌套 Region 本身（setPolicy）
 *
 * 为什么用冒号标记槽位，而不是独立分段（`multi-hop/body/query.rewrite`）或点号后缀
 * （`multi-hop.body/query.rewrite`）：
 *   - 节点 id 是点分命名（`query.rewrite` / `twohop.mergeState` / `retrieve.hybrid`）。
 *     独立分段会让 `body` 看起来像一个节点 id（它其实是结构槽位）；
 *     点号后缀则与 id 自身的 `.` 同形，无法与"一个叫 multi-hop.body 的节点"区分。
 *   - `:` 不出现在节点 id、契约标签（`query.spec@1`）与投影路径（`$.currentQuery`）里，
 *     因此"段里带 `:` ⇒ `<regionId>:<slot>`"是一条无歧义的规则：
 *       非尾段必须带槽位（层级只能经 Region 槽位下钻）；
 *       尾段带槽位即"目标是槽位本身"。
 *   - 槽位名是闭集，写错在解析期就报出合法集合，而不是运行期"找不到节点"。
 *
 * 模板升级不得无提示改变已有路径（§6.3）；本文件的解析器是唯一语法来源，
 * 生产者用下面的 helper 构造路径，避免各处手写字面量。
 */
import { ContractViolation } from "../../probes/schema-proto";

/** Region 槽位名（闭集）：结构位置，不是节点 */
export const REGION_SLOTS = [
  "body",
  "branch",
  "init",
  "expand",
  "reduce",
  "terminate",
  "subplan",
] as const;
export type RegionSlot = (typeof REGION_SLOTS)[number];
export const REGION_SLOT_LIST = REGION_SLOTS.join(", ");

export function isRegionSlot(v: string): v is RegionSlot {
  return (REGION_SLOTS as ReadonlyArray<string>).includes(v);
}

/** 一段：节点 id；若形如 `<regionId>:<slot>` 则带槽位 */
export interface PathSeg {
  readonly id: string;
  readonly slot?: RegionSlot;
}

/** 非尾段：必定带槽位（parsePlanPath 保证，并体现在类型上） */
export interface SlotSeg {
  readonly id: string;
  readonly slot: RegionSlot;
}

export interface PlanPath {
  readonly raw: string;
  /** 全部 `/` 分段原文（透传子计划时按索引重建剩余路径） */
  readonly parts: ReadonlyArray<string>;
  /** 下钻段（除尾段）：每段都是 `<regionId>:<slot>` */
  readonly hops: ReadonlyArray<SlotSeg>;
  /** 尾段：纯 id = 节点或规则 kind；带槽位 = 槽位本身是目标 */
  readonly tail: PathSeg;
}

/** 解析 patch.node；语法错误以 ContractViolation(phase: "compile") 抛出（副作用前） */
export function parsePlanPath(raw: string): PlanPath {
  const parts = raw.split("/");
  const segs = parts.map((part, i) => parseSeg(raw, part, i === parts.length - 1));
  return {
    raw,
    parts,
    hops: segs.slice(0, -1) as ReadonlyArray<SlotSeg>,
    tail: segs[segs.length - 1],
  };
}

function parseSeg(raw: string, part: string, isTail: boolean): PathSeg {
  if (part.length === 0) {
    invalid(raw, "empty segment (check leading/trailing/repeated \"/\")");
  }
  const colon = part.indexOf(":");
  if (colon < 0) {
    if (!isTail) {
      invalid(raw, `segment "${part}" must be "<regionId>:<slot>" (slots: ${REGION_SLOT_LIST})`);
    }
    return { id: part };
  }
  const id = part.slice(0, colon);
  const slot = part.slice(colon + 1);
  if (id.length === 0 || slot.length === 0 || part.includes(":", colon + 1)) {
    invalid(raw, `segment "${part}" must be exactly "<regionId>:<slot>"`);
  }
  if (!isRegionSlot(slot)) {
    invalid(raw, `unknown region slot "${slot}" in segment "${part}" (expected one of: ${REGION_SLOT_LIST})`);
  }
  return { id, slot };
}

/**
 * 某个下钻段之后的剩余路径（SubPlan 透传：斜杠之后是子计划自身的路径）。
 * hopIndex 既是 `hops` 索引也是 `parts` 索引。
 */
export function innerPathAfter(path: PlanPath, hopIndex: number): string {
  return path.parts.slice(hopIndex + 1).join("/");
}

// ─────────────────────────────────────────────────────────────────────────────
// 生产者 helper（避免各处手写语法字面量）
// ─────────────────────────────────────────────────────────────────────────────

/** `<regionId>:<slot>`（槽位本身是目标，如 init/expand/reduce 的 setParams） */
export function regionSlotPath(regionId: string, slot: RegionSlot): string {
  return `${regionId}:${slot}`;
}

/** `<regionId>:terminate/<ruleKind>`（终止规则不是节点，单独寻址；仅 remove，P3-D4） */
export function terminateRulePath(regionId: string, ruleKind: string): string {
  return `${regionSlotPath(regionId, "terminate")}/${ruleKind}`;
}

/** 抛 ContractViolation（phase: compile，副作用前）；返回 never 便于类型收窄 */
function invalid(raw: string, detail: string): never {
  throw new ContractViolation({
    message: `patch path "${raw}" invalid: ${detail}`,
    phase: "compile",
    contractId: raw,
  });
}
