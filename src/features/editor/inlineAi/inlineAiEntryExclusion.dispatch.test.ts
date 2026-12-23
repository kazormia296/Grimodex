// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { createInlineAbDispatcher } from "@/features/ab-test/abDispatchers";
import * as audit from "@/features/ai-audit/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import * as api from "@/features/codex/api";
import * as phaseApi from "@/features/codex/phaseApi";
import { useCodexStore } from "@/features/codex/codexStore";
import { CodexVersionConflictError } from "@/features/codex/occ";
import { isEntryExclusionPending } from "@/features/codex/entryExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { generateInlineAi } from "./inlineAiApi";
import { setInlineAiCodexSources } from "./inlineAiBodySources";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
} from "./inlineAiPhaseBody";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/codex/api", { spy: true });
vi.mock("@/features/codex/phaseApi", { spy: true });
vi.mock("@/features/codex/typeApi", () => ({ listCodexTypes: async () => [] }));
vi.mock("@/features/codex/codexStickyKeys", () => ({
  codexStickyKeys: () => [],
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({
    capture: vi.fn(),
    restore: vi.fn(),
    captured: () => [],
  }),
}));
vi.mock("@/features/trash-bin/codexPhaseSnapshot", () => ({
  readCodexPhasesForTrash: async () => [],
}));
vi.mock("@/features/trash-bin/captureHooks", () => ({
  captureCodexDeletion: vi.fn(),
  cancelPendingTrash: vi.fn(),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: "execution",
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

const store = useCodexStore.getState;
const history = useGlobalHistoryStore.getState;
const stream = "send_inline_ai_stream";
const hidden = { contextMode: "hidden" };
const visible = { contextMode: "always" };
const mark = vi.mocked(audit.markAiAuditDispatched);
const sent = vi.fn();
const listeners = new Map<string, (payload: unknown) => void>();
let busy: Promise<void>;
let entry: api.CodexEntryWriteResult;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

// 段階の読み直し（streaming の送出前の読み）は、保存の前の行を DB から受け取る。
// 試験はその行を返す。項目の保存が進行中でも、段階の行は変わらない。
function persistedPhase(): phaseApi.CodexEntryPhase {
  return {
    id: "P",
    entryId: entry.id,
    anchorNodeId: "P",
    label: "P",
    contextModeOverride: "always",
    contentOverride: "本文",
    summaryOverride: null,
    version: 1,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // 前の試験で消費されなかった once の値（監査・保存の順を決める）を次の試験へ残さない。
  mark.mockReset();
  vi.mocked(api.createCodexEntry).mockReset();
  vi.mocked(api.updateCodexEntry).mockReset();
  vi.mocked(api.deleteCodexEntry).mockReset();
  vi.mocked(api.listCodexEntries).mockReset();
  vi.mocked(api.listCodexMatchTargets).mockReset();
  listeners.clear();
  publishCurrentProjectId("project");
  seedWritableProject();
  useTreeStore.setState({ projectId: "project" });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "gpt-5.6",
    },
  });
  entry = {
    id: crypto.randomUUID(),
    projectId: "project",
    name: "項目",
    type: "character",
    ...visible,
    parentId: null,
    summary: "概要",
    content: "{}",
    icon: null,
    aliases: null,
    excludedAliases: null,
    readings: null,
    tagsCache: null,
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    version: 1,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    __writeReceipt: {
      changeEventUid: "event",
      maintenanceTransactionId: "transaction",
      undoJournalId: "journal",
    },
  };
  vi.mocked(api.getCodexEntry)
    .mockReset()
    .mockImplementation(async () => entry);
  vi.mocked(api.listCodexEntries).mockImplementation(async () => [entry]);
  vi.mocked(api.listCodexMatchTargets).mockImplementation(async () => [entry]);
  vi.mocked(api.createCodexEntry).mockImplementation(
    async ({ id }) => (entry = { ...entry, id }),
  );
  vi.mocked(api.updateCodexEntry).mockImplementation(
    async (_, __, patch) =>
      (entry = { ...entry, ...patch, version: entry.version + 1 }),
  );
  vi.mocked(api.deleteCodexEntry).mockResolvedValue(entry.__writeReceipt);
  vi.mocked(phaseApi.getPhase).mockImplementation(async (id) =>
    id === "P" ? persistedPhase() : undefined,
  );
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    async invoke(command: string, args: { streamId: string }) {
      if (command === "busy_mutation") await busy;
      if (command === stream) {
        sent();
        listeners.get("inline-ai:stream-done")?.({
          streamId: args.streamId,
          stop_reason: "end_turn",
        });
      }
      return { ok: true, value: undefined };
    },
  });
});

