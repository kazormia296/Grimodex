// @vitest-environment happy-dom
// 読みの一括推定の保存が、実の native（N-API）の版の照合で拒まれることを試験する。
// 読み直した版 v を持つ一括の保存より前に、作者が版 v で読みを保存して版を進めた状況を、
// 実の renderer API（src/features/codex/api.ts）と実の main IPC で通す。
// 期待：版 v のままの保存は native が拒み、DB の読みは作者の値のまま残る。
// 根拠の file:line：版の照合は src-tauri/crates/grimodex-db/src/agent_writes.rs の patch_codex_entry
// （`db_version != input.base_version`、:2673-2677）。受け口は同ファイルの AgentCodexUpdatePayload
// （`rename_all = "camelCase"`、:115-123）で、baseVersion は native まで届く。
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  userData: "",
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => mocks.userData,
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
  ipcRenderer: { invoke: dispatchToMain, on: vi.fn(), send: vi.fn() },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) =>
      vi.stubGlobal(name, value),
  },
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

type Backend = { shutdownWorkspaceLifecycle(): Promise<string> };
interface RendererModules {
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/features/codex/api": {
    createCodexEntry(data: {
      id: string;
      name: string;
      type: string;
      aliases: string;
      projectId: string;
    }): Promise<unknown>;
    getCodexEntry(
      projectId: string,
      id: string,
    ): Promise<
      { version: number; readings: string | null; name: string } | undefined
    >;
    updateCodexEntry(
      projectId: string,
      id: string,
      data: { readings: string },
      options?: { baseVersion?: number },
    ): Promise<unknown>;
  };
  "@/features/codex/reading": {
    serializeReadings(map: Record<string, string[]>): string;
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

// 既存の mentionBackfill.pipeline.spec.ts と同じく、IPC の送り手は既定の窓（id 7）。
function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  return handler(
    {
      sender: { id: 7, isDestroyed: () => false, once: () => undefined },
    },
    ...args,
  );
}

const PROJECT = "default-project";
let root: string | undefined;
let backend: Backend | undefined;

beforeAll(async () => {
  const addon = path.join(
    path.resolve(__dirname, "..", ".."),
    "electron",
    "native",
    "grimodex-node",
    "grimodex-node.node",
  );
  const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => Backend;
  };
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-readings-native-"));
  const appData = path.join(realpathSync(root), "app-data");
  mkdirSync(appData);
  mocks.userData = appData;
  backend = new NativeBackend(appData);

  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend as never);
  registerEventBus(backend as never, undefined, gate);
  registerIpcRouter(
    backend as never,
    {},
    undefined,
    undefined,
    { active: false },
    gate,
  );
  await import("../preload/index.js");
});

afterAll(async () => {
  try {
    if (backend)
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle()).status,
      ).toBe("closed");
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

it("版 v で読み直した後に作者が版 v で保存すると、版 v のままの一括の保存は native で拒まれ、作者の読みが残る", async () => {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(
    await useWorkspaceStore
      .getState()
      .openWorkspace(path.join(realpathSync(root!), "readings-backfill")),
  ).toBe("opened");
  const { createCodexEntry, getCodexEntry, updateCodexEntry } = await renderer(
    "@/features/codex/api",
  );
  const { serializeReadings } = await renderer("@/features/codex/reading");
  await createCodexEntry({
    id: "rain",
    name: "霧雨",
    aliases: JSON.stringify(["雨"]),
    type: "character",
    projectId: PROJECT,
  });

  // 一括の保存が読み直す版 v。
  const read = await getCodexEntry(PROJECT, "rain");
  expect(read).toBeDefined();
  const v = read!.version;

  // 作者が版 v で「雨」の読みを保存し、版を v + 1 へ進める。
  await updateCodexEntry(
    PROJECT,
    "rain",
    { readings: serializeReadings({ 雨: ["あめ"] }) },
    { baseVersion: v },
  );

  // 読み直した版 v のままの一括の保存は、native の版の照合で拒まれる。
  // 拒みの理由は版の競合（agent_writes.rs の patch_codex_entry の文言）に限る。
  await expect(
    updateCodexEntry(
      PROJECT,
      "rain",
      { readings: serializeReadings({ 霧雨: ["きりさめ"] }) },
      { baseVersion: v },
    ),
  ).rejects.toThrow(/Codex entry 'rain' version conflict/);

  // DB には作者の読みが残り、版は作者の保存の分だけ進んでいる。
  const after = await getCodexEntry(PROJECT, "rain");
  expect(after?.readings).toBe(serializeReadings({ 雨: ["あめ"] }));
  expect(after?.version).toBe(v + 1);
});
