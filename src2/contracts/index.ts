/**
 * contracts/ —— 统一领域契约与值（设计 §5）
 *
 * 阶段 1 只含查询侧契约子集。索引（Chunk/FileEvent）、代码分析
 * (Outline/CallGraph) 留给后续阶段，但 Span 已在此定义作为共同定位单位。
 */
export * from "./source";
export * from "./query";
export * from "./vector";
export * from "./hit";
export * from "./contract";
export * from "./runfacts";
