// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import i18next from "i18next";
import type { CreateResumeFixture } from "../../../../electron/test-fixtures/codexCreateResumeDriver";
import { AGENT_RUN_FIXED_TEXT_LOCALES as locales } from "../../../../electron/shared/agentRunFixedTextLocales";
import type { ChatMessage } from "../chatTypes";
import { createAssistantRowReservation } from "@/application/chat/chatAssistantRowReservation";
import { createGuardedExecuteTool } from "@/application/chat/chatAgentToolHandlers";
import { beginAgentApproval } from "@/lib/agentApprovalApi";
import { rebuildAgentLoopResume } from "./agentLoopResume";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { CodexManagementPanel } from "@/features/codex/CodexManagementPanel";
import * as api from "@/features/codex/api";
import * as typeApi from "@/features/codex/typeApi";
import * as searchApi from "@/features/codex/search";
import * as versions from "@/features/codex/version";
import * as fences from "@/features/timelapse/documentCoverage";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { countTokens } from "../contextBuilder";
import { runAgentLoop, type AgentLoopOptions } from "./agentLoop";
import { executeTool } from "./toolExecutors";

const { native, index, ime, notify, canResolve } = vi.hoisted(() => ({
  native: vi.fn(),
  index: vi.fn(),
  ime: vi.fn(),
  notify: vi.fn(),
  canResolve: vi.fn(async () => true),
}));
vi.mock("@/features/chat/agent/codexEntryReadContext", async (original) => ({
  ...(await original<
    typeof import("@/features/chat/agent/codexEntryReadContext")
  >()),
  canResolveCodexEntry: canResolve,
}));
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
    if (command === "agent_codex_create") return native(args);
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

const tool = "create_codex_entry";
const id =
  "codex-entry:agent-tool:908e5994c090644a05a5d49ff8054ef8fe5cec1531f3f4f84582aa72044dd437";
const params = { name: " N ", type: " T ", content: "x" };
const grant = {
  capability: "cap",
  chatMessageId: "msg",
  executionId: "exec",
  mainOwnedProvenanceId: "origin",
};
const workspace = { path: "/work", openRevision: 1 };
const row = {
  projectId: "p",
  id,
  name: "DB-N",
  type: "DB-T",
  contextMode: "hidden",
  version: 91,
} as api.CodexEntry;
const commit = { entityId: id, version: 2, undoJournalId: "undo" };
const list = () => vi.mocked(api.listCodexEntries);
const version = () => vi.mocked(versions.getCodexEntryVersion);
// 判定の読みは canResolve の mock が決める。場面は turn の値として渡す（省略すると行は返さない）。
const create = (includeSourceBasis?: boolean) =>
  executeTool(tool, "call", params, grant, {
    currentSceneId: "scene-1",
    ...(includeSourceBasis === undefined ? {} : { includeSourceBasis }),
  });
const loadEntries = useCodexStore.getState().loadEntries;

function expected(record: boolean) {
  const content = {
    id,
    name: record ? "N" : row.name,
    type: record ? "T" : row.type,
  };
  return {
    toolCallId: "call",
    name: tool,
    content,
    summary: `Created codex entry '${content.name}' (${content.type})`,
    tokensUsed: countTokens(JSON.stringify(content)),
    ...(record ? { exposure: [] } : {}),
  };
}
function failed(
  result: Awaited<ReturnType<typeof create>>,
  message = i18next.t("common.error"),
) {
  expect(result).toStrictEqual({
    toolCallId: "call",
    name: tool,
    content: null,
    tokensUsed: 0,
    summary: message,
    error: message,
  });
  expect(JSON.stringify(result)).not.toMatch(/DB-|read-detail/);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("p");
  setCurrentWorkspaceIdentity(workspace);
  useGlobalHistoryStore.getState().clear();
  useCodexStore.getState().resetForProject();
  useCodexStore.setState({ loadEntries: vi.fn(loadEntries) });
  canResolve.mockReset();
  canResolve.mockResolvedValue(true);
  native.mockResolvedValue(commit);
  vi.spyOn(api, "getCodexEntry").mockResolvedValue({
    ...row,
    contextMode: "mentioned",
  });
  vi.spyOn(api, "listCodexEntries").mockResolvedValue([row]);
  vi.spyOn(api, "listCodexMatchTargets").mockResolvedValue([
    { id, type: "DB-T", name: "DB-N", aliases: null, excludedAliases: null },
  ]);
  vi.spyOn(typeApi, "listCodexTypes").mockResolvedValue([]);
  vi.spyOn(typeApi, "ensureBuiltinTypes").mockResolvedValue(undefined);
  vi.spyOn(versions, "getCodexEntryVersion").mockResolvedValue(2);
});
afterEach(() => {
  useCodexStore.setState({ loadEntries });
  vi.restoreAllMocks();
});

