// @vitest-environment happy-dom
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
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

type Backend = NapiBackendLike & {
  shutdownWorkspaceLifecycle(): Promise<string>;
};
type Workspace = { path: string; openRevision: number };
type Mention = {
  sceneId: string;
  codexEntryId: string;
  source: string;
  role: string;
};
type Revision = { version: number; updatedAt: string };
type MatcherEntry = {
  id: string;
  name: string;
  type: string;
  aliases?: string;
  excludedAliases?: string;
};
interface RendererModules {
  "@/features/workspace/store": {
    useWorkspaceStore: {
      getState(): { openWorkspace(path: string): Promise<string> };
    };
  };
  "@/runtime/workspaceIdentity": {
    getCurrentWorkspaceIdentity(): Workspace | null;
    setCurrentWorkspaceIdentity(workspace: Workspace): void;
  };
  "@/application/project/currentProjectAuthority": {
    publishCurrentProjectId(projectId: string): void;
  };
  "@/features/codex/api": {
    createCodexEntry(
      data: MatcherEntry & { projectId: string },
    ): Promise<unknown>;
    updateCodexEntry(
      projectId: string,
      id: string,
      data: { name: string },
    ): Promise<unknown>;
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
  "@/features/codex/mentionBackfill": {
    ensureMentionBackfillOnOpen(
      projectId: string,
      workspace: Workspace,
    ): Promise<void>;
  };
  "@/features/codex/mentionRescanQueue": { enqueueRescan(): Promise<void> };
  "@/features/codex/bodyMentionIndexState": {
    matcherHash(entries: MatcherEntry[]): Promise<string>;
  };
  "@/features/codex/sceneCodexPinsApi": {
    listAllSceneCodexMentionsForProject(projectId: string): Promise<Mention[]>;
  };
  "@/features/related-scenes/nir1GraphSeedCandidates": {
    selectNir1GraphSeedCandidates(
      projectId: string,
      sceneId: string,
    ): Promise<unknown>;
  };
}

// Electron の型検査には DOM 用のソースを取り込まず、実行時に読み込む。
function renderer<K extends keyof RendererModules>(
  specifier: K,
): Promise<RendererModules[K]> {
  return import(/* @vite-ignore */ specifier) as Promise<RendererModules[K]>;
}

const PROJECT = "default-project";
const SCENES = ["scene-1", "scene-2"];
const ENTRIES = [
  { id: "alice", name: "アリス", type: "character" },
  // 別名と除外は JSON の文字列。引用符と改行を含めて、組の条件の比較を通す。
  {
    id: "chloe",
    name: "クロエ",
    type: "character",
    aliases: JSON.stringify(['黒の"魔女"']),
    excludedAliases: JSON.stringify(["クロエ\n様"]),
  },
];
const MARKER = "internal.codex.bodyMentionIndex.v3";
const OLD_MARKER = "internal.codex.bodyMentionIndex.v2";
const senderContext = new AsyncLocalStorage<number>();
const commands: string[] = [];
const matchedTexts: string[] = [];
let recordCommands = false;
let root: string | undefined;
let backend: Backend | undefined;
let matchHold: ReturnType<typeof holdMatch> | undefined;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  const senderId = senderContext.getStore() ?? 7;
  if (recordCommands) {
    commands.push(channel === IPC.invoke ? String(args[0]) : channel);
    if (channel === IPC.invoke && args[0] === "codex_match_text")
      matchedTexts.push((args[1] as { text: string }).text);
  }
  const reply = handler(
    {
      sender: { id: senderId, isDestroyed: () => false, once: () => undefined },
    },
    ...args,
  );
  if (
    senderId === 7 &&
    channel === IPC.invoke &&
    args[0] === "codex_match_text"
  ) {
    const hold = matchHold;
    if (hold?.matches((args[1] as { text: string }).text)) {
      matchHold = undefined;
      return Promise.resolve(reply).then(async (value) => {
        hold.reached = true;
        await hold.released;
        return value;
      });
    }
  }
  return reply;
}

function holdMatch(matches: (text: string) => boolean) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { matches, reached: false, released, release };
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

function body(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
}

