// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { IPC, type NapiBackendLike } from "../shared/ipcContract.js";
import type { AgentWireResponse } from "./mastra/agentWire.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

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
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleEventIndex: vi.fn(),
  scheduleCodexIndex: vi.fn(),
  scheduleSceneIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", async (original) => ({
  ...(await original<object>()),
  scheduleImeExportRefresh: vi.fn(),
}));

const projectId = "default-project";
const scenes = ["scene-1", "scene-2"];
const sender = { id: 7, isDestroyed: () => false, once: () => undefined };
const commands: string[] = [];
let root: string;
let backend: NapiBackendLike;
let gate: Awaited<
  ReturnType<typeof import("./profileEgress.js").createProfileEgressGate>
>;

function dispatchToMain(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`IPC ハンドラーがありません: ${channel}`);
  commands.push(channel === IPC.invoke ? String(args[0]) : channel);
  return handler({ sender }, ...args);
}

// Electron の型検査へ renderer (DOM) のソースを取り込まない。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function renderer(specifier: string): Promise<Record<string, any>> {
  return import(/* @vite-ignore */ specifier);
}

beforeAll(async () => {
  root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), "grimodex-create-mentions-")),
  );
  mocks.userData = path.join(root, "app-data");
  mkdirSync(mocks.userData);
  const addon = path.resolve(
    __dirname,
    "../native/grimodex-node/grimodex-node.node",
  );
  const { Backend } = createRequire(import.meta.url)(addon) as {
    Backend: new (appData: string) => NapiBackendLike;
  };
  backend = new Backend(mocks.userData);
  const { createProfileEgressGate } = await import("./profileEgress.js");
  const { registerEventBus } = await import("./events.js");
  const { registerIpcRouter } = await import("./ipc.js");
  gate = await createProfileEgressGate(backend);
  registerEventBus(backend, undefined, gate);
  registerIpcRouter(backend, {}, undefined, undefined, { active: false }, gate);
  await import("../preload/index.js");
});

afterAll(async () => {
  try {
    if (backend)
      expect(
        JSON.parse(await backend.shutdownWorkspaceLifecycle!()).status,
      ).toBe("closed");
  } finally {
    vi.unstubAllGlobals();
    if (root) rmSync(root, { recursive: true, force: true });
  }
});

async function snapshotTables(workspace: string) {
  const db = await openSqliteInChildProcess(
    path.join(workspace, "grimodex.db"),
    {
      readOnly: true,
      readBigInts: true,
      requestTimeoutMs: 15_000,
    },
  );
  try {
    await db.exec("BEGIN");
    const tables = await db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
      )
      .all();
    const snapshot = new Map<string, string[]>();
    for (const { name } of tables) {
      const table = String(name);
      const rows = await db
        .prepare('SELECT * FROM "' + table.replaceAll('"', '""') + '"')
        .all();
      snapshot.set(
        table,
        rows
          .filter(
            (row) =>
              table !== "project_settings" ||
              row.project_id !== projectId ||
              row.key !== "internal.codex.bodyMentionIndex.v3",
          )
          .map((row) =>
            JSON.stringify(row, (_key, value) =>
              typeof value === "bigint" ? value.toString() : value,
            ),
          )
          .sort(),
      );
    }
    return snapshot;
  } finally {
    await db.close();
  }
}