it("判定が除外の項目には入力の名前と種類を返す", async () => {
  vi.mocked(api.getCodexEntry).mockResolvedValueOnce(row);
  canResolve.mockResolvedValueOnce(false);
  const result = await create(false);
  expect(canResolve).toHaveBeenCalledWith("p", "scene-1", id);
  expect(result.content).toStrictEqual({ id, name: "N", type: "T" });
  expect(JSON.stringify(result)).not.toContain("DB-");
  expect(version()).not.toHaveBeenCalled();
});

it("作成：ターンの場面で除外の項目は、書込みの途中で画面の場面が公開に変わっても、入力の名前と種類を返す", async () => {
  const savedScene = useTreeStore.getState().activeSceneId;
  native.mockImplementationOnce(() => {
    useTreeStore.setState({ activeSceneId: "scene-2" });
    return commit;
  });
  canResolve.mockResolvedValueOnce(false);
  try {
    const result = await create(false);
    expect(canResolve).toHaveBeenCalledWith("p", "scene-1", id);
    expect(result.content).toStrictEqual({ id, name: "N", type: "T" });
    expect(native).toHaveBeenCalledOnce();
  } finally {
    useTreeStore.setState({ activeSceneId: savedScene });
  }
});

it("同じ作成依頼には同じ項目 ID を送る", async () => {
  const ids = new Set<string>();
  native.mockImplementation(({ payload }) => {
    ids.add(payload.entryId);
    return commit;
  });
  expect(await create(false)).toStrictEqual(expected(false));
  expect(await create(false)).toStrictEqual(expected(false));
  expect(native).toHaveBeenCalledTimes(2);
  expect(ids).toEqual(new Set([id]));
});

it.each([true, false, undefined])(
  "記録 %s：返す値とキー、個別読取りの回数",
  async (record) => {
    const result = await create(record);
    expect(result).toStrictEqual(expected(record === true));
    expect(native).toHaveBeenCalledExactlyOnceWith({
      payload: expect.objectContaining({ entryId: id, projectId: "p" }),
    });
    expect(version()).toHaveBeenCalledTimes(record ? 1 : 0);
    if (record) expect(version()).toHaveBeenCalledWith("p", id);
  },
);

