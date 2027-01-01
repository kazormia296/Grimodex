// @vitest-environment happy-dom
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

async function createByAgent(name: string) {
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
  const toolName = "create_codex_entry";
  const toolCallId = "create-character";
  const executionId = "create-turn";
  const input = { type: "character", name };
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
  if (!grant?.expectedEntityId) throw new Error("作成の許可がありません");
  const requestId = agentAuthorityRequestId({
    toolName,
    projectId,
    executionId,
    toolCallId,
  });
  const { agentCreateCodexEntry } = await renderer(
    "@/features/agent-writes/codex",
  );
  const result = await agentCreateCodexEntry(
    { ...input, requestId },
    chatMessageId,
    {
      projectId,
      chatMessageId,
      toolCallId,
      executionId,
      agentAuthorityCapability: grant.capability,
      mainOwnedProvenanceId: grant.mainOwnedProvenanceId,
    },
  );
  expect(result.id).toBe(grant.expectedEntityId);
  return [result.id];
}

async function restoreFromTrash(
  subKind: "codex-entry" | "snippet",
  payload: Record<string, string | null>,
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
  const kind = subKind === "codex-entry" ? "codex-panel" : "snippets-panel";
  const start = commands.length;
  const result = await dispatchDrop(item, { kind }, { x: 0, y: 0 }, projectId);
  expect(result).toMatchObject({ ok: true });
  expect(commands.slice(start)).toContain("trash_bin_restore");
  return result.newId;
}

async function create(route: string): Promise<string[]> {
  const entry = { id: "alice", name: "アリス", type: "character" };
  if (route === "AI") return createByAgent(entry.name);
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
  const schedule = vi.spyOn(backfill, "scheduleMentionBackfillAfterCreate");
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