async function writeByAgent(
  toolName: "create_codex_entry" | "update_codex_entry",
  input: Record<string, string>,
): Promise<string> {
  const { updateProject } = await renderer("@/features/project/api");
  await updateProject(projectId, {
    aiPolicy: JSON.stringify({
      preset: "full",
      toggles: {
        chat: true,
        bodyWrite: true,
        analysis: true,
        structureWrite: true,
        knowledgeWrite: true,
      },
    }),
  });
  const { useProjectStore } = await renderer("@/features/project/projectStore");
  await useProjectStore.getState().refreshProjects();
  const { createSession, addMessage } = await renderer(
    "@/features/chat/chatApi",
  );
  const session = await createSession(projectId, "作成の試験");
  const { id: chatMessageId } = await addMessage(session.id, "assistant", "", {
    recordTimelapse: false,
  });
  const { issueAgentAuthorityCapabilitiesForSender, agentAuthorityRequestId } =
    await import("./ipc.js");
  const toolCallId = `${toolName}-call`;
  const executionId = `${toolName}-turn`;
  const response = (await issueAgentAuthorityCapabilitiesForSender(
    sender.id,
    {
      chatMessageId,
      model: "gpt-test",
      auditContext: { projectId, executionId, pathId: "chat_agent_main" },
    },
    { blocks: [{ type: "tool_use", id: toolCallId, name: toolName, input }] },
    backend,
    gate.issueCallerIdentity(sender.id),
  )) as AgentWireResponse;
  const grant = response.agentAuthorityCapabilities?.[toolCallId];
  if (!grant) throw new Error("書込みの許可がありません");
  const requestId = agentAuthorityRequestId({
    toolName,
    projectId,
    executionId,
    toolCallId,
  });
  const { agentCreateCodexEntry, agentUpdateCodexEntry } = await renderer(
    "@/features/agent-writes/codex",
  );
  const writeOpts = {
    projectId,
    chatMessageId,
    toolCallId,
    executionId,
    agentAuthorityCapability: grant.capability,
    mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
  };
  const { id: entryId, ...fields } = input;
  const result =
    toolName === "create_codex_entry"
      ? await agentCreateCodexEntry(
          { ...input, requestId },
          chatMessageId,
          writeOpts,
        )
      : await agentUpdateCodexEntry(
          { ...fields, entryId, requestId },
          chatMessageId,
          { writeOpts },
        );
  // 許可が項目の id を決めるのは、作成の時だけ。
  expect(result.id).toBe(input.id ?? grant.expectedEntityId);
  return result.id;
}

async function restoreFromTrash(
  subKind: "codex-entry" | "scene" | "snippet",
  payload: Record<string, unknown>,
): Promise<string> {
  const { createTrashItem } = await renderer("@/features/trash-bin/api");
  const { dispatchDrop } = await renderer(
    "@/features/trash-bin/pickupHandlers",
  );
  const item = await createTrashItem(
    {
      projectId,
      kind: "structure-item",
      subKind,
      previewText: payload.name ?? payload.title,
      payload,
    },
    { charCount: 0, isInteresting: true },
  );
  const kind = {
    "codex-entry": "codex-panel",
    scene: "scenes-panel",
    snippet: "snippets-panel",
  }[subKind];
  const start = commands.length;
  const result = await dispatchDrop(item, { kind }, { x: 0, y: 0 }, projectId);
  expect(result).toMatchObject({ ok: true });
  expect(commands.slice(start)).toContain("trash_bin_restore");
  return result.newId;
}

async function create(route: string): Promise<string[]> {
  const entry = { id: "alice", name: "アリス", type: "character" };
  if (route === "AI") {
    const input = { type: entry.type, name: entry.name };
    return [await writeByAgent("create_codex_entry", input)];
  }
  if (route === "取り込み") {
    const { importCodexEntries } = await renderer(
      "@/features/import/importApi",
    );
    const entries = [entry, { ...entry, id: "chloe", name: "クロエ" }].map(
      (item) => ({
        ...item,
        ncId: `nc-${item.id}`,
        aliases: [],
        summary: "紹介",
        content: "{}",
        contextMode: "mentioned",
        tagsCache: "[]",
      }),
    );
    const { captureImportDestination } = await renderer(
      "@/features/import/importDestination",
    );
    expect(
      await importCodexEntries(captureImportDestination(), entries),
    ).toEqual({
      imported: 2,
      errors: [],
    });
    return entries.map(({ id }) => id);
  }
  if (route === "復元") {
    const id = await restoreFromTrash("codex-entry", {
      category: entry.type,
      name: entry.name,
      body: JSON.stringify({ type: "doc", content: [] }),
      parentId: null,
      contextMode: "mentioned",
    });
    return [id];
  }
  const { createCodexEntry } = await renderer("@/features/codex/api");
  return [(await createCodexEntry({ ...entry, projectId })).id];
}

it("スニペットの復元では言及の再走査を予約しない", async () => {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  const workspace = path.join(root, "スニペット");
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
  const backfill = await renderer("@/features/codex/mentionBackfill");
  const schedule = vi.spyOn(backfill, "scheduleMentionBackfill");
  try {
    await restoreFromTrash("snippet", { title: "メモ", body: "{}" });
    expect(schedule).not.toHaveBeenCalled();
  } finally {
    schedule.mockRestore();
  }
});

