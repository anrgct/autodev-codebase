/**
 * Node IgnoreService —— 独立的文件忽略窄服务（阶段 2，D16 / 设计 §14.1）
 *
 * 迁移自 src/ignore/IgnoreService.ts，剥离 IFileSystem/IPathUtils 依赖：
 * 直接使用 node:fs 与 node:path。只服务索引 enumerate/watch 的忽略判断，
 * 不承载 workspace 展示、multi-root 等历史职责。
 *
 * 两层过滤语义与旧实现一致：
 *   1. 默认目录规则（IGNORE_DIRS：node_modules/.git/...）；
 *   2. 工作区 .gitignore / .rooignore / .codebaseignore 规则。
 */
import ignore from "ignore";
import * as fs from "node:fs";
import * as path from "node:path";
import { IGNORE_DIRS } from "../../../src/ignore/default-dirs";

export interface IgnoreServiceOptions {
  readonly rootPath: string;
  readonly ignoreFiles?: ReadonlyArray<string>;
  readonly additionalRules?: ReadonlyArray<string>;
}

export class NodeIgnoreService {
  private readonly ig: ReturnType<typeof ignore>;
  private loaded = false;

  constructor(private readonly options: IgnoreServiceOptions) {
    this.ig = ignore();
  }

  /** 加载规则（幂等）：默认目录 + ignore 文件 + 附加规则 */
  initialize(): void {
    if (this.loaded) return;
    // 1. 默认目录（`dir/` 只匹配目录，避免误伤同名文件）
    this.ig.add(IGNORE_DIRS.map((dir) => `${dir}/`));
    // 2. 工作区 ignore 文件
    for (const file of this.options.ignoreFiles ?? [".gitignore", ".rooignore", ".codebaseignore"]) {
      const filePath = path.join(this.options.rootPath, file);
      if (fs.existsSync(filePath)) {
        try {
          const rules = fs
            .readFileSync(filePath, "utf-8")
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line && !line.startsWith("#"));
          this.ig.add(rules);
        } catch {
          /* 读取失败按无规则处理 */
        }
      }
    }
    // 3. 附加规则
    if (this.options.additionalRules) {
      this.ig.add([...this.options.additionalRules]);
    }
    this.loaded = true;
  }

  /** 目录级快速跳过（遍历早期剪枝） */
  shouldSkipDirectory(dirPath: string): boolean {
    this.initialize();
    const basename = path.basename(dirPath);
    if ((IGNORE_DIRS as readonly string[]).includes(basename)) return true;
    const rel = this.toRelative(dirPath);
    if (!rel || rel === ".") return false;
    const normalized = rel.replace(/\\/g, "/");
    return this.ig.ignores(normalized) || this.ig.ignores(`${normalized}/`);
  }

  /** 文件级忽略判断 */
  shouldIgnore(filePath: string): boolean {
    this.initialize();
    const rel = this.toRelative(filePath);
    if (!rel || rel === ".") return false;
    return this.ig.ignores(rel.replace(/\\/g, "/"));
  }

  /** 批量过滤（返回未被忽略的路径） */
  filterFiles(filePaths: ReadonlyArray<string>): string[] {
    this.initialize();
    return filePaths.filter((p) => !this.shouldIgnore(p));
  }

  private toRelative(target: string): string {
    return path.relative(this.options.rootPath, target);
  }
}

export function makeNodeIgnoreService(options: IgnoreServiceOptions): NodeIgnoreService {
  return new NodeIgnoreService(options);
}

/** fast-glob 第一层剪枝模式（每目录一条 `**.dir.**` glob，与旧 listFiles 一致） */
export function dirPrunePatterns(): string[] {
  return IGNORE_DIRS.map((dir) => `**/${dir}/**`);
}