it.each([true, false])(
  "先行パネルへの相乗りと最終表示を保つ（記録 %s）",
  async (record) => {
    const first = deferred<api.CodexEntry[]>();
    list().mockReturnValueOnce(first.promise);
    version().mockRejectedValueOnce(new Error("read-detail"));
    useCodexStore.setState({
      filterType: "DB-T",
      searchQuery: "query",
      selectedEntry: row,
    });
    const panelReady = vi.fn();
    const panel = useCodexStore
      .getState()
      .ensureEntriesLoaded()
      .then(panelReady);
    const acquire = fences.acquireTimelapseReplacementFence;
    const acquired = vi
      .spyOn(fences, "acquireTimelapseReplacementFence")
      .mockImplementation((options) => {
        const fence = acquire(options);
        return { commit: vi.fn(fence.commit), release: vi.fn(fence.release) };
      });
    const pending = create(record);
    await vi.waitFor(() =>
      expect(useCodexStore.getState().loadEntries).toHaveBeenCalledTimes(2),
    );
    first.resolve([row]);
    await panel;
    const result = await pending;
    expect(acquired).toHaveBeenCalledOnce();
    const { commit: fenceCommit, release } = acquired.mock.results[0]!.value!;
    if (record) {
      failed(result);
      expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
      expect(release).toHaveBeenCalledBefore(version());
    } else {
      expect(result).toStrictEqual(expected(false));
      expect(version()).not.toHaveBeenCalled();
    }
    expect(fenceCommit).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(fenceCommit).toHaveBeenCalledBefore(release);
    expect(native).toHaveBeenCalledOnce();
    expect(list()).toHaveBeenCalledExactlyOnceWith("p", "DB-T");
    expect(typeApi.listCodexTypes).toHaveBeenCalledTimes(1);
    expect(api.listCodexMatchTargets).toHaveBeenCalledTimes(1);
    expect(useCodexStore.getState()).toMatchObject({
      entries: [row],
      types: [],
      completionTargets: [{ id }],
      isLoading: false,
      selectedEntry: row,
      searchQuery: "query",
      filterType: "DB-T",
    });
    expect(useGlobalHistoryStore.getState().past).toMatchObject([
      { entityId: id, operationId: "undo" },
    ]);
    expect(index).toHaveBeenCalledExactlyOnceWith(id);
    expect(panelReady).toHaveBeenCalledBefore(index);
    expect(ime).toHaveBeenCalledExactlyOnceWith("p");
    expect(notify).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "古い同 ID 行が残る一覧エラーでは既存の Undo と投影を保つ（記録 %s）",
  async (record) => {
    useCodexStore.setState({ entries: [row] });
    list().mockRejectedValueOnce(new Error("read-detail"));
    const result = await create(record);
    expect(result).toStrictEqual(expected(record));
    expect(useCodexStore.getState().entries).toEqual([row]);
    expect(useGlobalHistoryStore.getState().past).toMatchObject([
      { entityId: id },
    ]);
    expect(index).toHaveBeenCalledOnce();
    expect(ime).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
    expect(version()).toHaveBeenCalledTimes(record ? 1 : 0);
  },
);

it("先行一覧に作成行がなくても、元の作品と ID の個別版で確認する", async () => {
  const first = deferred<api.CodexEntry[]>();
  list().mockReturnValueOnce(first.promise);
  const panel = useCodexStore.getState().ensureEntriesLoaded();
  const pending = create(true);
  await vi.waitFor(() =>
    expect(useCodexStore.getState().loadEntries).toHaveBeenCalledTimes(2),
  );
  first.resolve([]);
  await panel;
  expect(await pending).toStrictEqual(expected(true));
  expect(native).toHaveBeenCalledOnce();
  expect(list()).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
  expect(useGlobalHistoryStore.getState().past).toMatchObject([
    { entityId: id, operationId: "undo" },
  ]);
});

it.each([
  ["空検索", true],
  ["種別", true],
  ["種別失敗", true],
  ["履歴再読込", true],
  ["reset", true],
  ["空検索", false],
  ["空検索", undefined],
] as const)(
  "後発の %s が先に完了しても個別の読みで結果を返す（記録 %s）",
  async (action, record) => {
    const first = deferred<api.CodexEntry[]>();
    list().mockReturnValueOnce(first.promise);
    if (action === "種別失敗")
      list().mockRejectedValueOnce(new Error("read-detail"));
    else list().mockResolvedValueOnce([]);
    const pending = create(record);
    await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
    const store = useCodexStore.getState();
    if (action === "空検索") await store.search("");
    else if (action === "種別" || action === "種別失敗")
      await store.setFilterType("other");
    else if (action === "履歴再読込")
      await store.loadEntries({ afterWrite: () => true });
    else store.resetForProject();
    first.resolve([row]);
    const result = await pending;
    if (record) expect(result).toStrictEqual(expected(true));
    else expect(result).toStrictEqual(expected(false));
    expect(useGlobalHistoryStore.getState().past).toMatchObject([
      { entityId: id, operationId: "undo" },
    ]);
    expect(list()).toHaveBeenCalledTimes(action === "reset" ? 1 : 2);
    expect(useCodexStore.getState().entries).toEqual([]);
    expect(native).toHaveBeenCalledOnce();
    expect(version()).toHaveBeenCalledTimes(record ? 1 : 0);
  },
);

it("相乗りした履歴の owner が離脱して未適用でも個別版で確認する", async () => {
  const first = deferred<api.CodexEntry[]>();
  list().mockReturnValueOnce(first.promise);
  const history = useCodexStore
    .getState()
    .loadEntries({ afterWrite: () => false });
  const pending = create(true);
  await vi.waitFor(() =>
    expect(useCodexStore.getState().loadEntries).toHaveBeenCalledTimes(2),
  );
  first.resolve([row]);
  await history;
  expect(await pending).toStrictEqual(expected(true));
  expect(list()).toHaveBeenCalledOnce();
  expect(native).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
});

it.each([2, 3])(
  "相乗り先が拒否を吸収して古い行が残っても個別版 %s だけで判定する",
  async (v) => {
    useCodexStore.setState({ entries: [row] });
    const first = deferred<void>();
    list().mockImplementationOnce(async () => {
      await first.promise;
      throw new Error("read-detail");
    });
    let current = true;
    const history = useCodexStore
      .getState()
      .loadEntries({ afterWrite: () => current });
    version().mockResolvedValueOnce(v);
    const pending = executeTool(
      tool,
      "call",
      { name: params.name, type: params.type },
      grant,
      { includeSourceBasis: true },
    );
    await vi.waitFor(() =>
      expect(useCodexStore.getState().loadEntries).toHaveBeenCalledTimes(2),
    );
    current = false;
    first.resolve();
    await history;
    const result = await pending;
    if (v === commit.version) expect(result).toStrictEqual(expected(true));
    else failed(result);
    expect(useCodexStore.getState().entries).toStrictEqual([row]);
    expect(useGlobalHistoryStore.getState().past).toMatchObject([
      { entityId: id },
    ]);
    expect(index).toHaveBeenCalledExactlyOnceWith(id);
    expect(ime).toHaveBeenCalledExactlyOnceWith("p");
    expect(list()).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
    expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
  },
);

it("一覧の公開直後、writer が読む前に別の表示に変わっても個別版で確認する", async () => {
  const first = deferred<api.CodexEntry[]>();
  list().mockReturnValueOnce(first.promise).mockResolvedValueOnce([]);
  const pending = create(true);
  await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
  const unsubscribe = useCodexStore.subscribe((next) => {
    if (!next.isLoading && next.entries[0] === row) {
      unsubscribe();
      void next.setFilterType("other");
    }
  });
  first.resolve([row]);
  expect(await pending).toStrictEqual(expected(true));
  expect(list()).toHaveBeenCalledTimes(2);
  expect(native).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
});

it.each([true, false])(
  "後発の検索が作成行を先に表示した場合は旧投影を保つ（記録 %s）",
  async (record) => {
    const first = deferred<api.CodexEntry[]>();
    list().mockReturnValueOnce(first.promise);
    const pending = create(record);
    await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
    const search = vi
      .spyOn(searchApi, "searchCodexEntries")
      .mockResolvedValueOnce([row]);
    await useCodexStore.getState().search("N");
    first.resolve([row]);
    expect(await pending).toStrictEqual(expected(record));
    expect(native).toHaveBeenCalledOnce();
    expect(list()).toHaveBeenCalledOnce();
    expect(search).toHaveBeenCalledOnce();
    expect(version()).toHaveBeenCalledTimes(record ? 1 : 0);
    expect(useGlobalHistoryStore.getState().past).toMatchObject([
      { entityId: id },
    ]);
  },
);

it("一覧の取得中に選択だけが変わっても、空の一覧と受領は独立する", async () => {
  const first = deferred<api.CodexEntry[]>();
  list().mockReturnValueOnce(first.promise);
  const pending = create(true);
  await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
  useCodexStore.getState().requestSelectEntry("other");
  first.resolve([]);
  expect(await pending).toStrictEqual(expected(true));
  expect(native).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
});

it.each(["project", "workspace"])(
  "%s 切替後の一覧では元の項目の不在を断定しない",
  async (owner) => {
    native.mockImplementationOnce(() => {
      if (owner === "project") publishCurrentProjectId("other");
      else setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      return commit;
    });
    list().mockResolvedValueOnce([]);
    failed(await create(true));
    expect(native).toHaveBeenCalledOnce();
    expect(list()).toHaveBeenCalledOnce();
    expect(version()).not.toHaveBeenCalled();
  },
);

it.each(["一覧拒否", "別 ID の応答"])(
  "表示行がなくても不在を断定しない：%s",
  async (reason) => {
    if (reason === "一覧拒否")
      list().mockRejectedValueOnce(new Error("read-detail"));
    else native.mockResolvedValueOnce({ ...commit, entityId: "other" });
    const result = await create(true);
    if (reason === "一覧拒否") {
      expect(result).toStrictEqual(expected(true));
      expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
    } else {
      failed(result);
      expect(version()).not.toHaveBeenCalled();
    }
    expect(native).toHaveBeenCalledOnce();
  },
);

it("Native 応答と個別読取りがともに版1なら承認入力由来の受領を返す", async () => {
  native.mockResolvedValueOnce({ ...commit, version: 1 });
  version().mockResolvedValueOnce(1);
  expect(await create(true)).toStrictEqual(expected(true));
  expect(native).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
});

it.each([0, 1, 3])("欠落または別の確定版 %s", async (v) => {
  version().mockResolvedValueOnce(v);
  failed(await create(true));
  expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
  expect(native).toHaveBeenCalledOnce();
});
it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "不正な Native 版 %s",
  async (v) => {
    native.mockResolvedValueOnce({ ...commit, version: v });
    version().mockResolvedValueOnce(v);
    failed(await create(true));
    expect(version()).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledOnce();
  },
);
it("投影できても別 ID の Native 応答は採用しない", async () => {
  native.mockResolvedValueOnce({ ...commit, entityId: "other" });
  list().mockResolvedValueOnce([{ ...row, id: "other" }]);
  failed(await create(true));
  expect(version()).not.toHaveBeenCalled();
  expect(native).toHaveBeenCalledOnce();
});
it.each([
  ["before", "project"],
  ["after", "project"],
  ["before", "workspace"],
  ["after", "workspace"],
  ["before", "path"],
  ["after", "path"],
  ["before", "close"],
  ["after", "close"],
])("版照合 %s の owner 変更（%s）", async (when, changed) => {
  const switchOwner = () => {
    if (changed === "project") publishCurrentProjectId("other");
    else if (changed === "path")
      setCurrentWorkspaceIdentity({ ...workspace, path: "/other" });
    else if (changed === "close") setCurrentWorkspaceIdentity(null);
    else setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
  };
  if (when === "before") {
    list().mockImplementationOnce(async () => {
      switchOwner();
      return [row];
    });
  } else {
    version().mockImplementationOnce(async () => {
      switchOwner();
      return 2;
    });
  }
  failed(await create(true));
  expect(native).toHaveBeenCalledOnce();
  expect(version()).toHaveBeenCalledTimes(when === "before" ? 0 : 1);
});

