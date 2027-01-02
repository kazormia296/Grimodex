// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import {
  en,
  ja,
  refusals,
  otherFailures,
} from "@/../electron/test-fixtures/fieldAuthorityRefusal";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "@/../electron/shared/agentRunFixedTextLocales";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { enqueueIpc } from "@/lib/ipcQueue";
import { agentApplyTreePlan } from "@/features/agent-writes/tree";
import { awaitPendingAuthoritativeMutations } from "@/features/concurrency/mutationAuthority";
import { beginTimelapseGenesisBarrier } from "@/features/timelapse/genesisBarrier";
import type { AiTreePlan } from "@/features/tree/aiScaffold/types";
import { executeTool } from "./toolExecutors";
import { PROTECTED_TOOLS } from "./toolWriteAuthorization";
import { canonicalAgentToolInputDigest } from "@/../electron/main/agentToolInputDigest";
import {
  emptyIdCases,
  GRANT,
  nullInputCases,
} from "@/../electron/shared/agentWriteNullInput.testSupport";

const m = vi.hoisted(() => ({
  invoke: vi.fn(),
  push: vi.fn(),
  load: vi.fn(),
  index: vi.fn(),
  read: vi.fn(),
  notify: vi.fn(),
  commit: vi.fn(),
  fence: vi.fn(),
  capture: vi.fn(),
  hold: vi.fn(),
  events: vi.fn(),
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: m.invoke,
}));
vi.mock("../contextBuilder", () => ({
  countTokens: (s: string) => s.length,
  ensureTokenizer: async () => {},
}));
vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));
vi.mock("@/lib/i18n", () => ({
  default: { language: "ja", t: (key: string) => key },
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "project",
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => "project",
  getLoadedProjectId: () => "project",
  getProjectRevision: () => 0,
  subscribeCurrentProjectChange: () => () => false,
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      nodes: [],
      projectId: "project",
      reloadTreeOrThrow: m.load,
    }),
  },
}));
vi.mock("@/features/timelapse/recorder", () => ({
  getRecorderSessionId: () => "session",
  flushStrict: async () => {},
  acquireTimelapseReplacementFence: m.fence,
}));
vi.mock("@/store/globalHistoryStore", () => ({
  acquireHistoryReplayHold: m.hold,
  useGlobalHistoryStore: {
    getState: () => ({ isReplaying: false, push: m.push }),
    subscribe: () => () => undefined,
  },
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: m.capture, restore: vi.fn() }),
}));
vi.mock("@/features/codex/api", () => ({ getCodexEntry: m.read }));
vi.mock("@/features/snippets/api", () => ({ getSnippet: m.read }));
vi.mock("@/features/foreshadow/api", () => ({ getForeshadow: m.read }));
vi.mock(
  "@/../electron/shared/readDomain/core/foreshadowTools",
  async (original) => ({
    ...(await original<
      typeof import("@/../electron/shared/readDomain/core/foreshadowTools")
    >()),
    readAiVisibleForeshadowIds: async () => new Set(["h"]),
  }),
);
vi.mock("@/features/chronicle/version", () => ({ getEventVersion: m.read }));
vi.mock("@/features/codex/version", () => ({
  getCodexEntryVersion: async () => 2,
}));
vi.mock("./codexEntryReadContext", () => ({
  LEGACY_CODEX_ENTRY_CONTEXT: {},
  canResolveCodexEntry: async () => true,
}));
vi.mock("./chronicleToolCache", () => ({
  getSharedEvents: m.events,
  invalidateChronicleToolCache: vi.fn(),
}));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: {
    getState: () => ({ entries: [{ id: "c" }], loadEntries: m.load }),
  },
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: { getState: () => ({ loadEntries: m.load }) },
}));
vi.mock("@/features/foreshadow/foreshadowStore", () => ({
  foreshadowReplayVersions: () => undefined,
  useForeshadowStore: { getState: () => ({ load: m.load }) },
}));
vi.mock("@/features/chronicle/chronicleStore", () => ({
  useChronicleStore: { getState: () => ({ bumpRevision: m.notify }) },
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: m.notify,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: m.index,
  scheduleEventIndex: m.index,
}));
// 項目の作成・更新から 2.5 秒後に DB を読む予約。動かすと、遅い時に後の試験の呼び出しへ混ざる。
vi.mock("@/features/codex/mentionBackfill", () => ({
  scheduleMentionBackfill: m.index,
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: m.index,
}));
vi.mock("@/features/agent-writes/undoJournal", () => ({
  applyUndoJournal: vi.fn(),
}));
vi.mock("@/hooks/useAutoSave", () => ({
  hasPendingOrFailedAutoSaveForEntity: () => false,
}));

