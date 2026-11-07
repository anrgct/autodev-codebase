/**
 * BackendRegistry —— 后端注册表（设计 §7.2 / §7.3）
 *
 * 新增后端只需（设计 §7.2）：
 *   1. 实现 Capability 核心方法
 *   2. 提供 BackendFactory（load + dispose + Descriptor）
 *   3. 注册到 BackendRegistry
 *
 * 业务步骤、PlanCompiler 和 Surface 不允许增加 provider === ... 分支（设计 §7.2 末段）。
 */
import { Effect } from "effect";
import type { DomainError } from "../probes/schema-proto";
import type { Descriptor, Profile } from "./profiles";

/**
 * BackendFactory：后端的加载/释放工厂。
 *
 * load 由 ModelPool 在 cache miss 时调用，返回能力实现实例。
 * dispose 在 immediate 驱逐时调用（引用计数归零）。
 * Descriptor 是静态只读事实，PlanCompiler 与 RunReport 用。
 *
 * instanceKey 语义：ModelPool 缓存 key = "哪些 profile 共享同一加载实例"。
 * 必须涵盖所有在 load 时固化的行为参数（如 rerank 的 minScore）——
 * 漏掉任何一个，不同参数的 profile 会静默共享实例，后加载者的参数被忽略。
 * 实例身份由后端自己申报，因为只有它知道哪些参数在 load 时固化。
 */
export interface BackendFactory {
  readonly backendId: string;
  readonly descriptor: Descriptor;
  /** 实例缓存 key（ModelPool 用；必须与 load 的固化行为一致） */
  readonly instanceKey: (profile: Profile) => string;
  readonly load: (profile: Profile) => Effect.Effect<unknown, DomainError>;
  readonly dispose: (model: unknown) => Effect.Effect<void, never>;
  /**
   * 实例级并发许可数（P3-D7 第三层：单实例同时几个调用在跑）。
   * 后端实现申报——能力事实非用户配置：native（llamacpp 单 compute context）=1，
   * 远程后端可声明更高。缺省 1（保守正确）。
   * ModelPool 在实例 entry 上建 Semaphore，单次调用期间持有（lease 引用计数
   * 只管访问权，不管调用互斥——两者职责不同）。
   */
  readonly permits?: number;
}

export class BackendRegistry {
  private readonly backends = new Map<string, BackendFactory>();

  register(factory: BackendFactory): void {
    if (this.backends.has(factory.backendId)) {
      throw new Error(`Backend already registered: ${factory.backendId}`);
    }
    this.backends.set(factory.backendId, factory);
  }

  registerAll(factories: ReadonlyArray<BackendFactory>): void {
    for (const f of factories) this.register(f);
  }

  get(backendId: string): BackendFactory | undefined {
    return this.backends.get(backendId);
  }

  resolve(backendId: string): BackendFactory {
    const f = this.backends.get(backendId);
    if (!f) throw new Error(`Unknown backend: ${backendId}`);
    return f;
  }

  has(backendId: string): boolean {
    return this.backends.has(backendId);
  }
}

export function makeBackendRegistry(): BackendRegistry {
  return new BackendRegistry();
}
