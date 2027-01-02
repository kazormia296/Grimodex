// @vitest-environment happy-dom
/**
 * 本文と項目の紐づけ（scene_codex_mentions の body）が、照合器の都合で消えないこと。
 * 画面（保存・作業場を開く・照合）→ preload → main の検査 → native の往復。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { getSchema } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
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
  calls: [] as string[],
  // 走査の項目の読みの返事を 1 回だけ預かる。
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
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/lib/editorAnalysisScheduler", async (original) => ({
  ...(await original<object>()),
  scheduleEditorAnalysisTask: vi.fn(),
}));

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};
type Target = { id: string; name: string; type: string };
type TreeBinding = {
  kind: "tree";
  id: string;
  nodeType: "scene";
  storage: "database";
  loadedVersion: number;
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
    listCodexMatchTargets(projectId: string): Promise<Target[]>;
    updateCodexEntry(
      projectId: string,
      id: string,
      patch: { name: string },
    ): Promise<unknown>;
  };
  "@/features/codex/mentionBackfill": {
    scheduleMentionBackfill(projectId: string): void;
  };
  "@/features/codex/mentionRescanQueue": {
    enqueueRescan(): Promise<void>;
  };
  "@/features/external-mount/mountManager": {
    applyExternalContent(
      nodeId: string,
      rootId: string,
      relPath: string,
      markdown: string,
      sourceMtime: string,
    ): Promise<void>;
  };
  "@/features/codex/rustMatcher": {
    findMentionedEntriesAsync(
      text: string,
      entries: Target[],
    ): Promise<Target[]>;
  };
  "@/features/editor/beat/bodyMentionApi": {
    upsertSceneBodyMentions(
      sceneId: string,
      docJson: string,
      entries: Target[],
    ): Promise<void>;
  };
  "@/features/tree/api": {
    createNode(data: {
      id: string;
      projectId: string;
      nodeType: "scene";
      title: string;
      sortOrder: string;
    }): Promise<{ version: number }>;
    saveSceneContent(id: string, content: string): Promise<unknown>;
  };
  "@/features/tree/treeStore": {
    useTreeStore: {
      setState(state: {
        projectId: string;
        nodes: { id: string; nodeType: "scene" }[];
      }): void;
    };
  };
  "@/features/editor/document/saveEditorDocument": {
    saveEditorDocument(
      binding: TreeBinding,
      doc: ProseMirrorNode,
    ): Promise<{ binding: TreeBinding }>;
  };
  "@/features/project/projectLoadGate": {
    isProjectLoading(): boolean;
  };
  "@/features/project/projectStore": {
    useProjectStore: {
      getState(): {
        createNewProject(input: { title: string }): Promise<unknown>;
        loadProject(projectId: string): Promise<void>;
      };
    };
  };
  "@/lib/quiescenceProviders": {
    flushQuiescenceProviderStage(stage: "scoped-mutations"): Promise<void>;
  };
}

// Vite resolves the aliases while Electron's Node-only tsc skips DOM sources.
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
const SCENE = "scene-mention";
const TEXT = "アリスとクロエが来た。";
let root: string | undefined;
let backend: Backend | undefined;
let workspace = "";
let otherWorkspace = "";
let binding: TreeBinding | undefined;
const schema = getSchema([StarterKit]);

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No IPC handler for ${channel}`);
  if (channel === IPC.invoke) mocks.calls.push(String(args[0]));
  const reply = handler({ sender: mocks.sender }, ...args);
  const hold = mocks.hold;
  const sql = String((args[1] as { sql?: string } | undefined)?.sql ?? "");
  if (
    hold &&
    args[0] === "db_execute" &&
    sql.includes("excluded_aliases") &&
    sql.includes("codex_entries")
  ) {
    mocks.hold = null;
    return Promise.resolve(reply).then(async (value) => {
      hold.reached();
      await hold.release;
      return value;
    });
  }
  return reply;
}

async function linkedEntries(sceneId = SCENE): Promise<string[]> {
  const reply = (await dispatchToMain(IPC.invoke, "db_execute", {
    sql: "SELECT codex_entry_id FROM scene_codex_mentions WHERE scene_id = ? AND source = 'body' ORDER BY codex_entry_id",
    params: [sceneId],
    method: "all",
  })) as Envelope<{ rows: { codex_entry_id: string }[] }>;
  if (!reply.ok) throw new Error(reply.error);
  return reply.value.rows.map((row) => row.codex_entry_id);
}

async function open(target: string): Promise<void> {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  const before = mocks.calls.filter((c) => c === "open_workspace").length;
  expect(await useWorkspaceStore.getState().openWorkspace(target)).toBe(
    "opened",
  );
  // 同じ path でも、native の開き直しまで届いていること。
  expect(mocks.calls.filter((c) => c === "open_workspace").length).toBe(
    before + 1,
  );
}

async function saveWithoutWaiting(text: string): Promise<void> {
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  useTreeStore.setState({
    projectId: PROJECT,
    nodes: [{ id: SCENE, nodeType: "scene" }],
  });
  const { saveEditorDocument } = await renderer(
    "@/features/editor/document/saveEditorDocument",
  );
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, [schema.text(text)]),
  ]);
  binding = (await saveEditorDocument(binding!, doc)).binding;
}

async function save(text: string): Promise<void> {
  await saveWithoutWaiting(text);
  const { flushQuiescenceProviderStage } = await renderer(
    "@/lib/quiescenceProviders",
  );
  await flushQuiescenceProviderStage("scoped-mutations");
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
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-mention-"));
  const fixtureRoot = realpathSync(root);
  const appData = path.join(fixtureRoot, "app-data");
  workspace = path.join(fixtureRoot, "workspace");
  otherWorkspace = path.join(fixtureRoot, "other-workspace");
  mkdirSync(appData);
  mocks.userData = appData;
  backend = new NativeBackend(appData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  const gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  await import("../preload/index.js");

  await open(workspace);
  const codex = await renderer("@/features/codex/api");
  for (const [id, name] of [
    ["entry-alice", "アリス"],
    ["entry-chloe", "クロエ"],
  ] as const) {
    await codex.createCodexEntry({
      id,
      projectId: PROJECT,
      type: "character",
      name,
    });
  }
  const { createNode } = await renderer("@/features/tree/api");
  const created = await createNode({
    id: SCENE,
    projectId: PROJECT,
    nodeType: "scene",
    title: SCENE,
    sortOrder: SCENE,
  });
  binding = {
    kind: "tree",
    id: SCENE,
    nodeType: "scene",
    storage: "database",
    loadedVersion: created.version,
  };
}, 120_000);

afterAll(async () => {
  try {
    if (binding) {
      // 保存の後の言及の走査を、実行中の分まで待ってから閉じる。
      const { flushQuiescenceProviderStage } = await renderer(
        "@/lib/quiescenceProviders",
      );
      await flushQuiescenceProviderStage("scoped-mutations");
    }
    if (backend) {
      const shutdown = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      expect(shutdown.status).toBe("closed");
    }
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

it("作業場を開き直した後の保存で、紐づけを消さない", async () => {
  const both = ["entry-alice", "entry-chloe"];
  await save(TEXT);
  expect(await linkedEntries()).toEqual(both);

  // 開き直しの後は、残る行ではなく「本文に合わせて変わった行」を見る。照合が失敗して
  // 走査が打ち切られても、空の結果で消えても、期待と違う形になる。
  const reopenAndSave = async (...targets: string[]) => {
    for (const target of targets) await open(target);
    await save("アリスだけが来た。");
    expect(await linkedEntries()).toEqual(["entry-alice"]);
    await save(TEXT);
    expect(await linkedEntries()).toEqual(both);
  };
  // 項目の無い別の作業場を開いて、戻る。
  await reopenAndSave(otherWorkspace, workspace);
  // 同じ作業場を開き直す。
  await reopenAndSave(workspace);
}, 120_000);

it("一部の項目の照合が重なっても、全項目の走査は紐づけを消さない", async () => {
  const { listCodexMatchTargets } = await renderer("@/features/codex/api");
  const all = await listCodexMatchTargets(PROJECT);
  // AI へ渡さない項目を除いた組（chat の本文検出などと同じ呼び方）。
  const part = all.filter((entry) => entry.name !== "クロエ");
  const { findMentionedEntriesAsync } = await renderer(
    "@/features/codex/rustMatcher",
  );
  const { upsertSceneBodyMentions } = await renderer(
    "@/features/editor/beat/bodyMentionApi",
  );
  const docJson = JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: TEXT }] }],
  });
  const names = (entries: Target[]) =>
    entries.map((entry) => entry.name).sort();

  for (let round = 0; round < 10; round++) {
    const [, partial] = await Promise.all([
      upsertSceneBodyMentions(SCENE, docJson, all),
      findMentionedEntriesAsync(TEXT, part),
    ]);
    expect(names(partial)).toEqual(["アリス"]);
    expect(await linkedEntries()).toEqual(["entry-alice", "entry-chloe"]);

    const [full, partialFirst] = await Promise.all([
      findMentionedEntriesAsync(TEXT, all),
      findMentionedEntriesAsync(TEXT, part),
    ]);
    expect(names(full)).toEqual(["アリス", "クロエ"]);
    expect(names(partialFirst)).toEqual(["アリス"]);
  }
}, 120_000);

/**
 * 保存の直後に走り始めた走査が項目を読んでいる間に、切り替えを始める。切り替えは
 * 読込の門を取ってから走査の終わりを待つので、走査が読込の終わりを待つと戻らない。
 */
