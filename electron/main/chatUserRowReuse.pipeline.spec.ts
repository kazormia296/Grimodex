// @vitest-environment happy-dom
/**
 * 再生成と「編集して送る」で user の行が重ならないことを、本物の chat store →
 * Main の IPC → 実 Native の DB で確かめる。行の数は画面ではなく DB から数える。
 */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC, type Envelope } from "../shared/ipcContract.js";
import { registerEventBus } from "./events.js";
import { registerIpcRouter } from "./ipc.js";
import { createProfileEgressGate } from "./profileEgress.js";

interface Callbacks {
  onTextDelta: (text: string) => void;
  onDone: (info: { stopReason: string }) => void;
  onError: (message: string) => void;
}
interface Payload {
  role: string;
  content: unknown;
}

const ipc = vi.hoisted(() => ({ getWindow: vi.fn(), handle: vi.fn() }));
const llm = vi.hoisted(() => ({
  calls: [] as { role: string; content: unknown }[][],
  // 次の通信のふるまい。無ければ、その場で返答を完了する。
  next: [] as ((callbacks: unknown, reply: string) => void)[],
  // agent mode の次の通信の応答。無ければ、その場で返答を完了する。
  agentNext: [] as (() => unknown)[],
}));
const toasts = vi.hoisted(() => [] as string[]);

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: ipc.getWindow, getAllWindows: () => [] },
  dialog: {},
  ipcMain: { handle: ipc.handle, on: vi.fn() },
}));
vi.mock("./windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./windows.js")>()),
  getWindow: ipc.getWindow,
}));
vi.mock("sonner", () => ({
  toast: {
    error: (m: string) => void toasts.push(m),
    warning: () => {},
    info: () => {},
    success: () => {},
  },
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleChatIndex: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: async () => {},
}));
// トークナイザの読込は、この試験の対象ではないので省く（数え方は本物のまま）。
// 読込に失敗すると警告が出て、試験の出力に「failed」が入る（main-pipeline-specs の照合に当たる）。
vi.mock("@/features/chat/contextBuilder", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ensureTokenizer: async () => {},
}));
// 通信だけを差し替える。保存・削除・読込の chatApi は本物。
function transport(messages: Payload[], callbacks: Callbacks) {
  llm.calls.push(
    messages.map((m) => ({ role: m.role, content: m.content })) as never,
  );
  const reply = `返答${llm.calls.length}`;
  const behavior = llm.next.shift();
  if (behavior) behavior(callbacks, reply);
  else {
    callbacks.onTextDelta(reply);
    callbacks.onDone({ stopReason: "end_turn" });
  }
  return () => {};
}
const chatApiPath = vi.hoisted(() => "@/features/chat/chatApi");
vi.mock(chatApiPath, async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateSessionTitle: async () => null,
  updateSessionTitleIfAutomatic: async () => false,
  sendChatMessageStream: async (
    messages: Payload[],
    _params: unknown,
    callbacks: Callbacks,
  ) => transport(messages, callbacks),
  sendAgentMessage: async (messages: Payload[]) => {
    llm.calls.push(
      messages.map((m) => ({ role: m.role, content: m.content })) as never,
    );
    const behavior = llm.agentNext.shift();
    if (behavior) return behavior();
    return {
      blocks: [{ type: "text", content: `返答${llm.calls.length}` }],
      stopReason: "end_turn",
    };
  },
}));
vi.mock("@/features/chat/cliApi", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendCliChatStream: async (
    params: { prompt: string },
    _audit: unknown,
    callbacks: Callbacks,
  ) => transport([{ role: "cli", content: params.prompt }], callbacks),
}));

vi.mock("@/features/chat/codexAppApi", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendCodexAppTurn: async (
    payload: { userMessage: string; bootstrapHistory?: unknown },
    callbacks: Callbacks,
  ) =>
    transport(
      [
        { role: "history", content: payload.bootstrapHistory ?? null },
        { role: "user", content: payload.userMessage },
      ],
      callbacks,
    ),
}));

const W = path.resolve(__dirname, "..", "..");
const SESSION = "reuse-session";
const OTHER = "other-session";
let root: string | undefined;
let backend: { shutdownWorkspaceLifecycle(): Promise<unknown> } | undefined;