it.each([null, { ...workspace, path: "" }, { ...workspace, openRevision: -1 }])(
  "開始時の workspace が特定できなければ受領しない：%j",
  async (identity) => {
    setCurrentWorkspaceIdentity(identity);
    failed(await create(true));
    expect(native).toHaveBeenCalledOnce();
    expect(version()).not.toHaveBeenCalled();
  },
);

it.each(["loaded", "unloaded", "late-load", "unload-before", "unload-during"])(
  "実際の default-project と未読込を区別する：%s",
  async (phase) => {
    const projectId = "default-project";
    publishCurrentProjectId(
      phase === "unloaded" || phase === "late-load" ? null : projectId,
    );
    native.mockImplementationOnce(({ payload: { entryId } }) => {
      list().mockImplementationOnce(async () => {
        if (phase === "late-load") publishCurrentProjectId(projectId);
        if (phase === "unload-before") publishCurrentProjectId(null);
        return [{ ...row, projectId, id: entryId }];
      });
      return { ...commit, entityId: entryId };
    });
    version().mockImplementationOnce(async () => {
      if (phase === "unload-during") publishCurrentProjectId(null);
      return commit.version;
    });
    const result = await create(true);
    expect(native).toHaveBeenCalledOnce();
    const { entryId } = native.mock.calls[0]![0].payload;
    if (phase === "loaded" || phase === "unload-during") {
      expect(version()).toHaveBeenCalledExactlyOnceWith(projectId, entryId);
    } else {
      expect(version()).not.toHaveBeenCalled();
    }
    if (phase === "loaded") {
      expect(result).toMatchObject({
        content: { id: entryId, name: "N", type: "T" },
        exposure: [],
      });
      expect(result.error).toBeUndefined();
    } else failed(result);
  },
);