async function switchDuringScan(
  text: string,
  start: () => Promise<unknown>,
): Promise<void> {
  const { isProjectLoading } = await renderer(
    "@/features/project/projectLoadGate",
  );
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
  let switched: Promise<string>;
  let deadline: number;
  try {
    await saveWithoutWaiting(text);
    await vi.waitFor(() => expect(held).toBe(true), { timeout: 8_000 });
    deadline = Date.now() + 40_000;
    switched = start().then(() => "switched");
    void switched.catch(() => {});
    await vi.waitFor(() => expect(isProjectLoading()).toBe(true), {
      timeout: 8_000,
    });
  } finally {
    mocks.hold = null;
    release();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("stuck"), deadline - Date.now());
  });
  try {
    expect(await Promise.race([switched, stuck])).toBe("switched");
  } finally {
    clearTimeout(timer);
  }
}

it("保存後の走査の途中で切り替えを始めても、切り替えが終わる", async () => {
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  // 作業場の切り替え。走査は切り替え前の作業場へ書き終わる。
  await save(TEXT);
  await switchDuringScan("アリスだけが来た。", () => open(otherWorkspace));
  await open(workspace);
  expect(await linkedEntries()).toEqual(["entry-alice"]);
  // 作品の切り替え。
  await switchDuringScan(TEXT, () =>
    useProjectStore.getState().createNewProject({ title: "二つ目" }),
  );
  await useProjectStore.getState().loadProject(PROJECT);
  expect(await linkedEntries()).toEqual(["entry-alice", "entry-chloe"]);
}, 120_000);

