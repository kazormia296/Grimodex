// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18next from "i18next";
import type { CreateResumeFixture } from "../../../../electron/test-fixtures/codexCreateResumeDriver";
import { AGENT_RUN_FIXED_TEXT_LOCALES as locales } from "../../../../electron/shared/agentRunFixedTextLocales";
import { createGuardedExecuteTool } from "@/application/chat/chatAgentToolHandlers";
import { createAssistantRowReservation } from "@/application/chat/chatAssistantRowReservation";
import { beginAgentApproval } from "@/lib/agentApprovalApi";
import { rebuildAgentLoopResume } from "./agentLoopResume";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { projectCodexWrite } from "@/features/agent-writes/codex";
import * as api from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import * as searchApi from "@/features/codex/search";
import * as typeApi from "@/features/codex/typeApi";
import * as versions from "@/features/codex/version";
import {
  createDocumentSaveSession,
  isExclusiveDocumentLeaseActive,
  runCoordinatedDocumentSave,
  StaleRetiredDocumentSaveError,
} from "@/features/editor/document/documentSaveCoordinator";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { countTokens } from "../contextBuilder";
import { runAgentLoop, type AgentLoopOptions } from "./agentLoop";
import { executeTool } from "./toolExecutors";
import { useTreeStore } from "@/features/tree/treeStore";
import * as codexReaders from "@/../electron/shared/readDomain/core/codexReaders";
import { LEGACY_CODEX_ENTRY_CONTEXT } from "./codexEntryReadContext";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { buildSceneTimeIndex } from "@/features/codex/context/sceneTimeIndex";

const { native, nativeCreate, journal, index, ime, notify } = vi.hoisted(
  () => ({
    native: vi.fn(),
    nativeCreate: vi.fn(),
    journal: vi.fn(),
    index: vi.fn(),
    ime: vi.fn(),
    notify: vi.fn(),
  }),
);
vi.mock("@/application/chat/agentApprovalAvailability", () => ({
  AGENT_APPROVAL_ENABLED: true,
}));
vi.mock("@/lib/agentApprovalApi", () => ({
  beginAgentApproval: vi.fn(),
  onAgentApprovalChanged: () => () => {},
  getAgentApproval: async () => ({ kind: "unavailable" }),
}));
vi.mock("../contextBuilder", async (original) => ({
  ...(await original<typeof import("../contextBuilder")>()),
  ensureTokenizer: async () => {},
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: (command: string, args: unknown) => {
    if (command === "agent_codex_update") return native(args);
    if (command === "agent_codex_create") return nativeCreate(args);
    if (command === "agent_apply_undo_journal") return journal(args);
    throw new Error(command);
  },
}));
vi.mock("@/features/ai-policy/policyGuard", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/policyGuard")>()),
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: index,
}));
vi.mock("@/features/ime/scheduler", () => ({ scheduleImeExportRefresh: ime }));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: notify,
}));

const tool = "update_codex_entry";
const id = "entry";
const grant = {
  capability: "cap",
  chatMessageId: "msg",
  executionId: "exec",
  mainOwnedProvenanceId: "origin",
};
const params = { id, summary: "S" };
const commit = { entityId: id, version: 2, undoJournalId: "new" };
const before = {
  id,
  projectId: "p",
  name: "DB-before",
  type: "DB-T",
  version: 1,
} as api.CodexEntry;
const row = {
  ...before,
  name: "DB-after",
  summary: "DB-S",
  content: "DB-C",
  notes: "DB-M",
  version: 2,
};
// 読みの可視は場面に依らない（下の spy は常に mentioned を返す）。場面は turn の値として渡す。
const turnScene = "s1";
const update = (
  record?: boolean,
  input: Record<string, unknown> = params,
  authorization = grant,
) =>
  executeTool(tool, "call", input, authorization, {
    currentSceneId: turnScene,
    ...(record === undefined ? {} : { includeSourceBasis: record }),
  });