it.each([true, false])(
  "request ID 計算中の default-project の読込状態変更（開始時 loaded %s）",
  async (loaded) => {
    publishCurrentProjectId(loaded ? "default-project" : null);
    const pending = create(true);
    publishCurrentProjectId(loaded ? null : "default-project");
    const result = await pending;
    expect(result.error).toBe("agent tool mutation authority changed");
    expect(result).not.toHaveProperty("exposure");
    expect(native).not.toHaveBeenCalled();
    expect(version()).not.toHaveBeenCalled();
  },
);

it("同じ toolCallId の別 execution の受領を流用しない", async () => {
  const reading = deferred<number>();
  version().mockReturnValueOnce(reading.promise);
  const first = create(true);
  await vi.waitFor(() => expect(version()).toHaveBeenCalledOnce());
  native.mockImplementationOnce(({ payload: { entryId } }) => {
    list().mockResolvedValueOnce([{ ...row, id: entryId }]);
    return { ...commit, entityId: entryId, version: 3 };
  });
  version().mockResolvedValueOnce(3);
  const second = await executeTool(
    tool,
    "call",
    params,
    { ...grant, executionId: "other" },
    { includeSourceBasis: true },
  );
  expect(second).toMatchObject({
    content: { name: "N", type: "T" },
    exposure: [],
  });
  expect(second.content).not.toHaveProperty("id", id);
  reading.resolve(3); // 後発の版は先発の書込みの証拠にならない。
  failed(await first);
  expect(native).toHaveBeenCalledTimes(2);
  expect(version()).toHaveBeenCalledTimes(2);
});