it.each(["手動", "AI", "取り込み", "復元"])(
  "%s の後、既存の場面の言及と印だけを補う",
  async (route) => {
    const { useWorkspaceStore } = await renderer("@/features/workspace/store");
    const workspace = path.join(root, route);
    expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
      "opened",
    );
    const { getCurrentWorkspaceIdentity } = await renderer(
      "@/runtime/workspaceIdentity",
    );
    const { createCodexEntry, listCodexMatchTargets } = await renderer(
      "@/features/codex/api",
    );
    const { createNode } = await renderer("@/features/tree/api");
    const { ensureMentionBackfillOnOpen } = await renderer(
      "@/features/codex/mentionBackfill",
    );
    const { isBodyMentionIndexReady } = await renderer(
      "@/features/codex/bodyMentionIndexState",
    );
    const { listAllSceneCodexMentionsForProject } = await renderer(
      "@/features/codex/sceneCodexPinsApi",
    );
    for (const id of scenes) {
      await createNode({
        id,
        projectId,
        nodeType: "scene",
        title: id,
        sortOrder: id,
        content: JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: `アリスとクロエ。${id}`,
                  marks: [
                    { type: "codexSemanticLink", attrs: { entryId: "alice" } },
                  ],
                },
              ],
            },
          ],
        }),
      });
    }
    // 準備用の項目の予約を本試験に持ち越さない。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await createCodexEntry({
        projectId,
        id: "seed",
        type: "character",
        name: "別人",
      });
      await vi.advanceTimersByTimeAsync(2500);
    } finally {
      vi.useRealTimers();
    }
    await ensureMentionBackfillOnOpen(projectId, getCurrentWorkspaceIdentity());
    const ready = async () =>
      isBodyMentionIndexReady(
        projectId,
        await listCodexMatchTargets(projectId),
      );
    expect(await ready()).toBe(true);
    expect(await listAllSceneCodexMentionsForProject(projectId)).toEqual([]);

    // 読み取り専用の比較に時間がかかっても、比較前の書込みを防ぐ。
    const { useEditorSessionStore } = await renderer(
      "@/features/editor/editorSessionStore",
    );
    const { setDocumentDirty } = useEditorSessionStore.getState();
    const scan = vi.spyOn(
      await renderer("@/features/editor/beat/bodyMentionApi"),
      "upsertSceneBodyMentions",
    );
    setDocumentDirty(scenes[0], true);
    let ids: string[];
    let before: Map<string, string[]>;
    try {
      ids = await create(route);
      commands.length = 0;
      expect(await ready()).toBe(false);
      before = await snapshotTables(workspace);
    } finally {
      setDocumentDirty(scenes[0], false);
    }
    await vi.waitFor(
      async () => {
        expect(await ready()).toBe(true);
      },
      { timeout: 10_000 },
    );
    // 何件作っても、走査は場面ごとに 1 回。
    const scanned = scan.mock.calls.map(([sceneId]) => sceneId).sort();
    scan.mockRestore();
    expect(scanned).toEqual(scenes);
    expect(new Set(commands)).toEqual(
      new Set(["db_execute", "codex_rebuild_matcher", "codex_match_text"]),
    );
    const mentions = await listAllSceneCodexMentionsForProject(projectId);
    const linked = ids.includes("alice");
    expect(mentions).toHaveLength(
      scenes.length * (ids.length + Number(linked)),
    );
    if (linked)
      for (const sceneId of scenes)
        expect(mentions).toContainEqual({
          sceneId,
          codexEntryId: "alice",
          source: "semantic",
          role: "mentioned",
        });
    for (const sceneId of scenes)
      for (const codexEntryId of ids)
        expect(mentions).toContainEqual({
          sceneId,
          codexEntryId,
          source: "body",
          role: "mentioned",
        });
    const after = await snapshotTables(workspace);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      (key) =>
        JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)),
    );
    expect(changed).toEqual(["grimodex_write_clock", "scene_codex_mentions"]);
  },
);

/** アプリの外から、項目の行を直接変える。 */
async function writeOutside(workspace: string, sql: string) {
  const db = await openSqliteInChildProcess(
    path.join(workspace, "grimodex.db"),
    { requestTimeoutMs: 15_000 },
  );
  try {
    await db.exec(sql);
  } finally {
    await db.close();
  }
  const { fanOutCodexChanges } = await renderer(
    "@/features/concurrency/externalWriteCodexFanOut",
  );
  await fanOutCodexChanges(
    projectId,
    () => true,
    () => {},
  );
}

const ALICE = "scene-1/alice";
const OTHERS = ["scene-1/seed", "scene-2/seed"];
const RENAMED = [...OTHERS, "scene-2/alice"];

/** 削除した項目の言及の行が、項目と一緒に無くなったことを確かめる。 */
async function settledWithout(entryId: string) {
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const rows: { codexEntryId: string }[] =
    await listAllSceneCodexMentionsForProject(projectId);
  expect(rows.map((row) => row.codexEntryId)).not.toContain(entryId);
}

