// tool の実行部を起動時の JS に載せないための窓口。agent の loop は runAgentLoopLazy が
// ここを一緒に読むので、turn の途中で読み込みは起きない。読み込み済みなら、そのまま呼ぶ
// （呼び出しの順序を変えない）。
type ToolExecutors = typeof import("./toolExecutors");

let loaded: ToolExecutors | null = null;
let loading: Promise<ToolExecutors> | null = null;

export function loadToolExecutors(): Promise<ToolExecutors> {
  loading ??= import("./toolExecutors").then(
    (module) => (loaded = module),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

export const executeTool: ToolExecutors["executeTool"] = (...args) =>
  loaded
    ? loaded.executeTool(...args)
    : loadToolExecutors().then((module) => module.executeTool(...args));

export const executeReadOnlyTool: ToolExecutors["executeReadOnlyTool"] = (
  ...args
) =>
  loaded
    ? loaded.executeReadOnlyTool(...args)
    : loadToolExecutors().then((module) => module.executeReadOnlyTool(...args));
