// @vitest-environment happy-dom
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  IPC,
  type Envelope,
  type NapiBackendLike,
} from "../shared/ipcContract.js";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  sender: { id: 7, isDestroyed: () => false, once: () => undefined },
  userData: "",
  matchedTexts: [] as string[],
  hold: null as null | { reached: () => void; release: Promise<void> },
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
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) =>
      dispatchToMain(channel, ...args),
    on: vi.fn(),
    send: vi.fn(),
  },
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

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};

interface RendererModules {
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/features/codex/api": {
    createCodexEntry(data: {
      id: string;
      projectId: string;
      type: "character";
      name: string;
    }): Promise<unknown>;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: "scene";
      title: string;
      sortOrder: string;
      content: string;
    }): Promise<unknown>;
    saveSceneContent(sceneId: string, content: string): Promise<unknown>;
  };
  "@/features/codex/mentionRescanQueue": {
    enqueueRescan(): Promise<void>;
    needsBodyBackfill(): Promise<boolean>;
  };
  "@/application/lifecycle/quiescenceLease": {
    isQuiescenceLeaseActive(): boolean;
  };
  "@/features/codex/codexMatchTargets": {
    listCodexMatchTargets(projectId: string): Promise<unknown[]>;
  };
  "@/features/editor/beat/bodyMentionApi": {
    upsertSceneBodyMentions(
      sceneId: string,
      content: string,
      entries: unknown[],
      assertCanWrite?: () => void,
      onlyAt?: { version: number; updatedAt: string },
    ): Promise<void>;
  };
  "@/features/codex/bodyMentionIndexState": {
    readBodyMentionFingerprint(
      projectId: string,
      entries: unknown[],
    ): Promise<string>;
    recordBodyMentionScans(
      projectId: string,
      fingerprint: string,
      scans: { sceneId: string; version: number; updatedAt: string }[],
    ): Promise<void>;
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
const SCENES = ["scene-1", "scene-2", "scene-3"];
const MARKER = "internal.codex.bodyMentionIndex.v3";
let root: string | undefined;
let backend: Backend | undefined;
let source = "";
let target = "";

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  const reply = handler({ sender: mocks.sender }, ...args);
  if (channel === IPC.invoke && args[0] === "codex_match_text") {
    mocks.matchedTexts.push((args[1] as { text: string }).text);
    const hold = mocks.hold;
    if (hold) {
      mocks.hold = null;
      return Promise.resolve(reply).then(async (value) => {
        hold.reached();
        await hold.release;
        return value;
      });
    }
  }
  return reply;
}

async function query<T>(
  sql: string,
  params: string[] = [],
  method = "all",
): Promise<T[]> {
  const reply = (await dispatchToMain(IPC.invoke, "db_execute", {
    sql,
    params,
    method,
  })) as Envelope<{ rows: T[] }>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value.rows;
}

function linkedEntries() {
  return query<{ scene_id: string; codex_entry_id: string }>(
    "SELECT scene_id, codex_entry_id FROM scene_codex_mentions ORDER BY scene_id, codex_entry_id",
  );
}

function markerRows() {
  return query<{ value: string }>(
    "SELECT value FROM project_settings WHERE project_id = ? AND key = ?",
    [PROJECT, MARKER],
  );
}

async function open(workspace: string): Promise<void> {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
}

beforeAll(async () => {
  // CI の変更範囲の試験が相対の読み込みを拾わないよう、path を組み立てる。
  const addon = path.resolve(
    __dirname,
    "..",
    "native",
    "grimodex-node",
    "grimodex-node.node",
  );
  const { Backend: NativeBackend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => Backend;
  };
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-rescan-switch-"));
  const fixtureRoot = realpathSync(root);
  const appData = path.join(fixtureRoot, "app-data");
  mkdirSync(appData);
  source = path.join(fixtureRoot, "source");
  target = path.join(fixtureRoot, "target");
  mocks.userData = appData;
  backend = new NativeBackend(appData);

  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  await import("../preload/index.js");

  await open(source);
  const { createCodexEntry } = await renderer("@/features/codex/api");
  await createCodexEntry({
    id: "alice",
    name: "アリス",
    type: "character",
    projectId: PROJECT,
  });
  await createCodexEntry({
    id: "chloe",
    name: "クロエ",
    type: "character",
    projectId: PROJECT,
  });
  const { createNode } = await renderer("@/features/tree/api");
  for (const id of SCENES) {
    await createNode({
      id,
      projectId: PROJECT,
      nodeType: "scene",
      title: id,
      sortOrder: id,
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: `アリスが来た。${id}` }],
          },
        ],
      }),
    });
  }
  // 閉じた作業場を複製すると、ID に加えて場面の版と更新時刻も一致する。
  await open(path.join(fixtureRoot, "scratch"));
  cpSync(source, target, { recursive: true });
  await open(target);
  for (const id of SCENES) {
    await query(
      "INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source, role) VALUES (?, 'chloe', 'body', 'mentioned')",
      [id],
      "run",
    );
  }
});