const loopOutcomes = [
  "confirmed",
  "stop",
  "later-version",
  "rejected",
  "search-pending",
  "filtered",
  "filtered-back",
  "filtered-back-rejected",
];
it.each(loopOutcomes)(
  "loop のモデル本文・checkpoint・画面要約（%s）",
  async (outcome) => {
    let aborted = false;
    version().mockImplementationOnce(async () => {
      aborted = outcome === "stop";
      if (outcome.endsWith("rejected")) throw new Error("read-detail");
      return outcome === "later-version" ? 3 : 2;
    });
    const send = vi
      .fn<AgentLoopOptions["sendToLLM"]>()
      .mockResolvedValueOnce({
        stopReason: "tool_use",
        blocks: [{ type: "tool_use", id: "call", name: tool, input: params }],
        agentAuthorityCapabilities: { call: grant },
      })
      .mockResolvedValue({ stopReason: "end_turn", blocks: [] });
    const checkpoint = vi.fn();
    const first = deferred<api.CodexEntry[]>();
    const later = deferred<api.CodexEntry[]>();
    const filtered = outcome.startsWith("filtered");
    const other = { ...row, id: "other", type: "other" };
    if (filtered) {
      useCodexStore.setState({
        entries: [other],
        selectedEntry: other,
        filterType: other.type,
      });
    }
    if (outcome === "search-pending" || filtered)
      list().mockReturnValueOnce(first.promise);
    const pending = runAgentLoop({
      messages: [],
      tools: [
        {
          name: tool,
          description: "T",
          inputSchema: { type: "object", properties: {}, required: [] },
        },
      ],
      executeTool: (name, call, input, auth) =>
        executeTool(name, call, input, auth, { includeSourceBasis: true }),
      sendToLLM: send,
      shouldAbort: () => aborted,
      onCheckpoint: checkpoint,
      tokenBudget: 4000,
      onTextChunk: vi.fn(),
      onProgress: vi.fn(),
      tokenBudgetMessage: "T",
      callLimitMessage: "C",
    });
    let search: Promise<void> | undefined;
    if (outcome === "search-pending") {
      await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
      vi.spyOn(searchApi, "searchCodexEntries").mockReturnValueOnce(
        later.promise,
      );
      search = useCodexStore.getState().search("N");
      first.resolve([row]);
    } else if (filtered) {
      await vi.waitFor(() => expect(list()).toHaveBeenCalledOnce());
      const store = useCodexStore.getState();
      expect(store.pendingEntryId).toBeNull();
      if (outcome.startsWith("filtered-back")) {
        // MobileWorkspaceSurfaces の onClearSelection と同じ順。
        store.clearPendingEntry();
        store.setSelectedEntry(null);
      }
      first.resolve([other]);
    }
    const result = await pending;
    if (filtered) {
      expect(list()).toHaveBeenCalledExactlyOnceWith("p", "other");
      expect(useCodexStore.getState()).toMatchObject({
        entries: [other],
        selectedEntry: outcome === "filtered" ? other : null,
        filterType: "other",
        isLoading: false,
      });
      expect(useGlobalHistoryStore.getState().past).toMatchObject([
        { entityId: id, operationId: "undo" },
      ]);
    }
    if (search) {
      expect(useCodexStore.getState()).toMatchObject({
        entries: [],
        isLoading: true,
      });
      later.resolve([row]);
      await search;
      expect(useCodexStore.getState()).toMatchObject({
        entries: [row],
        isLoading: false,
      });
      expect(list()).toHaveBeenCalledOnce();
      expect(searchApi.searchCodexEntries).toHaveBeenCalledExactlyOnceWith(
        "N",
        "p",
      );
    }
    expect(version()).toHaveBeenCalledExactlyOnceWith("p", id);
    expect(native).toHaveBeenCalledOnce();
    if (outcome === "stop") {
      expect(result.toolCallRecords).toEqual([]);
      expect(result.stoppedReason).toBe("aborted");
      expect(send).toHaveBeenCalledOnce();
      expect(checkpoint).not.toHaveBeenCalled();
    } else {
      const isError =
        outcome === "later-version" || outcome.endsWith("rejected");
      const { content, summary, tokensUsed } = isError
        ? { content: null, summary: i18next.t("common.error"), tokensUsed: 0 }
        : expected(true);
      const body = isError ? `Error: ${summary}` : JSON.stringify(content);
      expect(send.mock.calls[1]![0].at(-1)).toStrictEqual({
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
          ...(isError ? {} : { exposure: [] }),
          summary,
          tokensUsed,
        },
      ]);
      expect(result.toolCallRecords).toStrictEqual([
        { name: tool, params, resultSummary: summary, tokensUsed },
      ]);
    }
  },
);

