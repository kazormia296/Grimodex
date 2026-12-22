// @vitest-environment happy-dom
/**
 * プロット線の画面の操作は、取り消し・やり直しが通る。
 * store → preload → main の検査 → native の往復。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { publishCurrentProjectId } from "../../src/application/project/currentProjectAuthority.js";
import type { setCurrentWorkspaceIdentity } from "../../src/runtime/workspaceIdentity.js";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  sender: { id: 7, isDestroyed: () => false, once: () => undefined },
}));

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.0.0-test",
    getPath: () => os.tmpdir(),
    getGPUFeatureStatus: () => ({}),
    isPackaged: false,
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  shell: { openExternal: vi.fn(), openPath: vi.fn() },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: () => [],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
    on: vi.fn(),
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) =>
      dispatchToMain(channel, ...args),
    on: vi.fn(),
    send: vi.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) => {
      vi.stubGlobal(name, value);
    },
  },
}));

vi.mock("./windows.js", () => ({
  focusPanelWindow: () => false,
  hasPanelWindow: () => false,
  openPanelWindow: () => undefined,
}));

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};
type Identified = { id: string };
type BranchKind = "branch" | "merge";
type PlotStore = {
  resetForProject(projectId: string): void;
  load(projectId: string): Promise<void>;
  threads: (Identified & { name: string })[];
  links: Identified[];
  branches: Identified[];
  addThread(projectId: string, name: string): Promise<void>;
  renameThread(id: string, name: string): Promise<void>;
  setThreadColor(id: string, color: string | null): Promise<void>;
  reorderThread(id: string, sortOrder: string): Promise<void>;
  deleteThread(id: string): Promise<void>;
  addMarker(threadId: string, nodeId: string, phaseType: string): Promise<void>;
  importPlotThreads(
    projectId: string,
    proposals: {
      name: string;
      markers: { nodeId: string; phaseType: string }[];
    }[],
  ): Promise<{ failed: unknown[] }>;
  updateMarker(id: string, patch: { note: string }): Promise<void>;
  moveMarkerBundle(plan: {
    markerId: string;
    markerPatch: { nodeId: string };
    branchUpdates?: { id: string; patch: { atNodeId: string } }[];
  }): Promise<void>;
  deleteMarker(id: string): Promise<void>;
  addBranch(data: {
    projectId: string;
    fromThreadId: string;
    toThreadId: string;
    atNodeId: string;
    kind: BranchKind;
  }): Promise<void>;
  updateBranch(id: string, patch: { atNodeId: string }): Promise<void>;
  deleteBranch(id: string): Promise<void>;
};
type History = {
  past: { label: string }[];
  future: unknown[];
  undo(): Promise<void>;
  redo(): Promise<void>;
  clear(): void;
};

interface RendererModules {
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId: typeof publishCurrentProjectId;
  };
  "@/runtime/workspaceIdentity": {
    setCurrentWorkspaceIdentity: typeof setCurrentWorkspaceIdentity;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: "scene";
      title: string;
      sortOrder: string;
    }): Promise<unknown>;
    listNodes(projectId: string): Promise<unknown[]>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      setState(state: { projectId?: string; nodes?: unknown[] }): void;
      getState(): {
        updateNodeTitle(id: string, title: string): Promise<void>;
      };
    };
  };
  "@/features/plot-threads/plotThreadStore": {
    usePlotThreadStore: { getState(): PlotStore };
  };
  "@/store/globalHistoryStore": {
    useGlobalHistoryStore: { getState(): History };
  };
}

// Vite resolves the aliases while Electron's Node-only tsc skips DOM sources.
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
let root: string | undefined;
let backend: Backend | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler for ${channel}`);
  return handler({ sender: mocks.sender }, ...args);
}

async function invoke<T>(
  cmd: string,
  args: Record<string, unknown>,
): Promise<T> {
  const reply = (await dispatchToMain(IPC.invoke, cmd, args)) as Envelope<T>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

async function rows(sql: string, params: string[] = []) {
  const result = await invoke<{ rows: Record<string, unknown>[] }>(
    "db_execute",
    { sql, params, method: "all" },
  );
  return result.rows;
}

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
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-plot-history-"));
  const fixtureRoot = realpathSync(root);
  const appData = path.join(fixtureRoot, "app-data");
  const workspacePath = path.join(fixtureRoot, "workspace");
  mkdirSync(appData);
  backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  await import("../preload/index.js");

  await invoke("open_workspace", { path: workspacePath });
  const { setCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  const { publishCurrentProjectId } = await renderer(
    "@/application/project/currentProjectAuthority",
  );
  publishCurrentProjectId(PROJECT);
});

afterAll(async () => {
  try {
    if (backend) {
      const shutdown = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(shutdown.status).toBe("closed");
    }
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

/** 版と時刻を除いた、利用者に見える行。 */
async function plotRows() {
  return {
    threads: await rows(
      "SELECT id, name, color, sort_order FROM plot_threads ORDER BY id",
    ),
    links: await rows(
      "SELECT id, thread_id, node_id, phase_type, note FROM plot_thread_scene_links ORDER BY id",
    ),
    branches: await rows(
      "SELECT id, from_thread_id, to_thread_id, at_node_id, kind FROM plot_thread_branches ORDER BY id",
    ),
  };
}