afterAll(async () => {
  try {
    if (backend) {
      const result = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(result.status).toBe("closed");
    }
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

it("作業場の切り替えで再走査を止め、元の作業場で補える", async () => {
  const { enqueueRescan, needsBodyBackfill } = await renderer(
    "@/features/codex/mentionRescanQueue",
  );
  const { isQuiescenceLeaseActive } = await renderer(
    "@/application/lifecycle/quiescenceLease",
  );
  const targetLinks = await linkedEntries();
  const targetMarkers = await markerRows();
  expect(targetLinks).toHaveLength(SCENES.length);
  expect(targetMarkers).toEqual([]);

  await open(source);
  expect(await linkedEntries()).toEqual([]);
  expect(await needsBodyBackfill()).toBe(true);

  let held = false;
  let release!: () => void;
  const reply = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.hold = {
    reached: () => {
      held = true;
    },
    release: reply,
  };
  mocks.matchedTexts.length = 0;
  const scanning = enqueueRescan();
  let switched: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(held).toBe(true), { timeout: 8_000 });
    switched = open(target);
    void switched.catch(() => {});
    await vi.waitFor(() => expect(isQuiescenceLeaseActive()).toBe(true), {
      timeout: 8_000,
    });
  } finally {
    mocks.hold = null;
    release();
  }
  await switched;
  await scanning;

  expect(await linkedEntries()).toEqual(targetLinks);
  expect(await markerRows()).toEqual(targetMarkers);
  expect(mocks.matchedTexts).toHaveLength(1);

  await open(source);
  expect(await linkedEntries()).toHaveLength(1);
  expect(await needsBodyBackfill()).toBe(true);
  // 本文に無い行は、走査で消える（版の条件つきの削除が効くこと）。
  await query(
    "INSERT INTO scene_codex_mentions (scene_id, codex_entry_id, source, role) VALUES (?, 'chloe', 'body', 'mentioned')",
    [SCENES[1]!],
    "run",
  );
  await enqueueRescan();
  expect(await linkedEntries()).toEqual(
    SCENES.map((scene_id) => ({ scene_id, codex_entry_id: "alice" })),
  );
  expect(await needsBodyBackfill()).toBe(false);
}, 60_000);

it("照合の間に保存された場面の行を、古い本文で消さない", async () => {
  const { enqueueRescan, needsBodyBackfill } = await renderer(
    "@/features/codex/mentionRescanQueue",
  );
  const { listCodexMatchTargets } = await renderer(
    "@/features/codex/codexMatchTargets",
  );
  const { upsertSceneBodyMentions } = await renderer(
    "@/features/editor/beat/bodyMentionApi",
  );
  const { readBodyMentionFingerprint, recordBodyMentionScans } = await renderer(
    "@/features/codex/bodyMentionIndexState",
  );
  await open(source);

  let held = false;
  let release!: () => void;
  const reply = new Promise<void>((resolve) => {
    release = resolve;
  });
  mocks.hold = {
    reached: () => {
      held = true;
    },
    release: reply,
  };
  mocks.matchedTexts.length = 0;
  const scanning = enqueueRescan();
  try {
    await vi.waitFor(() => expect(held).toBe(true), { timeout: 8_000 });
    const heldText = mocks.matchedTexts[0]!;
    const sceneId = SCENES.find((id) => heldText.includes(id))!;
    // 走査が照合の返事を待つ間に、保存と保存後の走査が済む。
    const content = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "クロエが来た。" }],
        },
      ],
    });
    const [stale] = await query<{
      content: string;
      version: number;
      updated_at: string;
    }>("SELECT content, version, updated_at FROM tree_nodes WHERE id = ?", [
      sceneId,
    ]);
    const { saveSceneContent } = await renderer("@/features/tree/api");
    await saveSceneContent(sceneId, content);
    const [saved] = await query<{ version: number; updated_at: string }>(
      "SELECT version, updated_at FROM tree_nodes WHERE id = ?",
      [sceneId],
    );
    const { version, updated_at: updatedAt } = saved!;
    const entries = await listCodexMatchTargets(PROJECT);
    const fingerprint = await readBodyMentionFingerprint(PROJECT, entries);
    await upsertSceneBodyMentions(sceneId, content, entries);
    await recordBodyMentionScans(PROJECT, fingerprint, [
      { sceneId, version, updatedAt },
    ]);
    // 古い本文の書き込みは、版が違うので行を足しも消しもしない。やり直しの
    // 前に走査が止まっても、保存後の行が残る。
    const afterSave = await linkedEntries();
    await upsertSceneBodyMentions(sceneId, stale!.content, entries, undefined, {
      version: stale!.version,
      updatedAt: stale!.updated_at,
    });
    expect(await linkedEntries()).toEqual(afterSave);
    release();
    await scanning;

    expect(
      (await linkedEntries()).filter((row) => row.scene_id === sceneId),
    ).toEqual([{ scene_id: sceneId, codex_entry_id: "chloe" }]);
    expect(await needsBodyBackfill()).toBe(false);
  } finally {
    mocks.hold = null;
    release();
    await scanning;
  }
}, 60_000);