afterEach(() => {
  history().clear();
  store().resetForProject();
  usePhaseStore.setState(usePhaseStore.getInitialState());
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  // clearAllMocks は once の実装を消さない。未消費の once を次の件へ渡さないよう、ここで落とす。
  mark.mockReset();
  vi.mocked(api.updateCodexEntry).mockReset();
  vi.mocked(api.deleteCodexEntry).mockReset();
  vi.mocked(api.listCodexEntries).mockReset();
  vi.mocked(api.listCodexMatchTargets).mockReset();
  vi.restoreAllMocks();
});

function start(path: string, view: string, signal?: AbortSignal) {
  const key = {
    kind: "codex" as const,
    id: entry.id,
    phaseId: view === "本体" ? null : "P",
  };
  usePhaseStore.setState({
    phasesByEntry: {
      [entry.id]: [
        {
          id: "P",
          entryId: entry.id,
          anchorNodeId: "P",
          label: "P",
          contextModeOverride: "always",
          contentOverride: "本文",
          summaryOverride: null,
          version: 1,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      ],
    },
  });
  if (path === "生成")
    return generateInlineAi(
      {
        id: "continue",
        label: "続ける",
        description: "",
        mode: "insert",
        needsSelection: false,
      },
      setInlineAiCodexSources(
        {
          projectTitle: "作品",
          sceneTitle: "項目",
          sceneText: "本文",
          codexSummaries: "",
        },
        { summaries: new Map() },
      ),
      vi.fn(),
      signal,
      "ja",
      key,
    );
  const message = { role: "user", content: "本文" };
  setInlineAiCodexSources(message, { summaries: new Map() });
  return createInlineAbDispatcher("project")(
    bindInlineAiPrompt([message], key),
    {},
    {
      operationId: "operation",
      projectId: "project",
      expectedWorkspacePath: "/test.gdx",
      slotIndex: 0,
      configFingerprint: "slot",
    },
  );
}

it.each(
  ["生成", "比較"].flatMap((path) =>
    ["本体", "公開の段階"].flatMap((view) =>
      ["別の窓で非表示", "読取失敗", "行なし", "不明な値", "公開"].map(
        (mode) => [path, view, mode],
      ),
    ),
  ),
)(
  "送る直前に項目の公開設定を確かめる（%s・%s・%s）",
  async (path, view, mode) => {
    useCodexStore.setState({ entries: [entry], completionTargets: [entry] });
    mark.mockImplementationOnce(async () => {
      if (mode === "別の窓で非表示") entry = { ...entry, ...hidden };
      if (mode === "不明な値") entry = { ...entry, contextMode: "unknown" };
      if (mode === "行なし")
        vi.mocked(api.getCodexEntry).mockResolvedValueOnce(undefined);
      if (mode === "読取失敗")
        vi.mocked(api.getCodexEntry).mockRejectedValueOnce(new Error(mode));
    });
    const result = await start(path, view).catch((error: unknown) => error);
    expect(store().entries[0]).toMatchObject(visible);
    expect(store().completionTargets[0]).toMatchObject(visible);
    if (mode === "公開") {
      expect(sent).toHaveBeenCalledOnce();
      expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    } else {
      expect(sent).not.toHaveBeenCalled();
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        {
          reason: "inline-ai-phase-body-blocked",
          metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
        },
      );
      expect(recordAiUsage).not.toHaveBeenCalled();
      if (path === "生成")
        expect(result).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
      else expect(result).toMatchObject({ ok: false });
    }
    expect(api.getCodexEntry).toHaveBeenCalledExactlyOnceWith(
      "project",
      entry.id,
    );
    expect(listeners.size).toBe(0);
  },
);

it.each(
  ["本体", "公開の段階"].flatMap((view) => [
    [view, "生成", "中止"],
    [view, "生成", "非表示"],
    [view, "比較", "非表示"],
  ]),
)(
  "項目の読み直し中に送信を止める（%s・%s・%s）",
  async (view, path, change) => {
    useCodexStore.setState({ entries: [entry], completionTargets: [entry] });
    const controller = new AbortController();
    vi.mocked(api.getCodexEntry).mockImplementationOnce(async () => {
      await Promise.resolve();
      if (change === "中止") controller.abort();
      else
        useCodexStore.setState({
          completionTargets: [{ ...entry, ...hidden }],
        });
      return entry;
    });
    const result = await start(path, view, controller.signal).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() =>
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce(),
    );
    expect(sent).not.toHaveBeenCalled();
    if (change === "中止")
      expect(result).toMatchObject({ stopReason: "stopped" });
    else if (path === "比較") expect(result).toMatchObject({ ok: false });
    else expect(result).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
    expect(listeners.size).toBe(0);
    expect(recordAiUsage).not.toHaveBeenCalled();
  },
);