/** 二つの場面と二つの項目を置き、走査が済んだ所から始める。 */
async function indexedWorkspace(route: string, byAgent: boolean) {
  const { useWorkspaceStore } = await renderer("@/features/workspace/store");
  const workspace = path.join(root, route);
  expect(await useWorkspaceStore.getState().openWorkspace(workspace)).toBe(
    "opened",
  );
  const { getCurrentWorkspaceIdentity } = await renderer(
    "@/runtime/workspaceIdentity",
  );
  const { createCodexEntry, listCodexMatchTargets } = await renderer(
    "@/features/codex/api",
  );
  const { createNode } = await renderer("@/features/tree/api");
  const { ensureMentionBackfillOnOpen } = await renderer(
    "@/features/codex/mentionBackfill",
  );
  const { isBodyMentionIndexReady } = await renderer(
    "@/features/codex/bodyMentionIndexState",
  );
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  const texts = ["アリスと別人が来た。", "別人がクロエを呼ぶ。"];
  for (const [index, id] of scenes.entries()) {
    await createNode({
      id,
      projectId,
      nodeType: "scene",
      title: id,
      sortOrder: `a${index}`,
      content: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: texts[index] }],
          },
        ],
      }),
    });
  }
  const backfill = await renderer("@/features/codex/mentionBackfill");
  // 準備の段の予約が後から走ると、確かめたい段の予約が無くても揃ってしまう。
  const withoutReservation = async <T>(work: () => Promise<T>): Promise<T> => {
    const schedule = vi
      .spyOn(backfill, "scheduleMentionBackfill")
      .mockImplementation(() => {});
    try {
      return await work();
    } finally {
      schedule.mockRestore();
    }
  };
  const alice = await withoutReservation(async () => {
    const type = "character";
    await createCodexEntry({ projectId, id: "seed", type, name: "別人" });
    // AI が変えられるのは、AI が作った名前だけ。
    if (byAgent)
      return writeByAgent("create_codex_entry", { type, name: "アリス" });
    await createCodexEntry({ projectId, id: "alice", type, name: "アリス" });
    return "alice";
  });
  const fill = () =>
    ensureMentionBackfillOnOpen(projectId, getCurrentWorkspaceIdentity());
  await fill();
  await useCodexStore.getState().loadEntries();

  const mentions = async (): Promise<string[]> =>
    (await listAllSceneCodexMentionsForProject(projectId))
      .map(
        (row: { sceneId: string; codexEntryId: string }) =>
          `${row.sceneId}/${row.codexEntryId === alice ? "alice" : row.codexEntryId}`,
      )
      .sort();
  const settled = (rows: string[]) =>
    vi.waitFor(
      async () => {
        expect(await mentions()).toEqual([...rows].sort());
        expect(
          await isBodyMentionIndexReady(
            projectId,
            await listCodexMatchTargets(projectId),
          ),
        ).toBe(true);
      },
      { timeout: 10_000, interval: 100 },
    );
  await settled([ALICE, ...OTHERS]);
  return { workspace, alice, fill, settled, withoutReservation };
}

