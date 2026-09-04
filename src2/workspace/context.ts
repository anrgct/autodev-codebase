/**
 * WorkspaceContext —— 最小化的工作区上下文（阶段 2，D16 / 设计 §14.1）
 *
 * 只承载新路径真实需要的稳定信息：根目录、工作区标识、路径规范。
 * 文件发现属于 corpus 步骤（enumerate），忽略判断属于 NodeIgnoreService，
 * multi-root / 名称展示 / findFiles 不再进入 Workspace 接口（历史 IWorkspace 拆解） */
export interface WorkspaceContext {
  /** 工作区根目录（绝对路径） */
  readonly rootPath: string;
  /** 工作区标识（进 SourceRef.workspaceId；默认用 rootPath） */
  readonly workspaceId: string;
  /** 绝对路径 → 相对路径（正斜杠规范） */
  readonly toRelPath: (absPath: string) => string;
  /** 相对路径 → 绝对路径 */
  readonly toAbsPath: (relPath: string) => string;
}

export function makeWorkspaceContext(args: {
  rootPath: string;
  workspaceId?: string;
}): WorkspaceContext {
  const { rootPath } = args;
  const workspaceId = args.workspaceId ?? rootPath;
  return {
    rootPath,
    workspaceId,
    toRelPath: (absPath) => {
      const rel =
        rootPath === absPath
          ? ""
          : absPath.startsWith(`${rootPath}/`) || absPath.startsWith(`${rootPath}\\`)
            ? absPath.slice(rootPath.length + 1)
            : absPath;
      return rel.replace(/\\/g, "/");
    },
    toAbsPath: (relPath) =>
      relPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(relPath) ? relPath : `${rootPath}/${relPath}`,
  };
}