afterEach(async () => {
  try {
    await backend?.shutdownWorkspaceLifecycle();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
    backend = undefined;
    root = undefined;
  }
});

const WAIT = { timeout: 30_000 };

/* eslint-disable @typescript-eslint/no-explicit-any */
async function fixture() {
  llm.calls.length = 0;
  llm.next.length = 0;
  llm.agentNext.length = 0;
  toasts.length = 0;
  ipc.handle.mockClear();
  const require = createRequire(path.join(W, "package.json"));
  const { Backend } = require(
    path.join(W, "electron/native/grimodex-node/grimodex-node.node"),
  );
  root = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "grimodex-chat-user-row-"),
  );
  await mkdir(path.join(root, "app-data"));
  const native = new Backend(path.join(root, "app-data"));
  backend = native;
  const { path: workspacePath, projectId } = JSON.parse(
    await native.seedSampleWorkspace(
      "ja",
      '{"preset":"full","toggles":{"chat":true,"bodyWrite":true,"analysis":true,"structureWrite":true,"knowledgeWrite":true}}',
    ),
  );
  const gate = await createProfileEgressGate(native);
  registerEventBus(native, undefined, gate);
  const opened = await native.openWorkspace(workspacePath);
  gate.observeWorkspaceOpenResult?.(opened, workspacePath);
  const sender = { id: 7, isDestroyed: () => false, once: vi.fn() };
  ipc.getWindow.mockReturnValue({
    id: 1,
    isDestroyed: () => false,
    webContents: sender,
  });
  registerIpcRouter(native, {}, undefined, undefined, undefined, gate);
  const handler = ipc.handle.mock.calls.find(
    ([name]: any[]) => name === IPC.invoke,
  )![1] as (e: { sender: unknown }, c: string, a: unknown) => Promise<Envelope>;

  // 削除の応答を試験から決める。null のときは実 Native へそのまま渡す。
  const hold = {
    next: null as Promise<"run" | "fail"> | null,
  };
  const invoke = async (command: string, args: unknown) => {
    if (command === "chat_messages_delete" && hold.next) {
      const waiting = hold.next;
      hold.next = null;
      if ((await waiting) === "fail") {
        return {
          ok: false,
          error: {
            code: "UNKNOWN",
            message: "delete refused",
            retryable: false,
            outcome: "failed",
          },
        };
      }
    }
    return handler({ sender }, command, args);
  };
  (globalThis as any).window.grimodex = {
    invoke,
    emit: () => {},
    on: () => () => {},
    listen: () => () => {},
  };
  const holdDelete = () => {
    let settle!: (value: "run" | "fail") => void;
    hold.next = new Promise((resolve) => {
      settle = resolve;
    });
    return settle;
  };
  const sql = async (query: string, params: unknown[] = []) => {
    const r = (await handler({ sender }, "db_execute", {
      sql: query,
      params,
      method: "all",
    })) as any;
    if (!r.ok) throw new Error(JSON.stringify(r.error));
    return r.value.rows as any[];
  };

  // electron の tsc は renderer の alias を持たないので、指定は変数で渡す。
  const load = async (specifier: string): Promise<any> =>
    import(/* @vite-ignore */ specifier);
  const identity = "@/runtime/workspaceIdentity";
  const chatStore = "@/features/chat/chatStore";
  const aiStore = "@/features/chat/store";
  const projectStore = "@/features/project/projectStore";
  const treeStore = "@/features/tree/treeStore";
  const projectApiPath = "@/features/project/api";
  const preparation = "@/application/chat/chatContextPreparation";
  const composition =
    "@/application/composition/chatContextPreparationComposition";
  const rowsPath = "@/features/chat/chatMessageRows";
  const { setCurrentWorkspaceIdentity } = await load(identity);
  const { useChatStore } = await load(chatStore);
  const { useAiSettingsStore, DEFAULT_AI_SETTINGS } = await load(aiStore);
  const { useProjectStore } = await load(projectStore);
  const { useTreeStore } = await load(treeStore);
  const projectApi = await load(projectApiPath);
  const { registerChatContextPreparation } = await load(preparation);
  const { chatContextPreparationComposition } = await load(composition);
  const { visibleChatRows } = await load(rowsPath);
  registerChatContextPreparation(chatContextPreparationComposition);

  setCurrentWorkspaceIdentity({ path: workspacePath, openRevision: 1 });
  const project = await projectApi.getProject(projectId);
  useProjectStore.setState({
    currentProjectId: projectId,
    projects: [project],
  });
  useTreeStore.setState({ projectId });
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, provider: "openai", model: "gpt-4o" },
    chatModelOverride: null,
  });
  const [scene] = await sql(
    "SELECT id FROM tree_nodes WHERE project_id = ? AND node_type = 'scene' LIMIT 1",
    [projectId],
  );
  const sceneId = scene.id as string;
  for (const id of [SESSION, OTHER]) {
    await sql(
      "INSERT INTO chat_sessions (id, project_id, node_id, title) VALUES (?, ?, ?, ?)",
      [id, projectId, sceneId, id],
    );
  }
  useChatStore.setState({
    activeProjectId: projectId,
    activeSceneId: sceneId,
    chatScope: "scene",
    scopeAnchorId: null,
    sessions: [],
    messages: [],
    activeSessionId: null,
    agentMode: false,
    ragEnabled: false,
    refreshContextLayers: async () => null,
  });
  await useChatStore.getState().loadSessions?.(sceneId);
  await useChatStore.getState().selectSession(SESSION);

  const chat = () => useChatStore.getState();
  const settle = () =>
    vi.waitFor(() => expect(chat().isStreaming).toBe(false), WAIT);
  const rows = (sessionId = SESSION) =>
    sql(
      "SELECT id, role, content, created_at, metadata FROM chat_messages WHERE session_id = ? ORDER BY created_at, id",
      [sessionId],
    );
  const userRows = async () =>
    (await rows()).filter((row) => row.role === "user");
  const dbText = async () =>
    (await rows()).map((r) => `${r.role}:${r.content}`);
  const viewText = () =>
    visibleChatRows(chat().messages, false).map(
      (m: any) => `${m.role}:${m.content}`,
    ) as string[];
  const reopen = async () => {
    await chat().selectSession(OTHER);
    await chat().selectSession(SESSION);
  };
  const waitDb = (expected: string[]) =>
    vi.waitFor(async () => expect(await dbText()).toEqual(expected), WAIT);
  const lastReply = () =>
    [...chat().messages].reverse().find((m: any) => m.role === "assistant") as {
      id: string;
    };
  const replyTo = (text: string) => {
    const messages = chat().messages as any[];
    const index = messages.findIndex((m) => m.content === text);
    return messages[index + 1] as { id: string };
  };
  const send = async (text: string, options?: unknown) => {
    await chat().sendMessage(text, undefined, options);
    await settle();
  };
  const regenerate = async (id = lastReply().id, options?: unknown) => {
    await chat().regenerate(id, options);
    await settle();
  };
  return {
    chat,
    useChatStore,
    useAiSettingsStore,
    sql,
    sceneId,
    settle,
    rows,
    userRows,
    dbText,
    viewText,
    reopen,
    waitDb,
    lastReply,
    replyTo,
    send,
    regenerate,
    holdDelete,
  };
}