it.each([
  "通常承認後に同じ応答の別カードで中断",
  "再提示後に次の応答のカードで中断",
  "再提示後に読みで中断",
  "予約失敗",
] as const)(
  "%s：行予約、作成、採用後の done と履歴を writer に戻さない",
  async (mode) => {
    const { createResumeFixture } = await vi.importActual<{
      createResumeFixture: CreateResumeFixture;
    }>("../../../../electron/test-fixtures/codexCreateResume");
    const main = createResumeFixture("p", grant.chatMessageId);
    const first = { id: "call", name: tool, input: params };
    const second = {
      id: "other",
      name: "update_foreshadow",
      input: { id: "f", title: "F", baseVersion: 1 },
    };
    const stopOnRead = mode === "再提示後に読みで中断";
    const read = { id: "read", name: "get_scene", input: { sceneId: "s" } };
    const uses = stopOnRead ? [first, second, read] : [first, second];
    main.response(grant.executionId, uses);
    const rows: ChatMessage[] = [];
    const addMessage = vi.fn<typeof import("../chatApi").addMessage>(
      async (sessionId, role, content, extra) => {
        if (mode === "予約失敗") throw new Error("reservation failed");
        const row = {
          sessionId,
          role,
          content,
          id: extra!.id!,
          createdAt: extra!.createdAt!,
        };
        rows.push(row);
        return row;
      },
    );
    const stopAtNextCard = mode === "再提示後に次の応答のカードで中断";
    const reissue = stopAtNextCard || stopOnRead;
    const assertCurrent = vi.fn();
    const reservation = createAssistantRowReservation({
      chatApi: { addMessage, listMessages: async () => rows },
      message: main.checkpoint.origin.assistant,
      ...(reissue && { resume: { alreadyReserved: false } }),
      getSessionId: () => "s",
      getMessages: () => rows,
      assertCurrent,
      writeGuards: [],
      debugLog: { warn: vi.fn() },
      errorDetail: String,
    });
    let signal = new AbortController();
    const readScene = vi.fn(() => ({
      toolCallId: read.id,
      name: read.name,
      content: "S",
      summary: "S",
      tokensUsed: 1,
    }));
    const guarded = createGuardedExecuteTool({
      executeTool: async (name, call, input, auth) => {
        if (call === read.id) {
          if (readScene.mock.calls.length === 0) signal.abort();
          return readScene();
        }
        return executeTool(name, call, input, auth, {
          includeSourceBasis: true,
        });
      },
      assertTurnAuthority: assertCurrent,
      handleAskUserTool: () => null,
      runResearchSubagent: () => null,
      beforeExecute: reservation.before,
      fullyInjectedIds: new Set(),
      chatMessageId: grant.chatMessageId,
      approval: {
        projectId: "p",
        getConversationId: () => "s",
        getExecutionId: () => main.checkpoint.conversation.at(-1)!.executionId,
        getSignal: () => signal.signal,
        abortTurn: () => signal.abort(),
      },
    });
    const begin = vi.mocked(beginAgentApproval);
    const awaitCard = () =>
      begin.mockImplementationOnce(async ({ toolCallId }, abort) => {
        main.interaction(toolCallId, "pending");
        return new Promise((resolve) =>
          abort.addEventListener("abort", () => resolve({ kind: "aborted" }), {
            once: true,
          }),
        );
      });
    const approve = () =>
      begin.mockImplementationOnce(async () => {
        main.interaction(first.id, "approved");
        return { kind: "approved", interactionId: "first", grant };
      });
    native.mockImplementation(() => {
      expect(rows).toStrictEqual([
        {
          ...main.checkpoint.origin.assistant,
          sessionId: "s",
          role: "assistant",
          content: "",
        },
      ]);
      main.commit(first.id);
      return commit;
    });
    const send = vi.fn<AgentLoopOptions["sendToLLM"]>().mockResolvedValueOnce({
      stopReason: "tool_use",
      blocks: uses.map((use) => ({ type: "tool_use", ...use })),
    });
    const options: AgentLoopOptions = {
      messages: [],
      tokenBudget: 4000,
      callLimitMessage: "C",
      tokenBudgetMessage: "T",
      onProgress: vi.fn(),
      onTextChunk: vi.fn(),
      tools: uses.map(({ name }) => ({
        name,
        description: "T",
        inputSchema: { type: "object", properties: {}, required: [] },
      })),
      executeTool: guarded,
      shouldAbort: () => signal.signal.aborted,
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
    const resumeLoop = async (lang: keyof typeof locales) => {
      const batch = await main.resume(lang, ++generation);
      signal = new AbortController();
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
    const interrupt = async (
      pending: ReturnType<typeof runAgentLoop>,
      id: string,
    ) => {
      await vi.waitFor(() =>
        expect(begin.mock.calls.at(-1)?.[0].toolCallId).toBe(id),
      );
      signal.abort();
      const stopped = await pending;
      expect(stopped.stoppedReason).toBe("aborted");
      return stopped;
    };
    if (reissue) awaitCard();
    else approve();
    if (!reissue) awaitCard();
    const initial = runAgentLoop(options);
    if (reissue) {
      await interrupt(initial, first.id);
      expect(addMessage).not.toHaveBeenCalled();
      expect(native).not.toHaveBeenCalled();
      approve();
    } else await interrupt(initial, second.id);
    if (mode === "予約失敗") {
      expect(rows).toEqual([]);
      expect(native).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      expect(main.checkpoint.conversation[0].results[0]).toMatchObject({
        isError: true,
      });
      await expect(main.resume("ja", ++generation)).rejects.toThrow("候補なし");
      return;
    }
    // 再提示で別の未承認書込みは fixed_unexecuted。未完了の読みが残れば、同じ応答の done でも作成を検証できる。
    if (stopOnRead) {
      expect((await resumeLoop("en")).stoppedReason).toBe("aborted");
      expect(readScene).toHaveBeenCalledOnce();
      expect(main.checkpoint.conversation).toHaveLength(1);
      expect(
        main.checkpoint.conversation[0].results.map((r) => r.toolUseId),
      ).not.toContain(read.id);
      expect(native).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledOnce();
    }
    const receipt = expected(true);
    if (!reissue || stopOnRead) {
      expect(
        main.checkpoint.conversation[0].results.find(
          (r) => r.toolUseId === first.id,
        ),
      ).toStrictEqual({
        toolUseId: first.id,
        content: JSON.stringify(receipt.content),
        summary: receipt.summary,
        isError: false,
        tokensUsed: receipt.tokensUsed,
        exposure: [],
      });
    }
    if (!reissue) {
      awaitCard();
      const atSecond = resumeLoop("ja");
      await vi.waitFor(() => expect(begin).toHaveBeenCalledTimes(3));
      await interrupt(atSecond, second.id);
      begin.mockImplementationOnce(async () => {
        main.interaction(second.id, "rejected");
        return { kind: "rejected" };
      });
    }
    const next = { ...second, id: "next" };
    send.mockImplementationOnce(async () => {
      main.response("next-exec", [next]);
      return {
        stopReason: "tool_use",
        blocks: [{ type: "tool_use", ...next }],
      };
    });
    awaitCard();
    const atNext = await interrupt(resumeLoop("en"), next.id);
    expect(native).toHaveBeenCalledOnce();
    expect(main.checkpoint.conversation.at(-1)?.executionId).toBe("next-exec");
    const expectedBody = stopAtNextCard
      ? JSON.stringify(receipt.content)
      : locales.en.alreadyExecuted;
    const expectedSummary = stopAtNextCard
      ? receipt.summary
      : locales.en.alreadyExecuted;
    const sentCreation = () =>
      send.mock.calls
        .at(-1)![0]
        .filter((m) => m.role === "tool_result" && m.toolUseId === first.id);
    expect(sentCreation()).toStrictEqual([
      {
        role: "tool_result",
        toolUseId: first.id,
        content: expectedBody,
        isError: false,
      },
    ]);
    expect(
      atNext.toolCallRecords
        .filter((r) => r.name === tool)
        .map((r) => r.resultSummary),
    ).toStrictEqual([expectedSummary]);
    if (reissue) {
      const summary = locales.en.notExecuted;
      expect(
        main.checkpoint.conversation[0].results.find(
          (r) => r.toolUseId === second.id,
        ),
      ).toStrictEqual({
        toolUseId: second.id,
        content: `Error: ${summary}`,
        summary,
        isError: true,
        tokensUsed: 0,
      });
    }
    expect(main.checkpoint.counters.totalCalls).toBe(uses.length);
    expect(
      main.checkpoint.conversation[0].results.find(
        (r) => r.toolUseId === first.id,
      )?.summary,
    ).toBe(expectedSummary);
    begin.mockImplementationOnce(async ({ toolCallId }) => {
      main.interaction(toolCallId, "rejected");
      return { kind: "rejected" };
    });
    send.mockResolvedValueOnce({ stopReason: "end_turn", blocks: [] });
    const completed = await resumeLoop("ja");
    expect(completed.stoppedReason).toBe("completed");
    expect(sentCreation()).toStrictEqual([
      {
        role: "tool_result",
        toolUseId: first.id,
        content: expectedBody,
        isError: false,
      },
    ]);
    expect(
      completed.toolCallRecords
        .filter((r) => r.name === tool)
        .map((r) => r.resultSummary),
    ).toStrictEqual([expectedSummary]);
    expect(addMessage).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
    expect(begin.mock.calls.map(([call]) => call.toolCallId)).toEqual(
      reissue
        ? ["call", "call", "next", "next"]
        : ["call", "other", "other", "other", "next", "next"],
    );
  },
);

// 詳細エディタを開かずに、実パネルのタブ・戻るのハンドラを駆動する。
vi.mock("@/features/codex/components/CodexDetailContent", () => ({
  CodexDetailContent: ({
    activeTab,
    onTabChange,
    onBack,
  }: {
    activeTab: string;
    onTabChange(tab: string): void;
    onBack(): void;
  }) => (
    <>
      <button onClick={() => onTabChange("notes")}>{activeTab}</button>
      <button onClick={onBack}>Back</button>
    </>
  ),
}));
it("照合中にタブ移動、狭幅の戻る、パネルを閉じても元の呼出しだけに返す", async () => {
  const panel = render(<CodexManagementPanel initialStackMode />);
  fireEvent.click(await screen.findByTestId(`codex-entry-${id}`));
  const reading = deferred<number>();
  version().mockReturnValueOnce(reading.promise);
  const pending = create(true);
  await vi.waitFor(() => expect(version()).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByText("details"));
  expect(screen.getByText("notes")).toBeDefined();
  fireEvent.click(screen.getByText("Back"));
  expect(useCodexStore.getState().selectedEntry).toBeNull();
  panel.unmount();
  reading.resolve(2);
  expect(await pending).toStrictEqual(expected(true));
  expect(native).toHaveBeenCalledOnce();
  expect(list()).toHaveBeenCalledTimes(2); // mount と書込みの投影
  expect(useCodexStore.getState().selectedEntry).toBeNull();
});