const version = () => vi.mocked(versions.getCodexEntryVersion);
const list = () => vi.mocked(api.listCodexEntries);
const loadEntries = useCodexStore.getState().loadEntries;
const history = useGlobalHistoryStore.getState;
function success(record: boolean) {
  const content = record ? { id } : { id, name: row.name, type: row.type };
  return {
    toolCallId: "call",
    name: tool,
    content,
    summary: record
      ? `Updated codex entry ${id}`
      : `Updated codex entry '${row.name}'`,
    tokensUsed: countTokens(JSON.stringify(content)),
    ...(record ? { exposure: [] } : {}),
  };
}
function failure() {
  const error = i18next.t("common.error");
  return {
    toolCallId: "call",
    name: tool,
    content: null,
    summary: error,
    error,
    tokensUsed: 0,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { resolve, promise };
}

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("p");
  useTreeStore.setState({ projectId: "p" });
  vi.spyOn(codexReaders, "readCodexVisibilityEntries").mockResolvedValue([
    { id, summary: null, contextMode: "mentioned" },
  ]);
  vi.spyOn(LEGACY_CODEX_ENTRY_CONTEXT.codex, "listPhases").mockResolvedValue(
    [],
  );
  setCurrentWorkspaceIdentity({ path: "/work", openRevision: 1 });
  history().clear();
  useCodexStore.getState().resetForProject();
  useCodexStore.setState({
    entries: [before],
    loadEntries: vi.fn(loadEntries),
  });
  native.mockReset().mockResolvedValue(commit);
  vi.spyOn(api, "getCodexEntry").mockResolvedValue(row);
  vi.spyOn(api, "listCodexEntries").mockResolvedValue([row]);
  vi.spyOn(api, "listCodexMatchTargets").mockResolvedValue([]);
  vi.spyOn(typeApi, "listCodexTypes").mockResolvedValue([]);
  vi.spyOn(versions, "getCodexEntryVersion")
    .mockResolvedValueOnce(1)
    .mockResolvedValue(2);
});
afterEach(() => {
  useCodexStore.setState({ loadEntries });
  vi.restoreAllMocks();
});

for (const rename of [false, true]) {
  it.each([true, false, undefined])(
    `版1→2、改名 ${rename}（記録 %s）`,
    async (record) => {
      expect(
        await update(record, rename ? { ...params, name: "N" } : params),
      ).toStrictEqual(success(record === true));
      expect(native).toHaveBeenCalledExactlyOnceWith({
        payload: expect.objectContaining({
          projectId: "p",
          entryId: id,
          baseVersion: 1,
        }),
      });
      expect(version().mock.calls).toEqual(
        record
          ? [
              ["p", id],
              ["p", id],
            ]
          : [["p", id]],
      );
      expect(notify).toHaveBeenCalledOnce();
      expect(ime).toHaveBeenCalledTimes(rename ? 1 : 0);
    },
  );
}

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("対象の解決時の版で更新する（記録 %s、本文 %s）", async (record, body) => {
  let current = before.version;
  version()
    .mockReset()
    .mockImplementation(async () => current);
  vi.mocked(codexReaders.readCodexVisibilityEntries).mockImplementationOnce(
    async () => {
      current = row.version;
      useCodexStore.setState({ entries: [row] });
      return [{ id, summary: row.summary, contextMode: "mentioned" }];
    },
  );
  native.mockImplementationOnce(async ({ payload }) => {
    if (payload.baseVersion !== current) {
      throw new Error(`Codex entry '${id}' version conflict`);
    }
    return commit;
  });
  const result = await update(record, body ? { id, content: "C" } : params);
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
  expect(native).toHaveBeenCalledExactlyOnceWith({
    payload: expect.objectContaining({
      entryId: id,
      baseVersion: before.version,
    }),
  });
  expect(result.content).toBeNull();
  expect(result.error).toBeTruthy();
  expect(JSON.stringify(result)).not.toContain("DB-");
  expect(list()).not.toHaveBeenCalled();
});

