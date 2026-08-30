/**
 * Descriptor 与 Profile —— 能力绑定三段式（设计 §7.3 / §7.4 / D8）
 *
 * 三段式：Step requires Role → Profile 把 Role 绑定到 Backend → Backend 提供实现。
 * Profile 表达同一能力在不同场景的差异（EmbedQuery 用查询模板，EmbedIndex 用文档模板）。
 *
 * 阶段 1 用代码内置默认 Profile（决策 #2），三段式配置文件解析放阶段 2/5。
 */
import type { Role } from "./roles";

// ─────────────────────────────────────────────────────────────────────────────
// Descriptor：后端对内核公开的只读事实（设计 §7.3）
//
// 字段准入规则：只保留有真实消费者的字段（explain 归因 / 维度对账 / 包装策略）。
// vramEstimate、loadCostMs、maxConcurrency 等留给阶段 5 retain 驱逐策略——
// 届时有消费者逼着数据正确，现在加了只会腐化（2026-08-29 瘦身决策）。
// ─────────────────────────────────────────────────────────────────────────────
export interface Descriptor {
  /** 后端标识（如 "llamacpp.embed.query"；注册与查找键） */
  readonly backendId: string;
  /** 嵌入维度（embed 后端 warmup 探测后填充；explain 归因输出） */
  readonly dimension?: number;
  /** 设备类别：remote（HTTP）或 local（native 模型）；explain 归因输出 */
  readonly deviceClass: "local" | "remote";
}

// ─────────────────────────────────────────────────────────────────────────────
// Profile：Role → Backend 绑定 + 场景参数（设计 §7.4 / §11.2）
// ─────────────────────────────────────────────────────────────────────────────
export interface Profile {
  /** Profile 名称（如 "embed.query.default"；explain/RunReport 归因展示用） */
  readonly name: string;
  readonly role: Role;
  /** 绑定的 backendId（BackendRegistry 中查） */
  readonly backend: string;
  /**
   * 模型标识（如 gguf 路径或远程模型 id）。仅作归因展示，不参与实例身份——
   * ModelPool 缓存 key 由 BackendFactory.instanceKey 申报（阶段 1 模型路径走 factory 闭包）。
   */
  readonly model?: string;
  /**
   * 场景参数（运行时行为，backend 在 load/调用时解析）。
   *
   * 配置双通道规则：**加载参数**（gguf 路径、gpu layers 等）走 factory args（代码内置），
   * **运行时行为参数**（minScore、dbPath 等可被配置覆盖的）走 profile.params。
   * 在 load 时固化的 params 必须同时纳入 instanceKey，否则不同参数的 profile
   * 会静默共享同一实例（2026-08-29 minScore 隐患修复）。
   */
  readonly params?: Readonly<Record<string, unknown>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// ProfileTable：role → profile 解析（阶段 1 代码内置默认）
// ─────────────────────────────────────────────────────────────────────────────
export class ProfileTable {
  private readonly byRole = new Map<Role, Profile>();

  bind(profile: Profile): void {
    this.byRole.set(profile.role, profile);
  }

  bindAll(profiles: ReadonlyArray<Profile>): void {
    for (const p of profiles) this.bind(p);
  }

  resolve(role: Role): Profile {
    const p = this.byRole.get(role);
    if (!p) {
      throw new Error(`No profile bound for role: ${role}`);
    }
    return p;
  }

  tryResolve(role: Role): Profile | undefined {
    return this.byRole.get(role);
  }
}

export function makeProfileTable(): ProfileTable {
  return new ProfileTable();
}