it.each([
  ["手動の改名", RENAMED],
  ["手動の別名の追加", [ALICE, ...RENAMED]],
  ["続けて二度の手動の改名", RENAMED],
  ["本文ごとの改名", [ALICE, ...RENAMED]],
  ["AI の改名", RENAMED],
  ["AI の改名の取り消し", [ALICE, ...OTHERS]],
  ["AI の改名のやり直し", RENAMED],
  ["外部の道具の改名", RENAMED],
  ["外部の道具の作成", [ALICE, ...OTHERS, "scene-2/chloe"]],
  ["地図の付箋からの作成", [ALICE, ...OTHERS, "scene-2/created"]],
  ["地図の枠からの作成", [ALICE, ...OTHERS, "scene-2/created"]],
  ["重なる長い名前の項目の削除", [ALICE, ...OTHERS, "scene-2/short"]],
])(
  "%s の後、ほかの項目だけが出ていた場面の言及も揃う",
  async (route, expected) => {
    const { workspace, alice, fill, settled, withoutReservation } =
      await indexedWorkspace(route, route.startsWith("AI"));
    const { updateCodexEntry } = await renderer("@/features/codex/api");
    const { useGlobalHistoryStore } = await renderer(
      "@/store/globalHistoryStore",
    );
    const rename = { name: "クロエ" };
    let created = "";
    if (route === "手動の改名")
      await updateCodexEntry(projectId, "alice", rename);
    else if (route === "手動の別名の追加")
      await updateCodexEntry(projectId, "alice", { aliases: '["クロエ"]' });
    else if (route === "続けて二度の手動の改名") {
      await updateCodexEntry(projectId, "alice", { name: "ダイアナ" });
      await updateCodexEntry(projectId, "alice", rename);
    } else if (route === "外部の道具の改名")
      await writeOutside(
        workspace,
        "UPDATE codex_entries SET name = 'クロエ', version = version + 1 WHERE id = 'alice'",
      );
    else if (route === "外部の道具の作成")
      await writeOutside(
        workspace,
        `INSERT INTO codex_entries (id, project_id, type, name) VALUES ('chloe', '${projectId}', 'character', 'クロエ')`,
      );
    else if (route.startsWith("地図の")) {
      const map = await renderer("@/features/map/mapApi");
      const { id: boardId } = await map.createBoard(projectId, "地図");
      const at = { boardId, x: 0, y: 0, title: "クロエ" };
      const { sticky, position } = await map.createSticky(at);
      const options = { projectId, codexType: "character" };
      if (route === "地図の付箋からの作成") {
        const { newEntityId } = await map.promoteSticky(
          sticky.id,
          position.id,
          "codex",
          options,
        );
        created = newEntityId;
      } else {
        const frame = await map.createFrame({ ...at, width: 400, height: 400 });
        created = (await map.promoteFrame(frame.id, boardId, options))
          .newEntityId;
      }
    } else if (route === "重なる長い名前の項目の削除") {
      const { createCodexEntry, deleteCodexEntry } = await renderer(
        "@/features/codex/api",
      );
      const type = "character";
      await withoutReservation(async () => {
        for (const [id, name] of [
          ["long", "クロエを呼ぶ"],
          ["short", "クロエ"],
        ])
          await createCodexEntry({ projectId, id, type, name });
      });
      await fill();
      await settled([ALICE, ...OTHERS, "scene-2/long"]);
      await deleteCodexEntry(projectId, "long");
    } else if (route === "本文ごとの改名") {
      const { prepareRenamePropagation, applyRenamePropagation } =
        await renderer("@/features/codex/rename/renameEngine");
      const names = { oldName: "アリス", newName: "クロエ" };
      const target = { projectId, entryId: alice, ...names };
      await withoutReservation(() =>
        updateCodexEntry(projectId, alice, rename),
      );
      await fill();
      await settled(RENAMED);
      const { occurrences } = await prepareRenamePropagation(target);
      await applyRenamePropagation({ ...target, selected: occurrences });
    } else {
      const renameByAgent = () =>
        writeByAgent("update_codex_entry", { id: alice, ...rename });
      const { undo, redo } = useGlobalHistoryStore.getState();
      if (route === "AI の改名") await renameByAgent();
      else {
        await withoutReservation(renameByAgent);
        await fill();
        await settled(RENAMED);
        if (route === "AI の改名の取り消し") await undo();
        else {
          await withoutReservation(undo);
          await fill();
          await settled([ALICE, ...OTHERS]);
          await redo();
        }
      }
    }
    await settled(
      expected.map((row) => row.replace("created", created || "created")),
    );
  },
);

it.each([
  "手動の削除の取り消し",
  "手動の削除の取り消しと開き直し",
  "AI の作成のやり直し",
  "ゴミ箱からの復元",
  "版の復元",
])("%s で作り直した項目の言及も揃う", async (route) => {
  const { workspace, alice, fill, settled, withoutReservation } =
    await indexedWorkspace(route, route.startsWith("AI"));
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const { undo, redo } = useGlobalHistoryStore.getState();
  if (route === "AI の作成のやり直し") {
    await undo();
    await settledWithout(alice);
    await redo();
  } else if (route === "版の復元") {
    const { createProjectSnapshot, restoreProjectSnapshot } = await renderer(
      "@/features/revision/projectSnapshotApi",
    );
    const name = "作り直す前";
    const { id } = await createProjectSnapshot({ name });
    await withoutReservation(() => useCodexStore.getState().remove(alice));
    await settledWithout(alice);
    await restoreProjectSnapshot(id, name, { scopes: ["codex"] });
    // 復元の後は画面を読み直すので、作品を開いた時の補いが走る。
    await fill();
  } else {
    await useCodexStore.getState().remove(alice);
    await settledWithout(alice);
    if (route === "ゴミ箱からの復元") {
      const restored = await restoreFromTrash("codex-entry", {
        category: "character",
        name: "アリス",
        body: JSON.stringify({ type: "doc", content: [] }),
        parentId: null,
        contextMode: "mentioned",
      });
      expect(restored).not.toBe(alice);
      await settled([`scene-1/${restored}`, ...OTHERS]);
      return;
    }
    if (route === "手動の削除の取り消し") await undo();
    else {
      // 取り消した直後に閉じ、予約が走る前に開き直した形。
      await withoutReservation(undo);
      const { useWorkspaceStore } = await renderer(
        "@/features/workspace/store",
      );
      for (const next of [path.join(root, "別の作業場"), workspace])
        expect(await useWorkspaceStore.getState().openWorkspace(next)).toBe(
          "opened",
        );
      await settledWithout(alice);
      await fill();
    }
  }
  await settled([ALICE, ...OTHERS]);
});