/** 通信に渡した本文のうち、text が入っている箇所の数。 */
const occurrences = (payload: Payload[] | undefined, text: string) =>
  JSON.stringify(payload).split(text).length - 1;

describe("再生成は元の user 行を使い続ける", () => {
  it.each([0, 1, 2])("再生成 %i 回で user 行は 1 つのまま", async (count) => {
    const f = await fixture();
    await f.send("依頼文A", { mentionedSceneIds: [f.sceneId] });
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.reopen();

    for (let i = 0; i < count; i += 1) {
      await f.regenerate();
      await f.waitDb(["user:依頼文A", `assistant:返答${i + 2}`]);
      expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
    }

    expect(await f.userRows()).toEqual([original]);
    const expected = ["user:依頼文A", `assistant:返答${count + 1}`];
    expect(f.viewText()).toEqual(expected);
    await f.reopen();
    expect(f.viewText()).toEqual(expected);
  });

  it("送った直後（開き直す前）の再生成でも同じ", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.regenerate();
    await f.waitDb(["user:依頼文A", "assistant:返答2"]);
    expect(await f.userRows()).toEqual([original]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
  });

  it("途中の返答の再生成は、その位置の返答を置き換える", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.send("依頼文B");
    await f.waitDb([
      "user:依頼文A",
      "assistant:返答1",
      "user:依頼文B",
      "assistant:返答2",
    ]);
    const before = await f.userRows();
    await f.regenerate(f.replyTo("依頼文A").id);
    const expected = [
      "user:依頼文A",
      "assistant:返答3",
      "user:依頼文B",
      "assistant:返答2",
    ];
    await f.waitDb(expected);
    expect(await f.userRows()).toEqual(before);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
    expect(f.viewText()).toEqual(expected);
  });

  it("agent mode の再生成でも user 行は 1 つ", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.regenerate(f.lastReply().id, { withAgentMode: true });
    await f.waitDb(["user:依頼文A", "assistant:返答2"]);
    expect(await f.userRows()).toEqual([original]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答2"]);
  });

  it("CLI の再生成でも user 行は 1 つ", async () => {
    const f = await fixture();
    f.useAiSettingsStore.setState({
      settings: {
        ...f.useAiSettingsStore.getState().settings,
        provider: "cli",
        model: "",
        cli: { kind: "claude", binaryPath: "", model: "" },
      },
    });
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.regenerate();
    await f.waitDb(["user:依頼文A", "assistant:返答2"]);
    expect(await f.userRows()).toEqual([original]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
  });

  it("Codex App の再生成でも user 行は 1 つ", async () => {
    const f = await fixture();
    f.useAiSettingsStore.setState({
      settings: {
        ...f.useAiSettingsStore.getState().settings,
        provider: "cli",
        model: "",
        cli: {
          kind: "codex",
          binaryPath: "",
          model: "",
          codexTransport: "app-server",
        },
      },
    });
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.regenerate();
    await f.waitDb(["user:依頼文A", "assistant:返答2"]);
    expect(llm.calls.at(-1)?.[0]?.role).toBe("history");
    expect(await f.userRows()).toEqual([original]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
  });

  it("途中で止めても user 行は 1 つ", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    llm.next.push((callbacks) =>
      (callbacks as Callbacks).onTextDelta("途中まで"),
    );
    const running = f.chat().regenerate(f.lastReply().id);
    await vi.waitFor(() => expect(llm.calls).toHaveLength(2), WAIT);
    f.chat().stopGeneration("author_stop", "author_button");
    await running;
    // 途中で止めた再生成は元の返答を置き換えず、両方の返答を残す。
    const expected = ["user:依頼文A", "assistant:返答1", "assistant:途中まで"];
    await f.waitDb(expected);
    expect(await f.userRows()).toEqual([original]);
    expect(JSON.parse((await f.rows()).at(-1).metadata).stopped).toBe(true);
    expect(f.viewText()).toEqual(expected);
  });

  it("送る前に止めても元の user 行は一覧に残る", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    // 画面に行を出した直後（通信の前）に止める。
    const stop = f.useChatStore.subscribe((state: any) => {
      if (!state.isStreaming) return;
      stop();
      queueMicrotask(() =>
        f.chat().stopGeneration("author_stop", "author_button"),
      );
    });
    await f.chat().regenerate(f.lastReply().id);
    await f.settle();
    expect(llm.calls).toHaveLength(1);
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答1"]);
    expect(await f.dbText()).toEqual(["user:依頼文A", "assistant:返答1"]);
  });

  it("通信の失敗では DB を変えない", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const before = await f.rows();
    llm.next.push((callbacks) => (callbacks as Callbacks).onError("boom"));
    await f.regenerate();
    expect(await f.rows()).toEqual(before);
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答1"]);
  });

  it("返答の途中の失敗でも user 行は 1 つ", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const before = await f.rows();
    llm.next.push((callbacks) => {
      (callbacks as Callbacks).onTextDelta("途中まで");
      (callbacks as Callbacks).onError("boom");
    });
    await f.regenerate();
    // 届いた返答は、失敗の印を付けて保存する。元の行は変えず、依頼文は 1 つ。
    await f.waitDb(["user:依頼文A", "assistant:返答1", "assistant:途中まで"]);
    const rows = await f.rows();
    expect(rows.slice(0, 2)).toEqual(before);
    expect(JSON.parse(rows[2].metadata).runtime_error).toBe("boom");
    expect(f.viewText().filter((row) => row.startsWith("user:"))).toEqual([
      "user:依頼文A",
    ]);
  });

  it.each([
    ["openai", "再生成"],
    ["openai", "送信"],
    ["cli", "再生成"],
    ["cli", "送信"],
  ])(
    "返答の途中の失敗の行に印が付き、次の本文に入らない（%s の%s）",
    async (provider, next) => {
      const f = await fixture();
      if (provider === "cli") {
        f.useAiSettingsStore.setState({
          settings: {
            ...f.useAiSettingsStore.getState().settings,
            provider: "cli",
            model: "",
            cli: { kind: "claude", binaryPath: "", model: "" },
          },
        });
      }
      await f.send("依頼文A");
      await f.waitDb(["user:依頼文A", "assistant:返答1"]);
      llm.next.push((callbacks) => {
        (callbacks as Callbacks).onTextDelta("途中まで");
        (callbacks as Callbacks).onError("boom");
      });
      await f.regenerate(f.replyTo("依頼文A").id);
      const partial = (f.chat().messages as any[]).find(
        (m) => m.content === "途中まで",
      );
      if (next === "再生成") await f.regenerate(f.replyTo("依頼文A").id);
      else await f.send("依頼文B");

      expect(llm.calls).toHaveLength(3);
      const payload = llm.calls.at(-1);
      expect(occurrences(payload, "途中まで")).toBe(0);
      expect(occurrences(payload, "依頼文A")).toBe(1);
      if (provider === "openai") {
        expect(
          payload?.map((m) => m.role).filter((role) => role !== "system"),
        ).toEqual(next === "再生成" ? ["user"] : ["user", "assistant", "user"]);
      }
      expect(JSON.parse(partial.metadata ?? "null")).toEqual({
        runtime_error: "boom",
      });
    },
  );

  it.each(["再生成", "送信"])(
    "agent mode の返答の途中の失敗の行に印が付き、次の本文に入らない（次の%s）",
    async (next) => {
      const f = await fixture();
      await f.send("依頼文A");
      await f.waitDb(["user:依頼文A", "assistant:返答1"]);
      // 本文を返して道具を呼び、次の通信で失敗する。
      llm.agentNext.push(
        () => ({
          blocks: [
            { type: "text", content: "途中まで" },
            { type: "tool_use", id: "tool-1", name: "no_such_tool", input: {} },
          ],
          stopReason: "tool_use",
        }),
        () => {
          throw new Error("boom");
        },
      );
      await f.regenerate(f.replyTo("依頼文A").id, { withAgentMode: true });
      expect(llm.calls).toHaveLength(3);
      const partial = (f.chat().messages as any[]).find(
        (m) => m.content === "途中まで",
      );
      expect(partial).toBeDefined();
      if (next === "再生成") await f.regenerate(f.replyTo("依頼文A").id);
      else await f.send("依頼文B");

      expect(llm.calls).toHaveLength(4);
      const payload = llm.calls.at(-1);
      expect(occurrences(payload, "途中まで")).toBe(0);
      expect(occurrences(payload, "依頼文A")).toBe(1);
      expect(
        payload?.map((m) => m.role).filter((role) => role !== "system"),
      ).toEqual(next === "再生成" ? ["user"] : ["user", "assistant", "user"]);
      expect(JSON.parse(partial.metadata ?? "null")).toMatchObject({
        runtime_error: "boom",
        tool_calls: [{ name: "no_such_tool" }],
      });
    },
  );

  it("自動の送り直しでも user 行は 1 つ", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    llm.next.push((callbacks) =>
      (callbacks as Callbacks).onError("429 Too Many Requests"),
    );
    await f.regenerate();
    expect(f.viewText()).toContain("user:依頼文A");
    await vi.waitFor(() => expect(llm.calls).toHaveLength(3), WAIT);
    await f.settle();
    await f.waitDb(["user:依頼文A", "assistant:返答3"]);
    expect(await f.userRows()).toEqual([original]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(1);
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答3"]);
  });

  it("元の行が DB に無いときだけ、行を作る", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const [original] = await f.userRows();
    await f.sql("DELETE FROM chat_messages WHERE id = ?", [original.id]);
    await f.regenerate();
    await f.waitDb(["user:依頼文A", "assistant:返答2"]);
    expect(await f.userRows()).toEqual([original]);
  });

  it("前から重なっている行には触れない", async () => {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    await f.sql(
      "INSERT INTO chat_messages (id, session_id, role, content, created_at) VALUES (?, ?, 'user', ?, ?)",
      ["older-copy", SESSION, "依頼文A", "2026-01-01T00:00:00.000Z"],
    );
    await f.reopen();
    const before = await f.userRows();
    await f.regenerate();
    await f.waitDb(["user:依頼文A", "user:依頼文A", "assistant:返答2"]);
    expect(await f.userRows()).toEqual(before);
  });
});