// 実行環境が混んでいる時のための上限（既定は 1 秒）。
const WAIT = { timeout: 10_000 };
const plan: AiTreePlan = {
  kind: "scaffold",
  ops: [
    {
      op: "create",
      tempId: "tmp:g",
      parentRef: null,
      nodeType: "folder",
      title: "G",
    },
  ],
};
const link = { sceneId: "s", eventId: "e" };
const relation = { causeEventId: "e", effectEventId: "f" };
const fixtures: Record<string, [string, Record<string, unknown>]> = {
  create_codex_entry: ["agent_codex_create", { type: "character", name: "A" }],
  update_codex_entry: ["agent_codex_update", { id: "c", name: "A" }],
  create_snippet: ["agent_snippet_create", { title: "A" }],
  apply_ai_tree_plan: ["ai_tree_plan_apply", { ...plan }],
  create_event: [
    "agent_event_create",
    { title: "A", startTime: 1, precision: "exact" },
  ],
  update_event: ["agent_event_update", { eventId: "e", title: "A" }],
  delete_event: ["agent_event_delete", { eventId: "e" }],
  stamp_scene_event: ["agent_scene_event_link", link],
  unstamp_scene_event: ["agent_scene_event_unlink", link],
  set_event_participants: [
    "agent_event_set_participants",
    { eventId: "e", codexEntryIds: ["c"] },
  ],
  add_event_relation: ["agent_event_relation_add", relation],
  remove_event_relation: ["agent_event_relation_remove", relation],
  create_foreshadow: ["agent_foreshadow_create", { title: "A" }],
  update_foreshadow: [
    "agent_foreshadow_update",
    { id: "h", baseVersion: 2, title: "A" },
  ],
};
const grant = {
  capability: "cap",
  executionId: "execution",
  mainOwnedProvenanceId: "source",
  chatMessageId: "message",
};
function expectedWrite(name: string) {
  const tree = name === "apply_ai_tree_plan";
  const requestId = expect.stringMatching(/^agent-tool:[0-9a-f]{64}$/);
  const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);
  const message = { chatMessageId: "message", toolCallId: "call" };
  const audit = { executionId: "execution", mainOwnedProvenanceId: "source" };
  const common = {
    projectId: "project",
    sessionId: "session",
    requestId,
    eventUid: requestId,
    ...(!tree && { writerSessionId: "session", origin: "ai-apply" }),
    authorityRoute: "interactive-agent-command",
    caller: "chat-tool-executor",
    controls: [
      "knowledge-write-policy",
      "stable-request-id",
      "agent-provenance",
      "field-authority",
      "typed-writer",
      "occ",
      "undo-journal",
      "change-event",
      "change-feed",
    ],
    provenance: {
      requestId,
      traceId: tree ? uuid : "message",
      ...(!tree && message),
      ...audit,
    },
    agentAuthorityCapability: "cap",
    ...message,
    ...audit,
    writesAuthorityProtectedField: false,
    originalTransactionId: null,
    undoJournalId: null,
  };
  const created = { id: "id", title: "A" };
  const entryId = expect.stringMatching(
    /^codex-entry:agent-tool:[0-9a-f]{64}$/,
  );
  const codex = { name: "A", type: "character" };
  const body = {
    model: null,
    traceId: null,
    authorshipSpans: [],
    sourceChatMessageId: "message",
    content: null,
  };
  const hint = { title: "A", intent: null, notes: null, loadBearing: null };
  const event = { eventId: "e", baseVersion: 2 };
  const edge = { causeId: "e", effectId: "f" };
  const expected: Record<string, [object, string, number, object]> = {
    create_codex_entry: [
      { id: entryId, ...codex },
      "Created codex entry 'A' (character)",
      126,
      {
        ...body,
        canonicalPayload: { ...codex, parentId: null },
        entryId,
        surface: null,
        typeSlug: "character",
        name: "A",
        summary: null,
        aliases: null,
        excludedAliases: null,
        readings: null,
        tagsCache: null,
        parentId: null,
      },
    ],
    update_codex_entry: [
      { id: "c", ...codex },
      "Updated codex entry 'A'",
      40,
      {
        canonicalPayload: { fields: ["aliases", "content", "name", "summary"] },
        surface: null,
        entryId: "c",
        baseVersion: 2,
        name: "A",
        model: null,
        traceId: null,
        authorshipSpans: null,
        authorshipSpanLanes: null,
      },
    ],
    create_snippet: [
      created,
      "Created snippet 'A'",
      23,
      {
        ...body,
        snippetId: expect.stringMatching(/^snippet:agent-tool:[0-9a-f]{64}$/),
        title: "A",
        sceneId: null,
      },
    ],
    apply_ai_tree_plan: [
      { createdIds: [uuid], movedIds: [], renamedIds: [], undoId: "undo" },
      "Applied tree plan: 1 created, 0 moved, 0 renamed",
      101,
      {
        ...plan,
        surface: "in-app-agent",
        updatedAt: expect.any(String),
        model: null,
        traceId: uuid,
        creates: [
          {
            tempId: "tmp:g",
            id: uuid,
            parentId: null,
            nodeType: "folder",
            title: "G",
            sortOrder: "a0",
            synopsis: null,
          },
        ],
        updates: [],
        redo: false,
      },
    ],
    create_foreshadow: [
      created,
      "Created foreshadow 'A'",
      23,
      { ...hint, foreshadowId: uuid, secret: false },
    ],
    update_foreshadow: [
      created,
      "Updated foreshadow 'A'",
      23,
      {
        ...hint,
        foreshadowId: "h",
        baseVersion: 2,
        payoffConfirmed: null,
        abandoned: null,
        secret: null,
      },
    ],
    create_event: [
      created,
      "Created event 'A'",
      23,
      {
        eventId: uuid,
        title: "A",
        note: null,
        detail: null,
        primaryCodexId: null,
        laneGroup: null,
        locationCodexId: null,
        startTime: 1,
        endTime: null,
        startMinute: null,
        endMinute: null,
        precision: "exact",
        kind: "generic",
        secret: false,
        revealSceneId: null,
        participantCodexIds: [],
        sceneIds: [],
      },
    ],
    update_event: [
      { id: "e" },
      "Updated event e",
      10,
      { ...event, title: "A" },
    ],
    delete_event: [{ id: "e" }, "Deleted event e", 10, event],
    stamp_scene_event: [link, "Stamped event e on scene s", 29, link],
    unstamp_scene_event: [link, "Unstamped event e from scene s", 29, link],
    set_event_participants: [
      { eventId: "e", count: 1 },
      "Set 1 participant(s)",
      25,
      { ...event, codexEntryIds: ["c"] },
    ],
    add_event_relation: [edge, "Linked e → f", 30, relation],
    remove_event_relation: [edge, "Unlinked e → f", 30, relation],
  };
  const [content, summary, tokensUsed, fields] = expected[name];
  return {
    result: { name, toolCallId: "call", content, summary, tokensUsed },
    payload: { ...common, ...fields },
  };
}
const chat = "chat turn authority changed";
const resume = "再開した回の権限が変わりました";
const events = [
  { id: "e", version: 2 },
  { id: "f", version: 2 },
];
const sent = vi.fn();
let stopped: boolean;
const shouldAbort = vi.fn(() => stopped);
function context(message = chat, includeSourceBasis = false) {
  return {
    currentSceneId: null,
    includeSourceBasis,
    shouldAbort,
    assertCurrent() {
      if (stopped)
        throw Object.assign(new Error(message), { code: "CHAT_TURN_STOPPED" });
    },
  };
}
function run(name: string, turn = context(), params = fixtures[name][1]) {
  return executeTool(name, "call", params, grant, turn);
}

