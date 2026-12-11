// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18next from "i18next";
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
const update = (
  record?: boolean,
  input: Record<string, unknown> = params,
  authorization = grant,
) =>
  executeTool(
    tool,
    "call",
    input,
    authorization,
    record === undefined ? undefined : { includeSourceBasis: record },
  );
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
  setCurrentWorkspaceIdentity({ path: "/work", openRevision: 1 });
  history().clear();
  useCodexStore.getState().resetForProject();
  useCodexStore.setState({
    entries: [before],
    loadEntries: vi.fn(loadEntries),
  });
  native.mockReset().mockResolvedValue(commit);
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

it.each([false, undefined])(
  "投影に行がない旧経路も変えない（記録 %s）",
  async (record) => {
    list().mockResolvedValueOnce([]);
    const error = `Updated codex entry ${id} not found after reload`;
    expect(await update(record)).toStrictEqual({
      name: tool,
      toolCallId: "call",
      content: null,
      summary: error,
      tokensUsed: 0,
      error,
    });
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
    expect(version()).toHaveBeenCalledTimes(scenario === "OCC拒否" ? 1 : 0);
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
