/**
 * Lease —— 业务代码持有的能力实例只读视图（设计 §8.2 / D10）
 *
 * 步骤不直接访问 ModelPool。Fold 通过 ModelPool 获取租约，把 lease.model
 * 作为能力服务注入步骤 Effect。Lease 寿命 = 单 step scope，scope 结束
 * finalizer 自动归还（引用计数 -1），业务代码无 dispose（设计 §8.1/D9）。
 */
export interface Lease<T> {
  /** Pool 缓存 key（Profile 指纹或 backendId） */
  readonly key: string;
  /** 能力实现实例（embedder / reranker 等） */
  readonly model: T;
}

/**
 * Lease 实现：持有 release 回调，由 ModelPool 的 scope finalizer 调用。
 * 业务代码只读 key/model，不调用 release。
 */
export class LeaseImpl<T> implements Lease<T> {
  constructor(
    readonly key: string,
    readonly model: T,
    private readonly onRelease: (key: string) => void,
  ) {}

  release(): void {
    this.onRelease(this.key);
  }
}