it.each([false, true])("項目の版の読取失敗（記録 %s）", async (record) => {
  version().mockReset().mockRejectedValue(new Error("DB-read"));
  const result = await update(record);
  expect(native).not.toHaveBeenCalled();
  expect(result.error).toBe(
    record ? i18next.t("common.error") : "Entry not found",
  );
  expect(JSON.stringify(result)).not.toContain("DB-");
});

it.each([
  "一覧失敗",
  "一覧から消失",
  "個別拒否",
  "欠落",
  "古い版",
  "次の版",
  "別ID",
  "不正版",
  "別作品",
  "開き直し",
])("表示と独立した確認：%s", async (scenario) => {
  if (scenario === "一覧失敗")
    list().mockRejectedValueOnce(new Error("DB-list"));
  if (scenario === "一覧から消失") list().mockResolvedValueOnce([]);
  if (scenario === "別ID")
    native.mockResolvedValueOnce({ ...commit, entityId: "other" });
  if (scenario === "不正版")
    native.mockResolvedValueOnce({ ...commit, version: 0 });
  version().mockImplementation(async () => {
    if (scenario === "個別拒否") throw new Error("DB-read");
    if (scenario === "別作品") publishCurrentProjectId("q");
    if (scenario === "開き直し")
      setCurrentWorkspaceIdentity({ path: "/work", openRevision: 2 });
    return scenario === "古い版"
      ? 1
      : scenario === "次の版"
        ? 3
        : scenario === "欠落" || scenario === "不正版"
          ? 0
          : 2;
  });
  const result = await update(true);
  expect(native).toHaveBeenCalledOnce();
  expect(list()).toHaveBeenCalledOnce();
  expect(index).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
  if (scenario === "一覧失敗")
    expect(useCodexStore.getState().entries).toEqual([before]);
  expect(result).toStrictEqual(
    scenario.startsWith("一覧") ? success(true) : failure(),
  );
  expect(version()).toHaveBeenCalledTimes(
    ["別ID", "不正版"].includes(scenario) ? 1 : 2,
  );
});

it.each(["一覧失敗", "追い越し", "個別失敗"])(
  "一覧に古い行が残っても更新前の OCC ではなく確定後の個別版を使う：%s",
  async (mode) => {
    const first = deferred<api.CodexEntry[]>();
    if (mode === "一覧失敗") list().mockRejectedValueOnce(new Error("list"));
    else
      list().mockReturnValueOnce(first.promise).mockResolvedValueOnce([before]);
    if (mode === "個別失敗") version().mockRejectedValue(new Error("read"));
    const pending = update(true);
    if (mode !== "一覧失敗") {
      await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
      await useCodexStore.getState().search("");
      first.resolve([row]);
    }
    expect(await pending).toStrictEqual(
      mode === "個別失敗" ? failure() : success(true),
    );
    expect(useCodexStore.getState().entries).toEqual([before]);
    expect(version().mock.calls).toEqual([
      ["p", id],
      ["p", id],
    ]);
    expect(native).toHaveBeenCalledOnce();
  },
);

it("request ID 算出中に未読込から既定作品へ変わったら書かない", async () => {
  publishCurrentProjectId(null);
  const pending = update(true);
  publishCurrentProjectId("default-project");
  expect(await pending).toMatchObject({
    error: "agent tool mutation authority changed",
  });
  expect(native).not.toHaveBeenCalled();
  expect(version()).not.toHaveBeenCalled();
});

it("読み直しが失敗しても、AI へは成功の形（error なし・ID・成功の summary）で返し、更新前の名前は含めない", async () => {
  const readFailure = new Error("read");
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(readFailure);
  const result = await update(false);
  expect(api.getCodexEntry).toHaveBeenCalledExactlyOnceWith("p", id);
  await expect(
    vi.mocked(api.getCodexEntry).mock.results[0]?.value,
  ).rejects.toBe(readFailure);
  expect(result).not.toHaveProperty("error");
  expect(result).toMatchObject({
    toolCallId: "call",
    name: tool,
    summary: expect.stringMatching(/^Updated codex entry/),
  });
  expect(result.content).toStrictEqual({ id, name: "", type: "" });
  expect(JSON.stringify(result)).not.toContain("DB-before");
  expect(history().past).toHaveLength(1);
});

