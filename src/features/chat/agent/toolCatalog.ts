import type { AgentToolDefinition } from "./agentTypes";
import type * as ToolDefinitions from "./toolDefinitions";

// 道具の定義（toolDefinitions）は起動の静的な経路に入れず、初めて使う時に読む。
// 同期で読む呼び手は、読み込み後の値だけを使う。読み込みに失敗したら、送信は行わずに
// エラーを返す（requireToolCatalog と送信の前の待ち）。

type ToolCatalog = typeof ToolDefinitions;

let loadedCatalog: ToolCatalog | null = null;
let loading: Promise<ToolCatalog> | null = null;

export class ToolCatalogNotLoadedError extends Error {
  constructor() {
    super("chat tool catalog is not loaded yet");
    this.name = "ToolCatalogNotLoadedError";
  }
}

export function isToolCatalogLoaded(): boolean {
  return loadedCatalog !== null;
}

/** 道具の定義を読み込む。失敗したら次の呼出しで読み直す。 */
export function loadToolCatalog(): Promise<ToolCatalog> {
  if (loadedCatalog) return Promise.resolve(loadedCatalog);
  loading ??= import("./toolDefinitions")
    .then((catalog) => {
      // 一覧が作れることを確かめてから、読み込み済みにする。
      catalog.snapshotAgentTools();
      loadedCatalog = catalog;
      return catalog;
    })
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
}

/** 読み込み済みの定義を返す。読み込み前は送らないように例外にする。 */
export function requireToolCatalog(): ToolCatalog {
  if (!loadedCatalog) throw new ToolCatalogNotLoadedError();
  return loadedCatalog;
}

/** 読み込み前なら読み込みを待つ。読み込み済みなら null（待たない）。 */
export function awaitToolCatalogIfNeeded(): Promise<void> | null {
  return loadedCatalog ? null : loadToolCatalog().then(() => undefined);
}

/** 送信・再開の経路で使う一覧（読み込みを待つ）。 */
export async function loadAgentToolsSnapshot(): Promise<AgentToolDefinition[]> {
  return (await loadToolCatalog()).snapshotAgentTools();
}

/** 読み込み前は null。セッションの初期値に使う（送信の時に必ず読み込まれる）。 */
export function peekAgentToolsSnapshot(): AgentToolDefinition[] | null {
  return loadedCatalog ? loadedCatalog.snapshotAgentTools() : null;
}

/** 読み込み済みの一覧。読み込み前は例外（送信の前提が崩れたことを知らせる）。 */
export function requireAgentToolsSnapshot(): AgentToolDefinition[] {
  return requireToolCatalog().snapshotAgentTools();
}

/** 送信の前段（chatStore の実行の配線）に渡す口。 */
export const agentToolCatalogRuntime = {
  snapshotAgentTools: (): AgentToolDefinition[] => requireAgentToolsSnapshot(),
  awaitAgentToolCatalog: (): Promise<void> | null => awaitToolCatalogIfNeeded(),
  peekSnapshot: (): AgentToolDefinition[] | null => peekAgentToolsSnapshot(),
};
