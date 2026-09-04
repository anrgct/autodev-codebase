/**
 * Stream 契约种类 —— `Stream<T>` 是一等契约，与 `T` 编译期不兼容（设计 §4.3.1 / §5.2 / D18）
 *
 * 规则：
 *   - `Stream<A>` 与 `A` 是不同契约：contractId 加 `.stream` 后缀，标签精确比较
 *     （D12）天然区分两者，单值步骤接流输出会在编译期报错；
 *   - 两者之间必须经过显式转换节点（`collect` / `fromIterable`，见 ops/util）；
 *   - 运行时不逐元素做 Schema decode（性能），契约标签只承载连接校验。
 *
 * StreamOf<T> 是 phantom type：仅存在于类型层，运行时值就是 Effect Stream 实例。
 */

/** phantom 品牌类型（类型层标记"这是一个流"，运行时不存在） */
declare const StreamBrand: unique symbol;
export type StreamOf<T> = { readonly [StreamBrand]: T };

/** 判断一个 TS 类型或契约标签是否为流种类（运行时基于 contractId 后缀） */
export const STREAM_SUFFIX = ".stream";

export function isStreamContractId(contractId: string): boolean {
  return contractId.endsWith(STREAM_SUFFIX);
}

/** 解包流契约的元素契约 id（`fileevent.stream` → `fileevent`） */
export function unwrapStreamContractId(contractId: string): string {
  return contractId.slice(0, -STREAM_SUFFIX.length);
}