/** 読みの段階に使う場面（読み順と並びだけ）。 */
function sceneNode(sceneId: string, sortOrder: string) {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    id: sceneId,
    projectId: "p",
    parentId: null,
    nodeType: "scene" as const,
    title: sceneId,
    synopsis: null,
    intent: null,
    sortOrder,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: at,
    updatedAt: at,
  };
}

/** 基本は hidden、段階の文は s2 から効く（場面 s2 では公開、場面 s1 では除外）。返り値は後始末。 */
function hiddenUntilS2(): () => void {
  const savedPhase = usePhaseStore.getState();
  vi.mocked(codexReaders.readCodexVisibilityEntries).mockResolvedValue([
    { id, summary: null, contextMode: "hidden" },
  ]);
  vi.mocked(LEGACY_CODEX_ENTRY_CONTEXT.codex.listPhases).mockResolvedValue([
    {
      id: "ph-entry",
      entryId: id,
      anchorNodeId: "s2",
      label: "後半",
      summaryOverride: null,
      contentOverride: null,
      contextModeOverride: "mentioned",
      version: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([
      sceneNode("s1", "a0"),
      sceneNode("s2", "a1"),
    ]),
    resolutionMode: "reading",
  });
  return () =>
    usePhaseStore.setState({
      sceneTimeIndex: savedPhase.sceneTimeIndex,
      resolutionMode: savedPhase.resolutionMode,
    });
}

it("書込みの途中で画面の場面が除外に変わっても、turn の場面で公開なら、読み直した行を返す", async () => {
  const restore = hiddenUntilS2();
  const savedScene = useTreeStore.getState().activeSceneId;
  try {
    useTreeStore.setState({ activeSceneId: "s2" });
    native.mockImplementationOnce(async () => {
      useTreeStore.setState({ activeSceneId: "s1" });
      return commit;
    });
    const result = await executeTool(tool, "call", params, grant, {
      currentSceneId: "s2",
    });
    expect(result).not.toHaveProperty("error");
    expect(result.content).toStrictEqual({
      id,
      name: row.name,
      type: row.type,
    });
    expect(native).toHaveBeenCalledOnce();
  } finally {
    restore();
    useTreeStore.setState({ activeSceneId: savedScene });
  }
});

it("turn の場面で除外の項目は、書込みの前の判定で弾き、書込みを行わない", async () => {
  const restore = hiddenUntilS2();
  try {
    const result = await executeTool(tool, "call", params, grant, {
      currentSceneId: "s1",
    });
    expect(result.error).toBe("Entry not found");
    expect(native).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it("文脈に場面が無ければ、返事は ID と入力だけにする", async () => {
  const result = await executeTool(tool, "call", params, grant);
  expect(result).not.toHaveProperty("error");
  expect(result.content).toStrictEqual({ id, name: "", type: "" });
  expect(native).toHaveBeenCalledOnce();
});

it("同じ更新依頼には同じ request ID を送る", async () => {
  const ids = new Set<string>();
  native.mockImplementation(({ payload }) => {
    ids.add(payload.requestId);
    return commit;
  });
  expect(await update(false)).toStrictEqual(success(false));
  expect(await update(false)).toStrictEqual(success(false));
  expect(native).toHaveBeenCalledTimes(2);
  expect([...ids]).toEqual([expect.any(String)]);
});

it.each([false, undefined])(
  "個別の読みで結果を返す（記録 %s）",
  async (record) => {
    list().mockResolvedValueOnce([]);
    expect(await update(record)).toStrictEqual(success(false));
    expect(history().past).toMatchObject([
      { entityId: id, operationId: "new" },
    ]);
    expect(native).toHaveBeenCalledOnce();
    expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
  },
);

it.each(["事前行なし", "許可なし", "OCC拒否"])(
  "更新の事前条件を飛ばさない：%s",
  async (scenario) => {
    if (scenario === "事前行なし") useCodexStore.setState({ entries: [] });
    native.mockRejectedValueOnce(new Error("conflict"));
    const result = await executeTool(
      tool,
      "call",
      params,
      scenario === "許可なし" ? undefined : grant,
      { includeSourceBasis: true },
    );
    expect(native).toHaveBeenCalledTimes(scenario === "OCC拒否" ? 1 : 0);
    expect(result.error).toBeTruthy();
    expect(result).not.toHaveProperty("exposure");
    expect(version()).toHaveBeenCalledTimes(scenario === "許可なし" ? 0 : 1);
    expect(list()).not.toHaveBeenCalled();
  },
);

for (const direction of ["undo", "redo"] as const) {
  it.each(["未指定", "一致", "不一致"])(
    `検索中の ${direction} と更新の相乗り：%s`,
    async (mode) => {
      list().mockResolvedValue([row, { ...row, id: "other", name: "other" }]);
      await projectCodexWrite(tool, "p", id, "old", false);
      if (direction === "redo") await history().undo();
      const first = deferred<api.CodexEntry[]>();
      const search = vi
        .spyOn(searchApi, "searchCodexEntries")
        .mockResolvedValueOnce([before])
        .mockReturnValueOnce(first.promise);
      await useCodexStore.getState().search("DB-");
      list().mockClear();
      journal.mockClear();
      const loads = vi.mocked(useCodexStore.getState().loadEntries);
      loads.mockClear();
      const replay = history()[direction]();
      await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(2));
      if (mode === "不一致") version().mockResolvedValue(3);
      const pending = update(mode === "未指定" ? undefined : true);
      await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(2));
      first.resolve([row]);
      await replay;
      const result = await pending;
      expect(search.mock.calls).toEqual([
        ["DB-", "p"],
        ["DB-", "p"],
      ]);
      expect(list()).not.toHaveBeenCalled();
      expect(useCodexStore.getState()).toMatchObject({
        searchQuery: "DB-",
        entries: [row],
        isLoading: false,
      });
      expect(history().past.map((c) => c.operationId)).toEqual(
        direction === "redo" ? ["old"] : [],
      );
      expect(history().future.map((c) => c.operationId)).toEqual(
        direction === "undo" ? ["old"] : [],
      );
      expect(journal).toHaveBeenCalledExactlyOnceWith({
        payload: expect.objectContaining({ direction, journalId: "old" }),
      });
      expect(native).toHaveBeenCalledOnce();
      expect(result).toStrictEqual(
        mode === "不一致" ? failure() : success(mode === "一致"),
      );
    },
  );
}

it("保留中の旧編集は本文確定で失効し、照合失敗でも fence は解放済み", async () => {
  const key = { kind: "codex", id, phaseId: null } as const;
  const session = createDocumentSaveSession();
  const hold = deferred<void>();
  const previous = runCoordinatedDocumentSave(key, () => hold.promise, {
    didPersist: () => false,
  });
  const save = vi.fn();
  const queued = runCoordinatedDocumentSave(key, save, { session });
  session.retire(key);
  const fenceStates: boolean[] = [];
  native.mockImplementationOnce(async () => {
    fenceStates.push(isExclusiveDocumentLeaseActive(key));
    return commit;
  });
  version().mockImplementation(async () => {
    fenceStates.push(isExclusiveDocumentLeaseActive(key));
    throw new Error("DB-read");
  });
  const result = await update(true, { id, content: "C" });
  hold.resolve();
  await previous;
  await expect(queued).rejects.toBeInstanceOf(StaleRetiredDocumentSaveError);
  expect(save).not.toHaveBeenCalled();
  expect(fenceStates).toEqual([true, false]);
  expect(native).toHaveBeenCalledOnce();
  expect(result).toStrictEqual(failure());
});

it("同じ toolCallId を使う別 execution の確定版を先発に流用しない", async () => {
  const reading = deferred<number>();
  version().mockReturnValueOnce(reading.promise);
  const first = update(true);
  await vi.waitFor(() => expect(version()).toHaveBeenCalledTimes(2));
  native.mockResolvedValueOnce({ ...commit, version: 3 });
  version().mockResolvedValueOnce(2).mockResolvedValueOnce(3);
  const second = await update(true, params, { ...grant, executionId: "other" });
  reading.resolve(3);
  expect(await first).toStrictEqual(failure());
  expect(second).toStrictEqual(success(true));
  expect(native).toHaveBeenCalledTimes(2);
  expect(version()).toHaveBeenCalledTimes(4);
});

for (const reissue of [false, true]) {
  for (const rename of [false, true]) {
    it.each([false, true])(
      `更新を一度だけ確定し、受領を再々開する（再提示=${reissue}、改名=${rename}、履歴=%s）`,
      async (completedTurn) => {
        const { createResumeFixture } = await vi.importActual<{
          createResumeFixture: CreateResumeFixture;
        }>("../../../../electron/test-fixtures/codexCreateResume");
        const main = createResumeFixture("p", grant.chatMessageId);
        const call = {
          id: "call",
          name: tool,
          input: rename ? { id, name: "N" } : params,
        };
        const card = {
          id: "card",
          name: "update_foreshadow",
          input: { id: "f", title: "F", baseVersion: 1 },
        };
        const read = { id: "read", name: "get_scene", input: { sceneId: "s" } };
        // 再提示時は未承認の別書込みが未実行に固定されるため、同じ応答では読みで止める。
        const uses = completedTurn ? [call] : [call, reissue ? read : card];
        main.response(grant.executionId, uses);
        const assistant = {
          ...main.checkpoint.origin.assistant,
          role: "assistant" as const,
          sessionId: "s",
          content: "",
        };
        const addMessage = vi.fn<typeof import("../chatApi").addMessage>();
        const reservation = createAssistantRowReservation({
          chatApi: { addMessage, listMessages: async () => [assistant] },
          message: main.checkpoint.origin.assistant,
          resume: { alreadyReserved: true },
          getSessionId: () => "s",
          getMessages: () => [assistant],
          assertCurrent: vi.fn(),
          writeGuards: [],
          debugLog: { warn: vi.fn() },
          errorDetail: String,
        });
        let controller = new AbortController();
        let approved = !reissue;
        let replay = false;
        const begin = vi.mocked(beginAgentApproval);
        begin.mockImplementation(async ({ toolCallId }) => {
          if (toolCallId === call.id && approved) {
            main.interaction(call.id, "approved");
            return { kind: "approved", interactionId: "first", grant };
          }
          if (replay) {
            main.interaction(toolCallId, "rejected");
            return { kind: "rejected" };
          }
          main.interaction(toolCallId, "pending");
          controller.abort();
          return { kind: "aborted" };
        });
        native.mockImplementation(() => {
          main.commit(call.id);
          return commit;
        });
        const execute = createGuardedExecuteTool({
          executeTool: async (name, toolCallId, input, auth) => {
            if (toolCallId === read.id) {
              if (!replay) controller.abort();
              return {
                name,
                toolCallId,
                content: "S",
                summary: "S",
                tokensUsed: 1,
              };
            }
            return executeTool(name, toolCallId, input, auth, {
              includeSourceBasis: true,
            });
          },
          assertTurnAuthority: vi.fn(),
          handleAskUserTool: () => null,
          runResearchSubagent: () => null,
          beforeExecute: reservation.before,
          fullyInjectedIds: new Set(),
          chatMessageId: grant.chatMessageId,
          approval: {
            projectId: "p",
            getConversationId: () => "s",
            getExecutionId: () =>
              main.checkpoint.conversation.at(-1)!.executionId,
            getSignal: () => controller.signal,
            abortTurn: () => controller.abort(),
          },
        });
        const send = vi
          .fn<AgentLoopOptions["sendToLLM"]>()
          .mockResolvedValueOnce({
            stopReason: "tool_use",
            blocks: uses.map((use) => ({ type: "tool_use", ...use })),
          });
        if (completedTurn)
          send.mockImplementationOnce(async () => {
            main.response("next", [card]);
            return {
              stopReason: "tool_use",
              blocks: [{ type: "tool_use", ...card }],
            };
          });
        send.mockResolvedValue({ stopReason: "end_turn", blocks: [] });
        const options: AgentLoopOptions = {
          messages: [],
          tokenBudget: 4000,
          callLimitMessage: "C",
          tokenBudgetMessage: "T",
          onProgress: vi.fn(),
          onTextChunk: vi.fn(),
          tools: [call, card, read].map(({ name }) => ({
            name,
            description: "T",
            inputSchema: { type: "object", properties: {}, required: [] },
          })),
          executeTool: execute,
          shouldAbort: () => controller.signal.aborted,
          sendToLLM: send,
          onCheckpoint: (cut) =>
            main.cut(
              cut.kind === "counters"
                ? {
                    ...cut,
                    counters: { ...main.checkpoint.counters, ...cut.counters },
                  }
                : cut,
            ),
        };
        let generation = 1;
        const resume = async (language: keyof typeof locales) => {
          const batch = await main.resume(language, ++generation);
          controller = new AbortController();
          return runAgentLoop({
            ...options,
            ...rebuildAgentLoopResume({
              ...batch,
              currentLimits: batch.savedLimits,
              callLimitMessage: "C",
              tokenBudgetMessage: "T",
            }),
          });
        };
        expect((await runAgentLoop(options)).stoppedReason).toBe("aborted");
        if (reissue) {
          expect(native).not.toHaveBeenCalled();
          approved = true;
          expect((await resume("ja")).stoppedReason).toBe("aborted");
        }
        expect(native).toHaveBeenCalledOnce();
        expect(main.checkpoint.conversation).toHaveLength(
          completedTurn ? 2 : 1,
        );
        const { summary, tokensUsed } = success(true);
        const receipt = {
          toolUseId: call.id,
          content: JSON.stringify({ id }),
          summary,
          tokensUsed,
          isError: false,
          exposure: [],
        };
        expect(main.checkpoint.conversation[0].results).toStrictEqual([
          receipt,
        ]);
        if (rename) {
          useCodexStore.setState({
            entries: [{ ...row, name: "manual", type: "other", version: 3 }],
          });
        } else {
          list().mockResolvedValueOnce([{ ...before, version: 3 }]);
          await history().undo();
          expect(journal).toHaveBeenCalledExactlyOnceWith({
            payload: expect.objectContaining({
              journalId: "new",
              direction: "undo",
            }),
          });
        }
        version().mockResolvedValue(3);
        // 日本語で採用・ACK・注入後に再度中断し、英語で同じ回を続ける。
        await main.resume("ja", ++generation);
        expect(main.checkpoint.conversation[0].results).toStrictEqual([
          completedTurn
            ? receipt
            : {
                ...receipt,
                content: locales.ja.alreadyExecuted,
                summary: locales.ja.alreadyExecuted,
                tokensUsed: 0,
              },
        ]);
        replay = true;
        const result = await resume("en");
        expect(result.stoppedReason).toBe("completed");
        expect(
          send.mock.calls
            .at(-1)![0]
            .filter((m) => m.role === "tool_result" && m.toolUseId === call.id),
        ).toStrictEqual([
          {
            role: "tool_result",
            toolUseId: call.id,
            content: completedTurn
              ? receipt.content
              : locales.en.alreadyExecuted,
            isError: false,
          },
        ]);
        expect(
          result.toolCallRecords
            .filter((r) => r.name === tool)
            .map((r) => r.resultSummary),
        ).toEqual([completedTurn ? summary : locales.en.alreadyExecuted]);
        expect(addMessage).not.toHaveBeenCalled();
        expect(
          begin.mock.calls.filter(([c]) => c.toolCallId === call.id),
        ).toHaveLength(reissue ? 2 : 1);
        expect(native).toHaveBeenCalledOnce();
        expect(version()).toHaveBeenCalledTimes(2);
      },
    );
  }
}

for (const resumed of [false, true]) {
  it.each([
    [tool, params, "確定"],
    [tool, params, "確認失敗"],
    [tool, params, "Stop"],
    [tool, params, "Native拒否"],
    ["create_codex_entry", { name: "N", type: "T" }, "Native拒否"],
  ] as const)(
    `モデル本文・checkpoint・表示要約（再提示 ${resumed}）：%s %j %s`,
    async (name, input, outcome) => {
      const create = name === "create_codex_entry";
      if (outcome === "Native拒否") {
        (create ? nativeCreate : native).mockRejectedValueOnce(
          new Error(
            "codex parent 'DB-parent' is not found in project 'DB-project'",
          ),
        );
      }
      let stopped = false;
      version().mockImplementation(async () => {
        stopped = outcome === "Stop";
        if (outcome === "確認失敗") throw new Error("DB-read");
        return commit.version;
      });
      const response = {
        stopReason: "tool_use" as const,
        blocks: [{ type: "tool_use" as const, id: "call", name, input }],
        agentAuthorityCapabilities: { call: grant },
      };
      const send = vi.fn<AgentLoopOptions["sendToLLM"]>();
      if (!resumed) send.mockResolvedValueOnce(response);
      send.mockResolvedValue({ stopReason: "end_turn", blocks: [] });
      const checkpoint = vi.fn();
      const result = await runAgentLoop({
        messages: [],
        tools: [
          {
            name,
            description: "T",
            inputSchema: { type: "object", properties: {}, required: [] },
          },
        ],
        ...(resumed
          ? {
              resume: {
                batch: { response, done: new Map() },
                toolCallRecords: [],
                citations: [],
                totalCalls: 0,
                totalTokens: 0,
                userQuestionCalls: 0,
                limitReason: null,
                limitMessageInserted: false,
                cost: null,
                tokensIn: null,
                tokensOut: null,
              },
            }
          : {}),
        executeTool: (name, call, input, auth) =>
          executeTool(name, call, input, resumed ? grant : auth, {
            includeSourceBasis: true,
          }),
        sendToLLM: send,
        shouldAbort: () => stopped,
        onCheckpoint: checkpoint,
        tokenBudget: 4000,
        onTextChunk: vi.fn(),
        onProgress: vi.fn(),
        tokenBudgetMessage: "T",
        callLimitMessage: "C",
      });
      expect(nativeCreate).toHaveBeenCalledTimes(create ? 1 : 0);
      expect(native).toHaveBeenCalledTimes(create ? 0 : 1);
      if (outcome === "Native拒否") {
        expect(version()).toHaveBeenCalledTimes(create ? 0 : 1); // 更新の事前 OCC のみ
        expect(list()).not.toHaveBeenCalled();
      }
      if (outcome === "Stop") {
        expect(result.stoppedReason).toBe("aborted");
        expect(result.toolCallRecords).toStrictEqual([]);
        expect(checkpoint).not.toHaveBeenCalled();
        expect(send).toHaveBeenCalledTimes(resumed ? 0 : 1);
        return;
      }
      const isError = outcome === "確認失敗" || outcome === "Native拒否";
      const { content, summary, tokensUsed } = isError
        ? failure()
        : success(true);
      const body = isError ? `Error: ${summary}` : JSON.stringify(content);
      expect(send.mock.calls.at(-1)![0].at(-1)).toStrictEqual({
        role: "tool_result",
        toolUseId: "call",
        content: body,
        isError,
      });
      expect(checkpoint.mock.calls[0]).toStrictEqual([
        {
          kind: "tool_result",
          toolUseId: "call",
          content: body,
          isError,
          summary,
          tokensUsed,
          ...(isError ? {} : { exposure: [] }),
        },
      ]);
      expect(result.toolCallRecords).toStrictEqual([
        { name, params: input, resultSummary: summary, tokensUsed },
      ]);
    },
  );
}