/** 場面を画面と同じ口で削除し、取り消しかゴミ箱から入れ直す。 */
async function reinsertScene(route: string, id: string, rest: string[]) {
  const { useTreeStore } = await renderer("@/features/tree/treeStore");
  const { loadSceneContent } = await renderer("@/features/tree/api");
  const { CONFIRMED_IN_EXISTING_DIALOG } = await renderer(
    "@/features/tree/deleteConfirmGate",
  );
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const { listAllSceneCodexMentionsForProject } = await renderer(
    "@/features/codex/sceneCodexPinsApi",
  );
  const body = await loadSceneContent(id);
  await useTreeStore.getState().reloadTreeOrThrow(projectId);
  expect(
    await useTreeStore
      .getState()
      .deleteNode(id, { confirmed: CONFIRMED_IN_EXISTING_DIALOG }),
  ).toBe(true);
  expect(
    (await listAllSceneCodexMentionsForProject(projectId)).map(
      (row: { sceneId: string; codexEntryId: string }) =>
        `${row.sceneId}/${row.codexEntryId}`,
    ),
  ).toEqual(rest);

  let restored = id;
  if (route === "削除の取り消し") await useGlobalHistoryStore.getState().undo();
  else
    restored = await restoreFromTrash("scene", {
      originalId: id,
      title: id,
      body,
      beats: "[]",
      povCharacterId: null,
      folderHintId: null,
      folderHintName: null,
      metadata: {},
    });
  expect(await loadSceneContent(restored)).toBe(body);
  return restored;
}

const REINSERT = ["削除の取り消し", "ゴミ箱からの復元"];

it.each(REINSERT)("%s で場面を入れ直した後、言及を照合する", async (route) => {
  const { settled } = await indexedWorkspace(`場面の${route}`, false);
  const [id, other] = scenes;
  const restored = await reinsertScene(route, id, [`${other}/seed`]);
  await settled([`${restored}/alice`, `${restored}/seed`, `${other}/seed`]);
});

it.each(
  REINSERT.flatMap((route) => [
    [route, "ゴミ箱にある項目"],
    [route, "別の作品の項目"],
  ]),
)(
  "%s で入れ直した場面の本文が%sを指す時、その項目を言及に入れない",
  async (route, target) => {
    const { workspace, fill, settled, withoutReservation } =
      await indexedWorkspace(`${route}と${target}`, false);
    const [id, other] = scenes;
    const { saveSceneContent } = await renderer("@/features/tree/api");
    const { useCodexStore } = await renderer("@/features/codex/codexStore");
    const foreign = target === "別の作品の項目";
    const entryId = foreign ? "foreign" : "alice";
    if (foreign)
      await withoutReservation(() =>
        writeOutside(
          workspace,
          `INSERT INTO projects (id, title) VALUES ('other-project', '別の作品');
           INSERT INTO codex_entries (id, project_id, type, name) VALUES ('${entryId}', 'other-project', 'character', 'クロエ');`,
        ),
      );
    // 本文は、名前の文字と項目の id の両方で同じ項目を指す。
    await saveSceneContent(
      id,
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: foreign ? "クロエ" : "アリス",
                marks: [{ type: "codexSemanticLink", attrs: { entryId } }],
              },
              { type: "text", text: "と別人が来た。" },
            ],
          },
        ],
      }),
    );
    if (!foreign)
      await withoutReservation(() => useCodexStore.getState().remove(entryId));
    await fill();
    await settled([`${id}/seed`, `${other}/seed`]);

    const restored = await reinsertScene(route, id, [`${other}/seed`]);
    await settled([`${restored}/seed`, `${other}/seed`]);
  },
);