it.each([
  ["update_codex_entry", "name"],
  ["update_foreshadow", "title"],
  ["update_event", "title"],
] as const)("%s は空の %s を書く前に断る", async (name, field) => {
  const result = await executeTool(
    name,
    "call",
    { ...fixtures[name][1], [field]: " " },
    grant,
  );
  expect(result.error).toBe(`${field} must not be empty`);
  expect(m.invoke).not.toHaveBeenCalled();
});

type Guard = { allow(): boolean; cancelledValue: unknown };
function dispatch(
  name: string,
  wait: () => Promise<void> = async () => {
    stopped = true;
  },
) {
  m.invoke.mockImplementation(async (command, args, guard?: Guard) => {
    if (command !== fixtures[name][0]) throw new Error(command);
    await wait();
    if (guard && !guard.allow()) return guard.cancelledValue;
    sent(command, args);
    return {
      entityId: args.payload.entryId ?? "id",
      version: 2,
      versions: [],
      changeEventUid: "change",
      undoJournalId: "undo",
      maintenanceTransactionId: "tx",
    };
  });
}
function checkStopped(result: unknown, message = chat) {
  expect(sent).not.toHaveBeenCalled();
  expect(shouldAbort).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    content: null,
    tokensUsed: 0,
    error: message,
    summary: message,
  });
  for (const spy of [m.read, m.load, m.index, m.notify, m.push, m.commit])
    expect(spy).not.toHaveBeenCalled();
}
beforeEach(() => {
  stopped = false;
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  vi.resetAllMocks();
  m.events.mockResolvedValue(events);
  m.read.mockImplementation(async (first, second) => ({
    id: second ?? first,
    projectId: "project",
    title: "A",
    name: "A",
    type: "character",
  }));
  m.hold.mockResolvedValue(vi.fn());
  m.fence.mockReturnValue({ commit: m.commit, release: vi.fn() });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([...nullInputCases, ...emptyIdCases])(
  "$tool の $field の null・空文字の扱い（$input）",
  async ({ tool, input, legacy }) => {
    dispatch(tool, async () => {});
    const result = await executeTool(tool, "call", input, grant, context());
    const refused = legacy !== null && legacy !== GRANT;
    expect(result.error ?? null).toBe(refused ? legacy : null);
    expect(sent).toHaveBeenCalledTimes(refused ? 0 : 1);
    if (refused) return;
    // Main の許可の照合と同じ比べ方。
    const { payload } = sent.mock.calls[0]![1];
    expect(
      canonicalAgentToolInputDigest(
        tool,
        payload,
        false,
        "model",
        "effective",
      ) === canonicalAgentToolInputDigest(tool, input, true),
    ).toBe(legacy === null);
  },
);

for (const [name, refusal] of Object.entries(refusals)) {
  it.each([
    ["ja", refusal, ja],
    ["en", refusal, en],
    ...otherFailures.map((message) => ["ja", message, message]),
  ])(
    `${name}: 行だけを訳し AI の文を保つ %s %s`,
    async (language, error, summary) => {
      i18next.language = language;
      m.invoke.mockRejectedValueOnce(new Error(error));
      expect(await run(name)).toMatchObject({ summary, error });
      expect(m.invoke.mock.calls[0]?.[0]).toBe(fixtures[name][0]);
    },
  );
}

it.each(["ja", "en"] as const)(
  "delete_event: 行も AI も削除の固定文 %s",
  async (language) => {
    i18next.language = language;
    m.invoke.mockRejectedValueOnce(new Error(refusals.update_event));
    const text = AGENT_RUN_FIXED_TEXT_LOCALES[language].executionFailed;
    expect(await run("delete_event")).toMatchObject({
      summary: text,
      error: text,
    });
  },
);

it("書込み台帳と入力が過不足なく一致する", () => {
  expect(Object.keys(fixtures).sort()).toEqual(
    [...PROTECTED_TOOLS.keys()].sort(),
  );
});
for (const name of PROTECTED_TOOLS.keys()) {
  it(`${name}: 通常送信`, async () => {
    dispatch(name, async () => {});
    const result = await run(name);
    const expected = expectedWrite(name);
    expect(result).toEqual(expected.result);
    expect(sent).toHaveBeenCalledExactlyOnceWith(fixtures[name][0], {
      payload: expected.payload,
    });
    expect(m.invoke.mock.calls[0]).toHaveLength(3);
    expect(m.push).toHaveBeenCalledOnce();
    expect(shouldAbort).toHaveBeenCalledOnce();
  });
  it(`${name}: 停止判定だけでは guard を渡さない`, async () => {
    dispatch(name, async () => {});
    const result = await executeTool(name, "call", fixtures[name][1], grant, {
      currentSceneId: null,
      shouldAbort,
    });
    expect(result).toEqual(expectedWrite(name).result);
    expect(m.invoke.mock.calls[0]).toHaveLength(2);
    expect(shouldAbort).not.toHaveBeenCalled();
  });
  it(`${name}: 実 IPC キューの順番待ちで停止`, async () => {
    const { invoke } =
      await vi.importActual<typeof import("@/lib/tauri")>("@/lib/tauri");
    vi.stubGlobal("grimodex", { shell: "electron", invoke: sent });
    const gate = deferred();
    const busy = Array.from({ length: 4 }, () =>
      enqueueIpc("busy", () => gate.promise, null),
    );
    m.invoke.mockImplementation(invoke);
    const task = run(name);
    try {
      await vi.waitFor(
        () => expect(m.invoke.mock.calls[0]?.[0]).toBe(fixtures[name][0]),
        WAIT,
      );
      expect(shouldAbort).not.toHaveBeenCalled();
      stopped = true;
    } finally {
      gate.release();
      await Promise.all(busy);
    }
    checkStopped(await task);
  });
  it.each([chat, resume])(`${name}: IPC 待機中に停止 %s`, async (message) => {
    dispatch(name);
    checkStopped(await run(name, context(message)), message);
  });
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it.each([
  "create_codex_entry",
  "update_codex_entry",
  "create_snippet",
  "apply_ai_tree_plan",
])("%s: 初期記録の待機中に停止", async (name) => {
  dispatch(name, async () => {});
  const genesis = beginTimelapseGenesisBarrier("project");
  const tree = name === "apply_ai_tree_plan";
  const task = run(name, context(), {
    ...fixtures[name][1],
    ...(!tree && { content: "body" }),
  });
  try {
    await vi.waitFor(
      () => expect(tree ? m.hold : m.fence).toHaveBeenCalledOnce(),
      WAIT,
    );
    expect(m.invoke).not.toHaveBeenCalled();
    stopped = true;
  } finally {
    genesis.complete();
  }
  checkStopped(await task);
});

it.each([
  ["delete_event", m.capture],
  ["apply_ai_tree_plan", m.hold],
  ["update_event", m.events],
  ["delete_event", m.events],
  ["stamp_scene_event", m.events],
  ["unstamp_scene_event", m.events],
  ["set_event_participants", m.events],
  ["add_event_relation", m.events],
  ["remove_event_relation", m.events],
] as const)("%s: 付箋・履歴・全件読みの待機中に停止", async (name, wait) => {
  const gate = deferred();
  wait.mockImplementationOnce(async () => {
    await gate.promise;
    return wait === m.events ? events : vi.fn();
  });
  dispatch(name, async () => {});
  const task = run(name);
  await vi.waitFor(() => expect(wait).toHaveBeenCalledOnce(), WAIT);
  expect(m.invoke).not.toHaveBeenCalled();
  stopped = true;
  gate.release();
  checkStopped(await task);
});

it("apply_ai_tree_plan: 履歴の待機中に作業場が切り替わったら、送らずに失敗を返す", async () => {
  const gate = deferred();
  m.hold.mockImplementationOnce(async () => {
    await gate.promise;
    return vi.fn();
  });
  dispatch("apply_ai_tree_plan", async () => {});
  const task = run("apply_ai_tree_plan");
  await vi.waitFor(() => expect(m.hold).toHaveBeenCalledOnce());
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 2 });
  gate.release();
  const result = await task;
  expect(m.invoke).not.toHaveBeenCalled();
  expect(m.push).not.toHaveBeenCalled();
  // 受け手は error の文の有無で失敗を見分ける。
  expect(result).toMatchObject({
    content: null,
    error: "agent tool mutation authority changed",
    summary: "agent tool mutation authority changed",
  });
});

it("update_event: 停止した書込みを静止処理が正常に待ち終える", async () => {
  const gate = deferred();
  dispatch("update_event", () => gate.promise);
  const task = run("update_event");
  await vi.waitFor(() => expect(m.invoke).toHaveBeenCalledOnce(), WAIT);
  stopped = true;
  const drain = awaitPendingAuthoritativeMutations();
  gate.release();
  await expect(drain).resolves.toBeUndefined();
  checkStopped(await task);
});

it("apply_ai_tree_plan: 停止後に同じ署名を再試行すると新しい ID で送る", async () => {
  const opts = {
    requestId: "same-request",
    traceId: "same-trace",
    turnGuard: context(),
  };
  dispatch("apply_ai_tree_plan");
  await expect(agentApplyTreePlan(plan, opts)).rejects.toThrow(chat);
  expect(sent).not.toHaveBeenCalled();
  const first = m.invoke.mock.calls[0][1].payload.creates[0].id;
  stopped = false;
  dispatch("apply_ai_tree_plan", async () => {});
  const result = await agentApplyTreePlan(plan, opts);
  expect(sent).toHaveBeenCalledOnce();
  expect(result.createdIds[0]).toBe(
    sent.mock.calls[0][1].payload.creates[0].id,
  );
  expect(result.createdIds[0]).not.toBe(first);
  stopped = true;
  await m.push.mock.calls[0][0].redo();
  expect(m.invoke.mock.lastCall).toHaveLength(2);
  expect(shouldAbort).toHaveBeenCalledTimes(2);
});

it.each(["create_codex_entry", "update_codex_entry"])(
  "%s: 出典付きの停止は共通のエラー",
  async (name) => {
    dispatch(name);
    checkStopped(await run(name, context(chat, true)), "common.error");
  },
);

it("update_event: キュー内で作品が切り替わっても停止を成功にしない", async () => {
  dispatch("update_event", async () => {
    stopped = true;
    setCurrentWorkspaceIdentity({ path: "/other", openRevision: 2 });
  });
  checkStopped(await run("update_event"));
});
