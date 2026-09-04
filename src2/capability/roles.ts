/**
 * Role —— 步骤对能力需求的声明（设计 §7.1 / D8）
 *
 * 步骤声明 Role（"我需要 EmbedQuery"），Profile 把 Role 绑定到 Backend，
 * 业务代码不判断厂商。Role 是代码定义的有限集合。
 *
 * 阶段 1 查询侧角色：
 *   - EmbedQuery：查询嵌入（需模型，走 ModelPool）
 *   - Rerank：重排（需模型，走 ModelPool）
 *   - SpanScore：span 打分/高亮（需模型，走 ModelPool；阶段 1 骨架，默认不绑定）
 *   - StoreRead：向量库读查询（无模型，走 sqlite 连接服务）
 *
 * 阶段 2 索引侧角色：
 *   - EmbedIndex：索引嵌入（需模型，走 ModelPool；lease 作用域 = 流消费全程，P2-D1）
 *   - StoreWrite：向量库写路径（无模型，走 sqlite 连接服务）
 *
 * 注意：StoreRead/StoreWrite 是非模型角色。ModelPool 只管理模型实例（lease 引用计数），
 * Store* 由独立的服务提供 sqlite 连接，不经 ModelPool。
 */
export const Roles = {
  EmbedQuery: "EmbedQuery",
  EmbedIndex: "EmbedIndex",
  Rerank: "Rerank",
  RerankPro: "RerankPro",
  Generate: "Generate",
  CodeParse: "CodeParse",
  SpanScore: "SpanScore",
  StoreRead: "StoreRead",
  StoreWrite: "StoreWrite",
} as const;

export type Role = string;

/** 判断角色是否需要 ModelPool lease（模型资源） */
export function requiresModelPool(role: Role): boolean {
  return role !== Roles.StoreRead && role !== Roles.StoreWrite;
}
