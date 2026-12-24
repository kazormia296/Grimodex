// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import * as audit from "@/features/ai-audit/api";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import * as codexApi from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import * as phaseApi from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { invoke } from "@/lib/tauri";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { seedWritableProject } from "@/test-utils/writableProject";
import { buildInlineAiContextForSend } from "./inlineAiContext";
import { recordLoadedPhaseBodySource } from "./inlineAiPhaseBody";
import { useInlineAiStore } from "./inlineAiStore";
import { useInlineAiDiff } from "./useInlineAiDiff";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: vi.fn(async (input) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: crypto.randomUUID(),
    parentExecutionId: null,
    startedAt: 1,
  })),
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
  recordAiAuditPartials: vi.fn(),
}));

const key = { kind: "codex", id: "entry", phaseId: "P" } as const;
const stream = "send_inline_ai_stream";
const command = {
  id: "continue",
  label: "続ける",
  description: "",
  mode: "insert",
  needsSelection: false,
} as const;
const listeners = new Map<string, (payload: unknown) => void>();
let editor: Editor;
let hook: ReturnType<typeof renderDiff>;
let source: phaseApi.CodexEntryPhase;
let sent: number;
let busy: Promise<void>;

function renderDiff() {
  const projection = {
    keyRef: { current: "phase" },
    readyRef: { current: true },
    documentKeyRef: { current: key },
  };
  return renderHook(() => useInlineAiDiff(editor, null, projection));
}

function setPhases(contentOverride: string | null) {
  usePhaseStore.setState({
    phasesByEntry: {
      entry: [
        source,
        {
          ...source,
          id: "P",
          anchorNodeId: "b",
          contextModeOverride: "always",
          contentOverride,
        },
      ],
    },
  });
}

function hide() {
  source = { ...source, contextModeOverride: "hidden" };
  setPhases("本文");
}

async function generate() {
  const context = await buildInlineAiContextForSend({
    editor,
    documentKey: key,
    projectTitle: "作品",
    sceneTitle: "項目",
    matchedCodexIds: [],
    codexEntries: [],
  });
  await act(() => hook.result.current.generate(command, context));
  expect(useInlineAiStore.getState().status).toBe("diffShown");
  expect(editor.getText()).toContain("生成文");
}

beforeEach(async () => {
  vi.clearAllMocks();
  listeners.clear();
  sent = 0;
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
  usePhaseStore
    .getState()
    .recomputeSceneOrder([
      makeNodeData({ id: "a" }),
      makeNodeData({ id: "b", sortOrder: "a1" }),
    ]);
  source = {
    id: "S",
    entryId: key.id,
    anchorNodeId: "a",
    contextModeOverride: "always",
    contentOverride: "本文",
  } as phaseApi.CodexEntryPhase;
  setPhases(null);
  recordLoadedPhaseBodySource(key, source.id);
  // 開いた段階 P は窓と同じ entryId の保存済みの行で返す。参照元 S はそのまま返す。
  const openedPhase = {
    id: key.phaseId,
    entryId: key.id,
    contextModeOverride: "always",
  } as phaseApi.CodexEntryPhase;
  vi.spyOn(phaseApi, "getPhase").mockImplementation(async (id) => {
    if (id === source.id) return source;
    return id === key.phaseId ? openedPhase : undefined;
  });
  vi.spyOn(codexApi, "getCodexEntry").mockResolvedValue({
    contextMode: "always",
  } as NonNullable<Awaited<ReturnType<typeof codexApi.getCodexEntry>>>);
  vi.stubGlobal("grimodex", {
    shell: "electron",
    listen(event: string, handler: (payload: unknown) => void) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    async invoke(cmd: string, args: { streamId: string }) {
      if (cmd === "busy_mutation") await busy;
      if (cmd === stream) {
        sent++;
        const { streamId } = args;
        listeners.get("inline-ai:stream-chunk")?.({
          streamId,
          delta: "生成文",
          block_type: "text",
        });
        listeners.get("inline-ai:stream-done")?.({
          streamId,
          stop_reason: "end_turn",
        });
      }
      return { ok: true, value: undefined };
    },
  });
  editor = new Editor({ extensions: [StarterKit], content: "<p>本文</p>" });
  hook = renderDiff();
  await generate();
  expect(sent).toBe(1);
  setPhases("本文");
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  hook.unmount();
  editor.destroy();
  useInlineAiStore.getState().reset();
  usePhaseStore.setState(usePhaseStore.getInitialState());
  useCodexStore.setState({ completionTargets: [] });
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function retry() {
  vi.useFakeTimers();
  await act(async () => {
    await hook.result.current.retry();
    await vi.advanceTimersByTimeAsync(50);
  });
  vi.useRealTimers();
}

it.each(["押す前", "監査待ち", "IPC 待ち"])(
  "再試行も最初の参照元を確かめる（%s）",
  async (stage) => {
    let release!: () => void;
    busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending =
      stage === "IPC 待ち"
        ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
        : [];
    if (stage === "監査待ち")
      vi.mocked(audit.markAiAuditDispatched).mockReturnValueOnce(busy);
    if (stage === "押す前") hide();
    try {
      await retry();
      if (stage === "IPC 待ち")
        await vi.waitFor(() =>
          expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
            stream,
          ),
        );
      if (stage === "監査待ち")
        await vi.waitFor(() =>
          expect(audit.markAiAuditDispatched).toHaveBeenCalledOnce(),
        );
      if (stage !== "押す前") {
        expect(sent).toBe(1);
        hide();
      }
    } finally {
      release();
      await Promise.all(pending);
    }
    await vi.waitFor(() =>
      expect(useInlineAiStore.getState().status).not.toBe("generating"),
    );
    const started = stage === "押す前" ? 0 : 1;
    expect({
      sent: sent - 1,
      cancel: vi.mocked(audit.cancelAiAuditExecution).mock.calls.length,
      listeners: listeners.size,
    }).toEqual({ sent: 0, cancel: started, listeners: 0 });
    expect(audit.beginAiAuditExecution).toHaveBeenCalledTimes(started);
    expect(audit.completeAiAuditExecution).not.toHaveBeenCalled();
    expect(audit.failAiAuditExecution).not.toHaveBeenCalled();
    expect(recordAiUsage).not.toHaveBeenCalled();
    expect(useInlineAiStore.getState().status).toBe("idle");
    expect(editor.getText()).toBe("本文");
  },
);

it("保存済みの項目が非表示なら再試行は送らない", async () => {
  vi.spyOn(codexApi, "getCodexEntry").mockResolvedValue({
    contextMode: "hidden",
  } as NonNullable<Awaited<ReturnType<typeof codexApi.getCodexEntry>>>);
  await retry();
  await vi.waitFor(() =>
    expect(useInlineAiStore.getState().status).toBe("idle"),
  );
  expect(sent).toBe(1);
  expect(audit.cancelAiAuditExecution).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
  expect(editor.getText()).toBe("本文");
});

it("公開のままなら再試行は一度だけ送る", async () => {
  await retry();
  await vi.waitFor(() =>
    expect(useInlineAiStore.getState().status).toBe("diffShown"),
  );
  expect(sent).toBe(2);
  expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});

it("保存の後に新しい context で始めた生成は送る", async () => {
  act(() => hook.result.current.reject());
  hide();
  await generate();
  expect(sent).toBe(2);
  expect(audit.cancelAiAuditExecution).not.toHaveBeenCalled();
  expect(listeners.size).toBe(0);
});