it("原稿の取り込みの後、入れた場面を 1 回ずつ照合する", async () => {
  const { settled } = await indexedWorkspace("原稿の取り込み", false);
  const { importChapters } = await renderer("@/features/import/importApi");
  const { captureImportDestination } = await renderer(
    "@/features/import/importDestination",
  );
  const schedule = vi.spyOn(
    await renderer("@/features/codex/mentionBackfill"),
    "scheduleMentionBackfill",
  );
  const scan = vi.spyOn(
    await renderer("@/features/editor/beat/bodyMentionApi"),
    "upsertSceneBodyMentions",
  );
  const added = ["new-1", "new-2", "new-3"];
  try {
    const { errors, sceneIds } = await importChapters(
      captureImportDestination(),
      [
        {
          id: "chapter",
          title: "章",
          scenes: added.map((id) => ({
            id,
            title: id,
            body: "アリスと別人が来た。",
          })),
        },
      ],
    );
    expect({ errors, sceneIds }).toEqual({ errors: [], sceneIds: added });
    await settled([
      ALICE,
      ...OTHERS,
      ...added.flatMap((id) => [`${id}/alice`, `${id}/seed`]),
    ]);
    expect(schedule.mock.calls).toEqual([[projectId]]);
    expect(scan.mock.calls.map(([id]) => id).sort()).toEqual(added);
  } finally {
    schedule.mockRestore();
    scan.mockRestore();
  }
});

/** 人が承認した抽出の書込みを 1 件、画面と同じ口で確定する。 */
async function commitExtraction(
  workspace: string,
  kind: "codex.entry.create" | "codex.entry.patch",
  payload: Record<string, unknown>,
): Promise<{ commitId: string; sessionId: string }> {
  const { invoke } = await renderer("@/lib/tauri");
  const workspaceBinding = await invoke(
    "narrative_extraction_capture_workspace_binding",
    { expectedWorkspacePath: workspace },
  );
  const { version } = await invoke("narrative_runtime_policy_get");
  await invoke("narrative_runtime_policy_set", {
    payload: {
      expectedVersion: version,
      runtimeMode: "manual-apply",
      maintenanceEnabled: false,
      genericImportEnabled: false,
      backgroundAiEnabled: false,
    },
  });
  const [runId, taskId] = ["extraction-run", "extraction-task"];
  const proposalSetId = "extraction-set";
  const sourceKey = `snapshot:${runId}`;
  const read = { kind: "snapshot-document", revisionToken: "v1" };
  // 鍵の順は、Native が要約を取る時の並びに揃える。
  const readSet = [{ inputRef: sourceKey, ...read }];
  await invoke("narrative_extraction_create_run", {
    payload: {
      runId,
      projectId,
      surfacePathId: "codex.extract",
      scopeJson: {},
      specJson: { domain: "codex" },
      specDigest: "spec",
      snapshotDigest: "v1",
      tasks: [{ taskId, taskKind: "codex.plan-proposals" }],
    },
    workspaceBinding,
  });
  const saved = await invoke("narrative_extraction_save_proposal_set", {
    payload: {
      runId,
      projectId,
      proposalSetId,
      setKind: "codex.extract.review@1",
      proposals: [
        {
          proposalId: "extraction-proposal",
          proposalKey: "extraction-proposal",
          kind,
          payloadJson: payload,
          reconciliationEnvelope: {
            schemaVersion: 1,
            runId,
            taskId,
            reconcilerId: "test.record",
            reconcilerVersion: "1.0.0",
            proposalSchemaId: "narrative.test",
            proposalSchemaVersion: "1",
            sourceBasis: [
              {
                sourceKind: read.kind,
                sourceKey,
                revisionToken: read.revisionToken,
              },
            ],
            evidenceSet: [],
            readSet,
            readSetDigest: `sha256:${createHash("sha256")
              .update(JSON.stringify(readSet))
              .digest("hex")}`,
            changeKind: "add",
          },
        },
      ],
    },
    workspaceBinding,
  });
  const { proposalId, revisionId } = saved.proposals[0];
  await invoke("narrative_extraction_append_human_decision", {
    payload: { runId, projectId, proposalId, revisionId, decision: "approved" },
  });
  const { prepareAndApplyCodexCommit } = await renderer(
    "@/application/narrative-extraction/codexCommitCoordinator",
  );
  const sessionId = "extraction-session";
  const { applied } = await prepareAndApplyCodexCommit({
    projectId,
    runId,
    proposalSetId,
    requestId: "extraction-commit",
    sessionId,
    operations: [{ operation: { kind, payload }, proposalId, revisionId }],
  });
  expect(applied.status).toBe("applied");
  return { commitId: applied.commitId, sessionId };
}

