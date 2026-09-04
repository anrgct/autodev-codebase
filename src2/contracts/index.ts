/**
 * contracts/ —— 统一领域契约与值（设计 §5）
 *
 * 阶段 1 含查询侧契约子集；阶段 2 增加索引侧（FileEvent/Chunk/Stream 种类）；
 * 代码分析（Outline/CallGraph）留给阶段 4。Span 已在此定义作为共同定位单位。
 */
export * from "./source";
export * from "./query";
export * from "./vector";
export * from "./hit";
export * from "./contract";
export * from "./runfacts";
export * from "./stream";
export * from "./fileevent";
export * from "./chunk";