it("プロット線の全操作を、別の操作を挟んで取り消し・やり直しできる", async () => {
  const tree = await renderer("@/features/tree/api");
  for (const id of ["scene-a", "scene-b", "scene-c"]) {
    await tree.createNode({
      id,
      projectId: PROJECT,
      nodeType: "scene",
      title: id,
      sortOrder: id,
    });
  }
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  useTreeStore.setState({
    projectId: PROJECT,
    nodes: await tree.listNodes(PROJECT),
  });
  const { usePlotThreadStore } = await renderer(
    "@/features/plot-threads/plotThreadStore",
  );
  const plot = () => usePlotThreadStore.getState();
  plot().resetForProject(PROJECT);
  await plot().load(PROJECT);
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const history = () => useGlobalHistoryStore.getState();
  const sceneTitle = async () =>
    (await rows("SELECT title FROM tree_nodes WHERE id = 'scene-a'"))[0]?.title;

  let round = 0;
  async function roundTrip(name: string, operate: () => Promise<unknown>) {
    history().clear();
    const titleBefore = await sceneTitle();
    const titleAfter = `title-${++round}`;
    await useTreeStore.getState().updateNodeTitle("scene-a", titleAfter);
    const before = await plotRows();
    await operate();
    const after = await plotRows();
    expect(after, `${name}: 書込み`).not.toEqual(before);
    expect(history().past, `${name}: 履歴の段`).toHaveLength(2);

    await history().undo();
    expect(await plotRows(), `${name}: 取り消し`).toEqual(before);
    await history().redo();
    expect(await plotRows(), `${name}: やり直し`).toEqual(after);

    // 前に挟んだ別の種類の操作の段が残り、使える。
    await history().undo();
    await history().undo();
    expect(await sceneTitle(), `${name}: 別の段`).toBe(titleBefore);
    await history().redo();
    await history().redo();
    expect(await sceneTitle()).toBe(titleAfter);
    expect(await plotRows(), `${name}: 二度目のやり直し`).toEqual(after);
  }

  await roundTrip("線の追加", () => plot().addThread(PROJECT, "線A"));
  await plot().addThread(PROJECT, "線B");
  const [a, b] = ["線A", "線B"].map(
    (name) => plot().threads.find((thread) => thread.name === name)!.id,
  );
  await roundTrip("改名", () => plot().renameThread(a!, "線A改"));
  await roundTrip("色", () => plot().setThreadColor(a!, "#112233"));
  await roundTrip("順", () => plot().reorderThread(a!, "z0"));

  await roundTrip("目印の追加", () =>
    plot().addMarker(a!, "scene-a", "introduce"),
  );
  const marker = plot().links[0]!.id;
  await roundTrip("目印の変更", () =>
    plot().updateMarker(marker, { note: "覚え書き" }),
  );
  await roundTrip("分岐の追加", () =>
    plot().addBranch({
      projectId: PROJECT,
      fromThreadId: b!,
      toThreadId: a!,
      atNodeId: "scene-a",
      kind: "branch",
    }),
  );
  const branch = plot().branches[0]!.id;
  await roundTrip("目印と分岐の移動", () =>
    plot().moveMarkerBundle({
      markerId: marker,
      markerPatch: { nodeId: "scene-b" },
      branchUpdates: [{ id: branch, patch: { atNodeId: "scene-b" } }],
    }),
  );
  await roundTrip("分岐の変更", () =>
    plot().updateBranch(branch, { atNodeId: "scene-c" }),
  );
  await roundTrip("合流の追加", () =>
    plot().addBranch({
      projectId: PROJECT,
      fromThreadId: a!,
      toThreadId: b!,
      atNodeId: "scene-c",
      kind: "merge",
    }),
  );
  await roundTrip("分岐の削除", () => plot().deleteBranch(branch));
  await roundTrip("線の削除（目印と合流ごと）", () => plot().deleteThread(a!));
  await plot().addMarker(b!, "scene-b", "develop");
  await roundTrip("目印の削除", () => plot().deleteMarker(plot().links[0]!.id));
  await roundTrip("一括の取り込み", async () => {
    const result = await plot().importPlotThreads(PROJECT, [
      {
        name: "取り込み",
        markers: [{ nodeId: "scene-c", phaseType: "turn" }],
      },
    ]);
    expect(result.failed).toEqual([]);
  });
});