async function prepare(route: string) {
  if (route === "公開の取り消し") entry = { ...entry, ...hidden };
  useCodexStore.setState({ entries: [entry], completionTargets: [entry] });
  switch (route) {
    case "公開の取り消し":
      await store().update(entry.id, visible);
      return history().undo;
    case "非表示のやり直し":
      await store().update(entry.id, hidden);
      await history().undo();
      return history().redo;
    case "削除のやり直し":
    case "削除のやり直し後の読込み":
      await store().remove(entry.id);
      await history().undo();
      return history().redo;
    case "作成の取り消し":
      await store().create({ name: entry.name, type: entry.type });
      return history().undo;
    case "削除":
    case "削除後の読込み":
      return () => store().remove(entry.id);
    default:
      return () =>
        store().update(entry.id, route === "公開" ? visible : hidden);
  }
}

async function dispatch(
  route: string,
  path = "生成",
  stage = "IPC 待ち",
  view = "本体",
  conflict = false,
) {
  const save = await prepare(route);
  const entered = gate();
  const write = gate();
  const wait = async () => {
    entered.open();
    await write.wait;
    if (conflict) throw new CodexVersionConflictError(entry.id);
  };
  if (route.endsWith("後の読込み")) {
    vi.mocked(api.listCodexEntries).mockImplementationOnce(async () => {
      await wait();
      return [];
    });
    vi.mocked(api.listCodexMatchTargets).mockResolvedValueOnce([]);
  } else if (route.startsWith("削除") || route === "作成の取り消し") {
    vi.mocked(api.deleteCodexEntry).mockImplementationOnce(async () => {
      await wait();
      return entry.__writeReceipt;
    });
  } else {
    vi.mocked(api.updateCodexEntry).mockImplementationOnce(
      async (_, __, patch) => {
        await wait();
        return { ...entry, ...patch, version: entry.version + 1 };
      },
    );
  }
  const queue = gate();
  busy = queue.wait;
  const ipc = stage === "IPC 待ち";
  const pending = ipc
    ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
    : [];
  const auditGate = gate();
  mark.mockReturnValueOnce(auditGate.wait);
  const result = start(path, view).catch((error: unknown) => error);
  let saving: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce());
    if (ipc) {
      auditGate.open();
      await vi.waitFor(() =>
        expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
          stream,
        ),
      );
    }
    expect(sent).not.toHaveBeenCalled();
    saving = save();
    await entered.wait;
    if (conflict) {
      write.open();
      await saving;
    }
    auditGate.open();
    queue.open();
    const outcome = await result;
    if (conflict || route === "公開") {
      expect(sent).toHaveBeenCalledOnce();
      expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    } else {
      expect(sent).not.toHaveBeenCalled();
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
      expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
      expect(recordAiUsage).not.toHaveBeenCalled();
      if (path === "生成")
        expect(outcome).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
      else expect(outcome).toMatchObject({ ok: false });
    }
    expect(listeners.size).toBe(0);
  } finally {
    write.open();
    auditGate.open();
    queue.open();
    await Promise.all([...pending, saving, result]);
  }
  expect(isEntryExclusionPending(entry.id)).toBe(false);
}

it.each(
  ["生成", "比較"].flatMap((path) =>
    ["監査待ち", "IPC 待ち"].flatMap((stage) =>
      ["本体", "Phase"].map((view) => [path, stage, view]),
    ),
  ),
)("項目の設定を保存する間は送らない（%s・%s・%s）", (path, stage, view) =>
  dispatch("非表示", path, stage, view),
);
it.each([
  "公開の取り消し",
  "非表示のやり直し",
  "削除",
  "削除後の読込み",
  "削除のやり直し",
  "削除のやり直し後の読込み",
  "作成の取り消し",
])("項目の設定と一覧を変える保存の間は送らない（%s）", (route) =>
  dispatch(route),
);
it.each(["非表示", "削除"])(
  "保存が失敗で終わった後なら一度だけ送る（%s）",
  (route) => dispatch(route, "生成", "IPC 待ち", "本体", true),
);
it("公開への変更の間は一度だけ送る", () => dispatch("公開"));

it("照合行を読んだ後に別の窓で非表示になった選択行は送らない", async () => {
  useCodexStore.setState({
    entries: [entry],
    completionTargets: [entry],
    selectedEntry: entry,
  });
  const saved = gate();
  const response = gate();
  vi.mocked(api.updateCodexEntry).mockImplementationOnce(async () => {
    entry = { ...entry, name: "新名称", version: 2 };
    saved.open();
    await response.wait;
    return entry;
  });
  const rename = store().update(entry.id, { name: "新名称" });
  await saved.wait;
  await store().loadEntries();
  vi.mocked(api.listCodexEntries).mockResolvedValueOnce([]);
  vi.mocked(api.getCodexEntry).mockImplementationOnce(async () => {
    entry = { ...entry, ...hidden, version: 3 };
    return entry;
  });
  response.open();
  await rename;
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toEqual(entry);
  const result = await start("生成", "本体").catch((error: unknown) => error);
  expect(sent).not.toHaveBeenCalled();
  expect(result).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
  expect(store().completionTargets[0]).toMatchObject(hidden);
});
