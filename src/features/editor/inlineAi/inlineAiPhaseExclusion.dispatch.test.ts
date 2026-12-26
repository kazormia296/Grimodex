// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as audit from "@/features/ai-audit/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useCodexStore } from "@/features/codex/codexStore";
import * as api from "@/features/codex/phaseApi";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { isPhaseExclusionPending } from "@/features/codex/phaseExclusion";
import { PhaseVersionConflictError } from "@/features/codex/phaseOcc";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { generateInlineAi } from "./inlineAiApi";
import { setInlineAiCodexSources } from "./inlineAiBodySources";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
  recordLoadedPhaseBodySource,
} from "./inlineAiPhaseBody";
import { sendInlineAiStream } from "./inlineAiStreaming";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/codex/api", () => ({
  getCodexEntry: async () => ({ contextMode: "always" }),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture: vi.fn(), restore: vi.fn() }),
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

const store = usePhaseStore.getState;
const history = useGlobalHistoryStore.getState;
const key = { kind: "codex", id: "entry", phaseId: "P" } as const;
const stream = "send_inline_ai_stream";
const hidden = { contextModeOverride: "hidden" };
const visible = { contextModeOverride: "always" };
const mark = vi.mocked(audit.markAiAuditDispatched);
const sent = vi.fn();
const listeners = new Map<string, (payload: unknown) => void>();
let busy: Promise<void>;

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function phase(id: string): api.CodexEntryPhase {
  return {
    id,
    entryId: key.id,
    anchorNodeId: id,
    label: id,
    ...visible,
    contentOverride: "本文",
    summaryOverride: null,
    version: 0,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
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
  useCodexStore.setState({
    completionTargets: [
      {
        id: key.id,
        name: "項目",
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode: "always",
      },
    ],
  });
  store().resetForProject();
  store().recomputeSceneOrder(
    ["S", "P"].map((id, n) => makeNodeData({ id, sortOrder: `a${n}` })),
  );
  recordLoadedPhaseBodySource(key, "S");
  vi.spyOn(api, "getPhase").mockImplementation(async (id) => phase(id));
  vi.spyOn(api, "createPhase").mockResolvedValue(
    attachNativeMutationMetadata(phase("S"), {
      maintenanceTransactionId: "phase-create",
    }),
  );
  vi.spyOn(api, "deletePhase").mockResolvedValue(true);
  vi.spyOn(api, "deletePhaseWithReceipt").mockResolvedValue({
    deleted: true,
    maintenanceTransactionId: "phase-delete",
  });
  vi.spyOn(api, "updatePhase").mockImplementation(async (id, patch, opts) =>
    attachNativeMutationMetadata(
      {
        ...phase(id),
        ...patch,
        version: opts.baseVersion + 1,
      },
      { maintenanceTransactionId: "phase-update" },
    ),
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
  useCodexStore.setState({ completionTargets: [] });
  usePhaseStore.setState(usePhaseStore.getInitialState());
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function start(path: string) {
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
      undefined,
      "ja",
      key,
    );
  return new Promise<void>((resolve, reject) => {
    const message = { role: "user", content: "本文" };
    setInlineAiCodexSources(message, { summaries: new Map() });
    void sendInlineAiStream(
      bindInlineAiPrompt([message], key),
      { projectId: "project", pathId: "ab_inline" },
      {
        onTextDelta: vi.fn(),
        onDone: () => resolve(),
        onError: (_, cause) => reject(cause),
      },
    ).catch(reject);
  });
}

async function prepare(route: string, view: string) {
  const target = view === "自身" ? "P" : "S";
  const p = { ...phase("P"), contentOverride: view === "自身" ? "本文" : null };
  const s = phase("S");
  if (route === "公開の取り消し") Object.assign(s, hidden);
  usePhaseStore.setState({
    phasesByEntry: { entry: route === "作成の取り消し" ? [p] : [s, p] },
  });
  switch (route) {
    case "公開の取り消し":
      await store().updatePhase(target, visible);
      return history().undo;
    case "非表示のやり直し":
      await store().updatePhase(target, hidden);
      await history().undo();
      return history().redo;
    case "削除":
      return () => store().deletePhase(target);
    case "作成の取り消し":
      await store().createPhase({
        entryId: key.id,
        label: "S",
        contentOverride: "本文",
      });
      return history().undo;
    case "削除のやり直し":
      await store().deletePhase(target);
      await history().undo();
      return history().redo;
    case "一括更新":
      return () =>
        store().patchPhaseAggregate({
          phaseId: target,
          contextMode: "hidden",
          baseVersion: 0,
          detailOverrides: [],
        });
    default:
      return () =>
        store().updatePhase(target, {
          contextModeOverride:
            route === "公開"
              ? "always"
              : route === "不明な値"
                ? "unknown"
                : "hidden",
        });
  }
}

async function dispatch(
  route: string,
  path = "生成",
  stage = "IPC 待ち",
  view = "継承",
) {
  const save = await prepare(route, view);
  const entered = gate();
  const write = gate();
  const wait = () => {
    entered.open();
    return write.wait;
  };
  vi.mocked(api.updatePhase).mockImplementationOnce(async (id, patch) => {
    await wait();
    if (route === "競合") throw new PhaseVersionConflictError(id);
    return { ...phase(id), ...patch, version: 3 };
  });
  vi.mocked(api.createPhase).mockImplementationOnce(async (data) => {
    await wait();
    return attachNativeMutationMetadata(
      { ...phase(data.id), ...data, version: 3 },
      { maintenanceTransactionId: "phase-create" },
    );
  });
  vi.mocked(api.deletePhase).mockImplementationOnce(async () => {
    await wait();
    return true;
  });
  vi.mocked(api.deletePhaseWithReceipt).mockImplementationOnce(async () => {
    await wait();
    return { deleted: true, maintenanceTransactionId: "phase-delete" };
  });
  vi.spyOn(api, "patchPhaseAggregate").mockImplementation(async () => {
    await wait();
    return { phase: { ...phase("S"), ...hidden }, overrides: [] };
  });
  const queue = gate();
  busy = queue.wait;
  const ipc = stage === "IPC 待ち";
  const pending = ipc
    ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
    : [];
  const auditGate = gate();
  mark.mockReturnValueOnce(auditGate.wait);
  const result = start(path).catch((error: unknown) => error);
  let saving: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce(), {
      timeout: 5000,
    });
    if (view === "控え") {
      const entry = store().phasesByEntry.entry.map((p) =>
        p.id === "P" ? phase("P") : p,
      );
      usePhaseStore.setState({ phasesByEntry: { entry } });
    }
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
    if (route === "競合") {
      write.open();
      await saving;
    }
    auditGate.open();
    queue.open();
    const outcome = await result;
    if (view !== "自身") expect(api.getPhase).toHaveBeenCalledWith("S");
    if (route === "競合" || route === "公開") {
      expect(sent).toHaveBeenCalledOnce();
      expect(audit.completeAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
    } else {
      expect(sent).not.toHaveBeenCalled();
      expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce();
      expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
      expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
      expect(recordAiUsage).not.toHaveBeenCalled();
      expect(outcome).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
    }
    expect(listeners.size).toBe(0);
  } finally {
    write.open();
    auditGate.open();
    queue.open();
    await Promise.all([...pending, saving, result]);
  }
  expect(isPhaseExclusionPending(view === "自身" ? "P" : "S")).toBe(false);
}

it.each(
  ["生成", "比較"].flatMap((path) =>
    ["監査待ち", "IPC 待ち"].flatMap((stage) =>
      ["自身", "継承", "控え"].map((view) => [path, stage, view]),
    ),
  ),
)("非表示にする保存の間は送らない（%s・%s・%s）", (path, stage, view) =>
  dispatch("非表示", path, stage, view),
);

it.each([
  "不明な値",
  "公開の取り消し",
  "非表示のやり直し",
  "削除",
  "作成の取り消し",
  "削除のやり直し",
  "一括更新",
])("Phase を外す保存の間は送らない（%s）", (route) => dispatch(route));
it("保存が失敗で終わった後なら一度だけ送る", () => dispatch("競合"));
it("公開への変更の間は一度だけ送る", () => dispatch("公開"));