describe("編集して送るは、削除の成功を待つ", () => {
  async function sent() {
    const f = await fixture();
    await f.send("依頼文A");
    await f.waitDb(["user:依頼文A", "assistant:返答1"]);
    const user = f.chat().messages.find((m: any) => m.role === "user") as {
      id: string;
    };
    return { f, user };
  }
  const started = () => {
    let accepted = 0;
    return {
      options: { _onAccepted: () => void (accepted += 1) },
      get accepted() {
        return accepted;
      },
    };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("削除が終わるまで送らず、成功したら 1 回だけ送る", async () => {
    const { f, user } = await sent();
    const release = f.holdDelete();
    expect(f.chat().editUserMessage(user.id).content).toBe("依頼文A");
    expect(f.viewText()).toEqual([]);
    const first = started();
    const second = started();
    const sending = f.chat().sendMessage("依頼文B", undefined, first.options);
    const again = f.chat().sendMessage("依頼文B", undefined, second.options);
    await tick();
    expect(llm.calls).toHaveLength(1);
    expect(first.accepted).toBe(0);
    release("run");
    await Promise.all([sending, again]);
    await f.settle();
    await f.waitDb(["user:依頼文B", "assistant:返答2"]);
    expect(first.accepted + second.accepted).toBe(1);
    expect(llm.calls).toHaveLength(2);
    expect(f.viewText()).toEqual(["user:依頼文B", "assistant:返答2"]);
  });

  it("削除が失敗したら送らず、行を出し直す", async () => {
    const { f, user } = await sent();
    const before = await f.rows();
    const release = f.holdDelete();
    f.chat().editUserMessage(user.id);
    const attempt = started();
    const sending = f.chat().sendMessage("依頼文B", undefined, attempt.options);
    await tick();
    release("fail");
    await sending;
    await f.settle();
    await tick();
    expect(attempt.accepted).toBe(0);
    expect(llm.calls).toHaveLength(1);
    expect(await f.rows()).toEqual(before);
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答1"]);
    expect(toasts).toHaveLength(1);
  });

  it("待つ間に別の会話へ移ったら、どちらの会話にも送らない", async () => {
    const { f, user } = await sent();
    const release = f.holdDelete();
    f.chat().editUserMessage(user.id);
    const attempt = started();
    const sending = f.chat().sendMessage("依頼文B", undefined, attempt.options);
    await f.chat().selectSession(OTHER);
    release("run");
    await sending;
    await f.settle();
    await f.waitDb([]);
    expect(await f.rows(OTHER)).toEqual([]);
    expect(attempt.accepted).toBe(0);
    expect(llm.calls).toHaveLength(1);
  });

  it("別の会話を開いてから同じ会話で削除の成功を迎えても、前の行は一覧にも AI にも入らない", async () => {
    const { f, user } = await sent();
    const release = f.holdDelete();
    f.chat().editUserMessage(user.id);
    await f.reopen();
    expect(f.viewText()).toEqual(["user:依頼文A", "assistant:返答1"]);
    release("run");
    await f.waitDb([]);
    await vi.waitFor(() => expect(f.viewText()).toEqual([]), WAIT);
    await f.send("依頼文B");
    await f.waitDb(["user:依頼文B", "assistant:返答2"]);
    expect(occurrences(llm.calls.at(-1), "依頼文A")).toBe(0);
  });

  it("別の会話の送信は、削除の結果を待たない", async () => {
    const { f, user } = await sent();
    const release = f.holdDelete();
    f.chat().editUserMessage(user.id);
    await f.chat().selectSession(OTHER);
    await f.send("依頼文C");
    expect(llm.calls).toHaveLength(2);
    release("run");
    await f.waitDb([]);
  });
});