it.each([
  ["本文", "アリスだけが来た。", ["entry-chloe"]],
  ["項目の名前", TEXT, ["entry-alice"]],
])(
  "保存後の走査の途中で別の窓が%sを書いた時、その窓の紐づけを保って補いを予約する",
  async (kind, text, expected) => {
    const codex = await renderer("@/features/codex/api");
    const { saveSceneContent } = await renderer("@/features/tree/api");
    const { upsertSceneBodyMentions } = await renderer(
      "@/features/editor/beat/bodyMentionApi",
    );
    const { flushQuiescenceProviderStage } = await renderer(
      "@/lib/quiescenceProviders",
    );
    const schedule = vi
      .spyOn(
        await renderer("@/features/codex/mentionBackfill"),
        "scheduleMentionBackfill",
      )
      .mockImplementation(() => {});
    // 別の窓の改名なので、この窓では項目ごとの再走査も始まらない。
    const rescan = vi
      .spyOn(
        await renderer("@/features/codex/mentionRescanQueue"),
        "enqueueRescan",
      )
      .mockResolvedValue(undefined);
    const docJson = (body: string) =>
      JSON.stringify(
        schema
          .node("doc", null, [
            schema.node("paragraph", null, [schema.text(body)]),
          ])
          .toJSON(),
      );
    let release!: () => void;
    const reply = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    mocks.hold = {
      reached: () => {
        held = true;
      },
      release: reply,
    };
    try {
      await saveWithoutWaiting(text);
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 8_000 });
      // 別の窓は、書いた後の本文と項目で走査して行を揃える。
      let body = text;
      if (kind === "本文") {
        body = "クロエだけが来た。";
        await saveSceneContent(SCENE, docJson(body));
      } else {
        await codex.updateCodexEntry(PROJECT, "entry-chloe", { name: "ミナ" });
      }
      await upsertSceneBodyMentions(
        SCENE,
        docJson(body),
        await codex.listCodexMatchTargets(PROJECT),
      );
      expect(await linkedEntries()).toEqual(expected);
      schedule.mockClear();
      release();
      await flushQuiescenceProviderStage("scoped-mutations");
      expect(await linkedEntries()).toEqual(expected);
      expect(schedule.mock.calls).toEqual([[PROJECT]]);
    } finally {
      mocks.hold = null;
      release();
      await codex.updateCodexEntry(PROJECT, "entry-chloe", { name: "クロエ" });
      schedule.mockRestore();
      rescan.mockRestore();
      const reply = (await dispatchToMain(IPC.invoke, "db_execute", {
        sql: "SELECT version FROM tree_nodes WHERE id = ?",
        params: [SCENE],
        method: "all",
      })) as Envelope<{ rows: { version: number }[] }>;
      if (reply.ok)
        binding = { ...binding!, loadedVersion: reply.value.rows[0]!.version };
    }
  },
  120_000,
);

it("外部ファイルの取り込みの直後の走査で、紐づけを本文に揃える", async () => {
  const { createNode } = await renderer("@/features/tree/api");
  const id = "scene-file";
  await createNode({
    id,
    projectId: PROJECT,
    nodeType: "scene",
    title: id,
    sortOrder: id,
  });
  const { applyExternalContent } = await renderer(
    "@/features/external-mount/mountManager",
  );
  const { flushQuiescenceProviderStage } = await renderer(
    "@/lib/quiescenceProviders",
  );
  const schedule = vi
    .spyOn(
      await renderer("@/features/codex/mentionBackfill"),
      "scheduleMentionBackfill",
    )
    .mockImplementation(() => {});
  try {
    for (const [text, expected] of [
      [TEXT, ["entry-alice", "entry-chloe"]],
      ["アリスだけが来た。", ["entry-alice"]],
    ] as const) {
      await applyExternalContent(
        id,
        "root",
        "scene.md",
        text,
        "2026-05-24T12:00:00.000Z",
      );
      await flushQuiescenceProviderStage("scoped-mutations");
      expect(await linkedEntries(id)).toEqual(expected);
    }
    expect(schedule).not.toHaveBeenCalled();
  } finally {
    schedule.mockRestore();
  }
}, 120_000);