it("本文だけの版の復元で、版の後に作った項目の言及も揃う", async () => {
  const { fill, settled, withoutReservation } = await indexedWorkspace(
    "本文だけの版の復元",
    false,
  );
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const { createProjectSnapshot, restoreProjectSnapshot } = await renderer(
    "@/features/revision/projectSnapshotApi",
  );
  const name = "項目を作る前";
  const { id } = await createProjectSnapshot({ name });
  await withoutReservation(() =>
    createCodexEntry({
      projectId,
      id: "chloe",
      type: "character",
      name: "クロエ",
    }),
  );
  await fill();
  const rows = [ALICE, ...OTHERS, "scene-2/chloe"];
  await settled(rows);
  await restoreProjectSnapshot(id, name, { scopes: ["body"] });
  await settledWithout("chloe");
  await fill();
  await settled(rows);
});

it("補いの途中で削除と取り消しが続いても、その項目の言及が揃う", async () => {
  const { alice, fill, settled, withoutReservation } = await indexedWorkspace(
    "補いの途中の作り直し",
    false,
  );
  const { createCodexEntry } = await renderer("@/features/codex/api");
  const { useCodexStore } = await renderer("@/features/codex/codexStore");
  const { useGlobalHistoryStore } = await renderer(
    "@/store/globalHistoryStore",
  );
  const { useEditorSessionStore } = await renderer(
    "@/features/editor/editorSessionStore",
  );
  const { setDocumentDirty } = useEditorSessionStore.getState();
  const api = await renderer("@/features/editor/beat/bodyMentionApi");
  // 項目を 1 つ足して全場面を走査し直させ、1 つ目の場面の後を入力中の形で止める。
  await withoutReservation(() =>
    createCodexEntry({
      projectId,
      id: "diana",
      type: "character",
      name: "ダイアナ",
    }),
  );
  const upsert = api.upsertSceneBodyMentions;
  let scanned = 0;
  const spy = vi
    .spyOn(api, "upsertSceneBodyMentions")
    .mockImplementation(async (...args: unknown[]) => {
      await upsert(...args);
      if (++scanned === 1) setDocumentDirty(scenes[1], true);
    });
  let run: Promise<void> | undefined;
  try {
    run = fill();
    await vi.waitFor(() => expect(scanned).toBe(1), { timeout: 10_000 });
    await withoutReservation(async () => {
      await useCodexStore.getState().remove(alice);
      await settledWithout(alice);
      await useGlobalHistoryStore.getState().undo();
    });
    await settledWithout(alice);
  } finally {
    setDocumentDirty(scenes[1], false);
    await run;
    spy.mockRestore();
  }
  await fill();
  await settled([ALICE, ...OTHERS]);
});

it.each(["確定", "確定の取り消し", "作成のやり直し"])(
  "抽出の%s の後も言及が揃う",
  async (route) => {
    const { workspace, fill, settled, withoutReservation } =
      await indexedWorkspace(`抽出の${route}`, false);
    const { undoCodexCommit, redoCodexCommit } = await renderer(
      "@/application/narrative-extraction/codexCommitCoordinator",
    );
    const commit = () =>
      route === "確定の取り消し"
        ? commitExtraction(workspace, "codex.entry.patch", {
            entryId: "alice",
            baseVersion: 1,
            aliases: { kind: "set", values: ["クロエ"] },
            narrativeEntityId: "extracted-alice",
          })
        : commitExtraction(workspace, "codex.entry.create", {
            entryId: "chloe",
            typeSlug: "character",
            name: "クロエ",
            summary: null,
            aliases: [],
            parentId: null,
            content: '{"type":"doc","content":[]}',
            narrativeEntityId: "extracted-chloe",
          });
    const created = [ALICE, ...OTHERS, "scene-2/chloe"];
    if (route === "確定") {
      await commit();
      await settled(created);
      return;
    }
    const applied = await withoutReservation(commit);
    await fill();
    await settled(route === "作成のやり直し" ? created : [ALICE, ...RENAMED]);
    const replay = (requestId: string) => ({
      projectId,
      ...applied,
      requestId,
    });
    if (route === "確定の取り消し") {
      await undoCodexCommit(replay("extraction-undo"));
      await settled([ALICE, ...OTHERS]);
      return;
    }
    await withoutReservation(() => undoCodexCommit(replay("extraction-undo")));
    await settledWithout("chloe");
    await redoCodexCommit(replay("extraction-redo"));
    await settled(created);
  },
);
