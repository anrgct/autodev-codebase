/**
 * RunFacts —— 跨步骤只读事实表（设计 §5.5 / D17 / D20 / P3-D3）
 *
 * Sequence 是单值左折叠，但后段步骤常需要前段的产物：
 *   - retrieve.hybrid 需要 QuerySpec（limit/minScore/pathFilters 来源）
 *   - hit.rerank / hit.spanScore 需要查询文本
 *   - result.assemble 需要 limit
 *
 * RunFacts 与主值分离，避免为传递上游产物而膨胀 HitSet（D17 stopgap 清偿）。
 *
 * 阶段 3 语义（P3-D3）：
 *   - 实现为 immutable 层叠表（作用域链）：Region 开启时 push 新层、结束 pop，
 *     读取沿链向上——"Region 内发布的事实在 Region 结束后失效"（§5.5）由
 *     结构保证而非删除操作；
 *   - 发布：StepDeclaration 声明 publishes（fact 键 + 从输出的投影路径），
 *     Fold 在步骤成功后统一写入；同键重复发布 → 编译期错误（PlanCompiler）；
 *   - 读取：步骤经 reads 声明，PlanCompiler 校验每个 reads 键在该节点之前
 *     必被发布（patch 删除唯一发布者 → 编译期报错而非运行期 undefined）；
 *   - Region body/branch 内禁止 publishes（P3-D3）：轮间/分支间通信走 State
 *     主值通道（focus write / reduce 输入），不是 facts；
 *   - facts 不可变 ⇒ Loop 结束后尾部步骤读到的是进入 Region 前发布的原始值
 *     （如 hit.rerank reads query.spec@1 得到原始查询而非末轮改写——按用户
 *     原始意图打分，正是重排想要的语义）。
 *
 * SubPlan（§4.7）：子计划 facts 初始化 = 父计划显式传入的键集合（imports），
 * 子内发布对父不可见——由独立作用域层实现。
 */

/** fact 值：任意不可变数据（发布后不允许原地修改，调用方自律 + 只读类型） */
export type FactValue = unknown;

/** 投影路径：`$.`（整个输出）或 `$.field.nested.0`（字段路径，数字段为数组索引） */
export type ProjectionPath = string;

/** 步骤的发布声明（StepDeclaration.publishes 元素） */
export interface PublishDecl {
  /** fact 键（约定为契约标签形式，如 "query.spec@1"） */
  readonly key: string;
  /** 从步骤输出取值的投影路径 */
  readonly projection: ProjectionPath;
}

// ─────────────────────────────────────────────────────────────────────────────
// 作用域链（immutable 层叠表）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 单个作用域层：本层发布的 facts（键 → 值）。
 * 查找沿链向上：本层 miss 则查父层。
 */
export interface FactsLayer {
  readonly parent: FactsLayer | null;
  readonly entries: Readonly<Record<string, FactValue>>;
}

/** 根层（无父）。空 facts = 只有根层且无条目。 */
export const ROOT_LAYER: FactsLayer = { parent: null, entries: {} };

/**
 * RunFacts —— 传给步骤的只读视图（StepFn 第三参数）。
 * 携带当前作用域层链；lookup 沿链向上。
 */
export interface RunFacts {
  /** 沿作用域链查找 fact；不存在返回 undefined */
  readonly get: (key: string) => FactValue;
  /** 键是否存在（区分"值为 undefined 的 fact"与"不存在的 fact"） */
  readonly has: (key: string) => boolean;
  /** 当前链上全部可见键（诊断/explain 用；子层遮蔽父层同名键只计一次） */
  readonly keys: ReadonlyArray<string>;
  /** 内部：当前层（fold 发布时用，不进步骤签名语义） */
  readonly _layer: FactsLayer;
}

/** 从层链构造只读视图 */
export function factsOf(layer: FactsLayer): RunFacts {
  return {
    get: (key) => {
      for (let l: FactsLayer | null = layer; l !== null; l = l.parent) {
        if (key in l.entries) return l.entries[key];
      }
      return undefined;
    },
    has: (key) => {
      for (let l: FactsLayer | null = layer; l !== null; l = l.parent) {
        if (key in l.entries) return true;
      }
      return false;
    },
    keys: visibleKeys(layer),
    _layer: layer,
  };
}

/** 在当前层上发布（返回新层，原层不变——immutable） */
export function publishFacts(
  layer: FactsLayer,
  entries: Readonly<Record<string, FactValue>>,
): FactsLayer {
  return { parent: layer.parent, entries: { ...layer.entries, ...entries } };
}

/** push 新作用域层（Region 开启；返回新层，原链不变） */
export function pushLayer(layer: FactsLayer): FactsLayer {
  return { parent: layer, entries: {} };
}

/** pop 当前作用域层（Region 结束；返回父层） */
export function popLayer(layer: FactsLayer): FactsLayer {
  return layer.parent ?? ROOT_LAYER;
}

/** 从层收集全部可见键（子层遮蔽父层同名键） */
function visibleKeys(layer: FactsLayer): string[] {
  const seen = new Set<string>();
  for (let l: FactsLayer | null = layer; l !== null; l = l.parent) {
    for (const k of Object.keys(l.entries)) seen.add(k);
  }
  return [...seen];
}

/** 空 facts（兼容导出：无发布时步骤收到它；语义 = 只有根层） */
export const EMPTY_FACTS: RunFacts = factsOf(ROOT_LAYER);

// ─────────────────────────────────────────────────────────────────────────────
// 投影路径求值（fold 发布时从步骤输出取值）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 按投影路径从输出取值。
 *   `$.`            → 整个输出
 *   `$.vectors.0`   → output.vectors[0]
 *   `$.summary`     → output.summary
 * 路径不存在返回 undefined（发布值即 undefined；需要强校验的消费者在步骤内自查）。
 */
export function project(output: unknown, projection: ProjectionPath): FactValue {
  if (projection === "$." || projection === "$") return output;
  if (!projection.startsWith("$.")) return undefined;
  const parts = projection.slice(2).split(".");
  let cur: unknown = output;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(p);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return cur;
}

/** 投影路径语法校验（编译期用）：`$` / `$.` / `$.a.b.0` 合法 */
export function isValidProjection(p: ProjectionPath): boolean {
  if (p === "$" || p === "$.") return true;
  if (!p.startsWith("$.")) return false;
  const rest = p.slice(2);
  if (rest.length === 0) return true;
  return rest.split(".").every((seg) => seg.length > 0 && /^[A-Za-z0-9_$-]+$/.test(seg));
}
