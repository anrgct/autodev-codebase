/**
 * 索引 Plan：index.build / index.watch（设计 §12.4 / CR-S13）
 *
 * 两个独立 Plan，共享尾部步骤实现（prune/parse/embed/store）：
 *
 *   index.build： enumerate → prune → parse → embed → store → markComplete
 *   index.watch： watch     → prune → parse → embed → store
 *
 * 独立启停（CR-S13）：build/watch/search 互不为隐式副作用——
 * 启动 search.*（search.default）不会构造 enumerate/watch 涉及的任何
 * 扫描器或 watcher（场景 E 断言）。
 *
 * 契约链（元素级）：
 *   index.input → fileevent.stream → fileevent.stream → chunk.stream
 *   → embedded.chunk.stream → index.summary → index.summary
 */
import { plan } from "../kernel/plan/builder";
import { INDEX_INPUT } from "../contracts/contract";
import { enumerateStep, watchStep, pruneStep } from "../ops/corpus";
import { parseStep, embedStep, storeStep, markCompleteStep } from "../ops/index-ops";

export const indexBuildPlan = plan(INDEX_INPUT)
  .step(enumerateStep, { id: "enumerate" })
  .pipe(pruneStep, { id: "prune" })
  .pipe(parseStep, { id: "parse" })
  .pipe(embedStep, { id: "embed" })
  .step(storeStep, { id: "store" })
  .step(markCompleteStep, { id: "markComplete" })
  .build({ id: "index.build", version: 1 });

export const indexWatchPlan = plan(INDEX_INPUT)
  .step(watchStep, { id: "watch" })
  .pipe(pruneStep, { id: "prune" })
  .pipe(parseStep, { id: "parse" })
  .pipe(embedStep, { id: "embed" })
  .step(storeStep, { id: "store" })
  .build({ id: "index.watch", version: 1 });