async function createWorkspace(name: string) {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  expect(
    await useWorkspaceStore
      .getState()
      .openWorkspace(path.join(realpathSync(root!), name)),
  ).toBe("opened");
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const { createNode } = await renderer("@/features/tree/api");
  for (const entry of ENTRIES)
    await createCodexEntry({ ...entry, projectId: PROJECT });
  for (const id of SCENES) {
    await createNode({
      id,
      projectId: PROJECT,
      nodeType: "scene",
      title: id,
      sortOrder: id,
      content: body(`アリスが来た。${id}`),
    });
  }
  const { getCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  const workspace = getCurrentWorkspaceIdentity();
  if (!workspace) throw new Error("作業場が開かれていません");
  return workspace;
}

async function readMarker(): Promise<Record<string, Revision>> {
  const [row] = await query<{ value: string }>(
    "SELECT value FROM project_settings WHERE project_id = ? AND key = ?",
    [PROJECT, MARKER],
  );
  return row
    ? (JSON.parse(row.value) as { scenes: Record<string, Revision> }).scenes
    : {};
}

async function revisions(): Promise<Record<string, Revision>> {
  const rows = await query<{ id: string } & Revision>(
    "SELECT id, version, updated_at AS updatedAt FROM tree_nodes WHERE project_id = ? AND node_type = 'scene'",
    [PROJECT],
  );
  return Object.fromEntries(rows.map(({ id, ...revision }) => [id, revision]));
}

function snapshotTables(workspace: Workspace): Map<string, string[]> {
  // 履歴など renderer に公開しない表も、別プロセスの読み取り専用接続で比較する。
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const { writeFileSync } = require("node:fs");
    const [file, project, marker, output] = process.argv.slice(1);
    const db = new DatabaseSync(file, { readOnly: true });
    db.exec("BEGIN");
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    const snapshot = tables.map(({ name }) => {
      const escaped = name.replaceAll('"', '""');
      const statement = db.prepare('SELECT * FROM "' + escaped + '"');
      statement.setReadBigInts(true);
      const rows = statement.all().filter((row) =>
        name !== "project_settings" || row.project_id !== project || row.key !== marker);
      return [name, rows.map((row) => JSON.stringify(row, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value)).sort()];
    });
    db.close();
    writeFileSync(output, JSON.stringify(snapshot));
  `;
  const output = path.join(root!, "tables.json");
  execFileSync(
    process.execPath,
    [
      "--no-warnings",
      "-e",
      script,
      path.join(workspace.path, "grimodex.db"),
      PROJECT,
      MARKER,
      output,
    ],
    { stdio: ["ignore", "ignore", "inherit"], timeout: 15_000 },
  );
  return new Map(
    JSON.parse(readFileSync(output, "utf8")) as [string, string[]][],
  );
}

const expectedMention = (sceneId: string, codexEntryId: string): Mention => ({
  sceneId,
  codexEntryId,
  source: "body",
  role: "mentioned",
});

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
  root = mkdtempSync(path.join(os.tmpdir(), "grimodex-backfill-"));
  const appData = path.join(realpathSync(root), "app-data");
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

it("旧い印のある作品を開くと Matrix と関連場面の起点候補が戻り、紐づけと印だけが変わる", async () => {
  const workspace = await createWorkspace("old-marker");
  const { ensureMentionBackfillOnOpen } = await renderer(
    "@/features/codex/mentionBackfill",
  );
  const { matcherHash } = await renderer(
    "@/features/codex/bodyMentionIndexState",
  );
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const { selectNir1GraphSeedCandidates } = await renderer(
    "@/features/related-scenes/nir1GraphSeedCandidates",
  );
  const beforeRevisions = await revisions();
  await query(
    "INSERT INTO project_settings (project_id, key, value) VALUES (?, ?, ?)",
    [
      PROJECT,
      OLD_MARKER,
      JSON.stringify({
        format: 1,
        matcherHash: await matcherHash(ENTRIES),
        scenes: beforeRevisions,
      }),
    ],
    "run",
  );
  const before = snapshotTables(workspace);
  expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual([]);
  expect(await selectNir1GraphSeedCandidates(PROJECT, SCENES[0]!)).toEqual([]);
  expect(await readMarker()).toEqual({});

  recordCommands = true;
  try {
    await ensureMentionBackfillOnOpen(PROJECT, workspace);
  } finally {
    recordCommands = false;
  }
  expect(new Set(commands)).toEqual(
    new Set(["db_execute", "codex_rebuild_matcher", "codex_match_text"]),
  );
  expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual(
    SCENES.map((id) => expectedMention(id, "alice")),
  );
  expect(await selectNir1GraphSeedCandidates(PROJECT, SCENES[0]!)).toEqual([
    { entryId: "alice", name: "アリス", reason: "body" },
  ]);
  expect(await readMarker()).toEqual(beforeRevisions);
  const after = snapshotTables(workspace);
  expect(after.get("scene_codex_mentions")).toHaveLength(SCENES.length);

  commands.length = 0;
  recordCommands = true;
  try {
    await ensureMentionBackfillOnOpen(PROJECT, workspace);
  } finally {
    recordCommands = false;
  }
  expect(new Set(commands)).toEqual(new Set(["db_execute"]));
  const changedTables = [
    ...new Set([...before.keys(), ...after.keys()]),
  ].filter(
    (name) =>
      JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name)),
  );
  // grimodex_write_clock は、どの表への書き込みでも TRIGGER が進める DB の
  // 書込み連番（失効の合図で、利用者の内容ではない）。project_settings は印の
  // 行を除いて比べているので、ほかの行が変われば一覧に出る。
  expect(changedTables).toEqual([
    "grimodex_write_clock",
    "scene_codex_mentions",
  ]);
});

it("作業場の切り替えは実行中の 1 件だけを待ち、切り替え先に書かず、開き直すと続きを補う", async () => {
  const first = await createWorkspace("switch-from");
  const second = await createWorkspace("switch-to");
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  const { getCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  const { ensureMentionBackfillOnOpen } = await renderer(
    "@/features/codex/mentionBackfill",
  );
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const open = async (workspace: Workspace) => {
    expect(
      await useWorkspaceStore.getState().openWorkspace(workspace.path),
    ).toBe("opened");
    return getCurrentWorkspaceIdentity()!;
  };
  const reopened = await open(first);
  const hold = holdMatch(() => true);
  matchHold = hold;
  matchedTexts.length = 0;
  recordCommands = true;
  const automatic = ensureMentionBackfillOnOpen(PROJECT, reopened);
  let switched: Promise<Workspace> | undefined;
  let settled = false;
  try {
    await vi.waitFor(() => expect(hold.reached).toBe(true), { timeout: 8_000 });
    switched = open(second).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    hold.release();
    await switched;
    await automatic;
  } finally {
    matchHold = undefined;
    recordCommands = false;
    hold.release();
    await Promise.allSettled([switched, automatic]);
  }
  // 照合したのは実行中だった場面の本文だけで、残りの場面には進まない。
  // （照合器の鍵が失効していると、同じ本文を組み直してもう一度照合する。）
  expect(new Set(matchedTexts).size).toBe(1);
  expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual([]);
  expect(await readMarker()).toEqual({});

  const again = await open(first);
  expect(await readMarker()).toEqual({});
  await ensureMentionBackfillOnOpen(PROJECT, again);
  expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual(
    SCENES.map((id) => expectedMention(id, "alice")),
  );
  expect(await readMarker()).toEqual(await revisions());
});

it("同じ DB の別窓で明示の再走査を重ねても、新しい行を消さず未走査の版に印を付けない", async () => {
  const workspace = await createWorkspace("overlap");
  const { ensureMentionBackfillOnOpen } = await renderer(
    "@/features/codex/mentionBackfill",
  );
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const oldMatch = holdMatch(() => true);
  const newMatch = holdMatch((text) => text.includes("改稿"));
  matchHold = oldMatch;
  const automatic = ensureMentionBackfillOnOpen(PROJECT, workspace);
  try {
    await vi.waitFor(() => expect(oldMatch.reached).toBe(true), {
      timeout: 8_000,
    });
    // renderer のモジュールと IPC sender を窓ごとに分け、main と native は共用する。
    vi.resetModules();
    await senderContext.run(8, async () => {
      const { setCurrentWorkspaceIdentity } = await renderer(
        "@/runtime/workspaceIdentity",
      );
      const { publishCurrentProjectId } = await renderer(
        "@/application/project/currentProjectAuthority",
      );
      setCurrentWorkspaceIdentity(workspace);
      publishCurrentProjectId(PROJECT);
      const { updateCodexEntry } = await renderer("@/features/codex/api");
      const { enqueueRescan } = await renderer(
        "@/features/codex/mentionRescanQueue",
      );
      expect(
        await updateCodexEntry(PROJECT, "alice", { name: "ボブ" }),
      ).toBeTruthy();
      await enqueueRescan();
      expect(
        await updateCodexEntry(PROJECT, "chloe", { name: "アリス" }),
      ).toBeTruthy();
      await enqueueRescan();
      expect(await readMarker()).toEqual(await revisions());
    });

    const oldRevisions = await revisions();
    const { saveSceneContent } = await renderer("@/features/tree/api");
    await saveSceneContent(SCENES[0]!, body("ボブの場面を改稿した。"));
    expect((await revisions())[SCENES[0]!]).not.toEqual(
      oldRevisions[SCENES[0]!],
    );
    matchHold = newMatch;
    oldMatch.release();
    await vi.waitFor(() => expect(newMatch.reached).toBe(true), {
      timeout: 8_000,
    });
    expect(await readMarker()).toEqual(oldRevisions);
    expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual(
      SCENES.map((id) => expectedMention(id, "chloe")),
    );
  } finally {
    matchHold = undefined;
    oldMatch.release();
    newMatch.release();
    await automatic;
  }
  expect(await listAllSceneCodexMentionsForProject(PROJECT)).toEqual([
    expectedMention(SCENES[0]!, "alice"),
    expectedMention(SCENES[1]!, "chloe"),
  ]);
  expect(await readMarker()).toEqual(await revisions());
});
