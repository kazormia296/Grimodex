// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useInlineAiDiff } from "./useInlineAiDiff";
import { useInlineAiStore } from "./inlineAiStore";

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Listener>();
const getEntry = vi.hoisted(() => vi.fn());
vi.mock("@/features/codex/api", () => ({ getCodexEntry: getEntry }));
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("@/features/codex/phaseApi", () => ({
  getPhase: async (id: string) =>
    usePhaseStore.getState().phasesByEntry.entry?.find((p) => p.id === id),
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
const order: string[] = [];
const invokeMock = vi.hoisted(() =>
  vi.fn(
    async (
      command: string,
      _args?: unknown,
      guard?: { allow: () => boolean; cancelledValue: unknown },
    ) => {
      if (guard && !guard.allow()) return guard.cancelledValue;
      order.push(`invoke:${command}`);
      if (command === "abort_inline_ai_stream") {
        return {
          abortCommandAcknowledged: true,
          transportTerminationObserved: true,
        };
      }
    },
  ),
);
const beginMock = vi.hoisted(() =>
  vi.fn(async (input: Record<string, unknown>) => {
    order.push("audit:begin");
    return {
      ...input,
      expectedWorkspacePath: "/workspace",
      operationId: input.operationId ?? "operation",
      executionId: "execution",
      parentExecutionId: null,
      startedAt: 1,
    };
  }),
);
const dispatchMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:dispatch");
  }),
);
const completeMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:complete");
  }),
);
const recordPartialMock = vi.hoisted(() =>
  vi.fn(async (_handle: unknown, response: { streamSequence: number }) => {
    order.push(`audit:partial:${response.streamSequence}`);
  }),
);
const failMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:fail");
  }),
);
const cancelMock = vi.hoisted(() =>
  vi.fn(async () => {
    order.push("audit:cancel");
  }),
);

vi.mock("@/lib/tauri", () => ({
  invoke: invokeMock,
  listen: vi.fn(async (event: string, listener: Listener) => {
    listeners.set(event, listener);
    return () => listeners.delete(event);
  }),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: beginMock,
  markAiAuditDispatched: dispatchMock,
  completeAiAuditExecution: completeMock,
  failAiAuditExecution: failMock,
  cancelAiAuditExecution: cancelMock,
  attemptAiAuditPersistenceFailureTerminal: vi.fn(async () => undefined),
  recordAiAuditPartial: recordPartialMock,
  recordAiAuditPartials: vi.fn(
    async (
      handle: unknown,
      partials: Array<{ response: { streamSequence: number } }>,
    ) => {
      for (const partial of partials) {
        await recordPartialMock(handle, partial.response);
      }
    },
  ),
}));

import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { applyPromptVariant } from "@/features/ab-test/abHarness";
import { useCodexStore } from "@/features/codex/codexStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import {
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
} from "./inlineAiPhaseBody";
import { sendInlineAiStream } from "./inlineAiStreaming";
import { generateInlineAi } from "./inlineAiApi";
import { setInlineAiCodexSources } from "./inlineAiBodySources";
import { useTreeStore } from "@/features/tree/treeStore";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import * as transport from "@/features/chat/lazyTransportApi";
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

function prompt(content = "prompt") {
  const message = { role: "user", content };
  setInlineAiCodexSources(message, { summaries: new Map() });
  return [message];
}

function noteContext() {
  return setInlineAiCodexSources(
    { projectTitle: "", sceneTitle: "", sceneText: "本文", codexSummaries: "" },
    { summaries: new Map() },
  );
}

const note = { kind: "tree", id: "note", storage: "database" } as const;
function generateNote(signal?: AbortSignal) {
  useTreeStore.setState({ projectId: "project-1" });
  return generateInlineAi(
    {
      id: "continue",
      label: "Continue",
      description: "",
      mode: "insert",
      needsSelection: false,
    },
    noteContext(),
    vi.fn(),
    signal,
    "ja",
    note,
  );
}

const INLINE_PATHS = [
  "AI audit path: inline_ai_stream",
  "AI audit path: ab_inline",
  "AI audit path: beat_generation",
  "AI audit path: beat_alternative",
  "AI audit path: beats_from_synopsis",
  "AI audit path: synopsis_from_beats",
] as const;

function emitInline(
  channel:
    | "inline-ai:stream-chunk"
    | "inline-ai:stream-done"
    | "inline-ai:stream-error",
  payload: Record<string, unknown>,
  streamId = "execution",
): void {
  listeners.get(channel)?.({ streamId, ...payload });
}

describe("inline stream audit contracts", () => {
  beforeEach(() => {
    listeners.clear();
    order.length = 0;
    vi.clearAllMocks();
    getEntry.mockReset().mockResolvedValue({ contextMode: "always" });
    seedWritableProject();
    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "gpt-5.6",
      },
    });
  });

  afterEach(() => {
    useCodexStore.setState({ completionTargets: [] });
    usePhaseStore.setState({ phasesByEntry: {} });
  });

  const abContext = { projectId: "project-1", pathId: "ab_inline" };
  const phaseKey = { kind: "codex", id: "entry", phaseId: "phase" } as const;
  const callbacks = {
    onTextDelta: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
  };

  function setPhaseMode(contextModeOverride: string) {
    useCodexStore.setState({
      completionTargets: [
        {
          id: phaseKey.id,
          name: "項目",
          type: "character",
          aliases: null,
          excludedAliases: null,
          contextMode: "always",
        },
      ],
    });
    usePhaseStore.setState({
      phasesByEntry: {
        entry: [
          {
            id: "phase",
            entryId: "entry",
            contextModeOverride,
          } as CodexEntryPhase,
        ],
      },
    });
  }

  function phaseMessages() {
    return bindInlineAiPrompt(prompt("Phase body"), phaseKey);
  }

  it("A/B は先行枠の後に hidden にした Phase の本文を次の枠で送らない", async () => {
    setPhaseMode("mentioned");
    const messages = phaseMessages();
    await sendInlineAiStream(
      applyPromptVariant(messages, null),
      abContext,
      callbacks,
    );
    expect(invokeMock).toHaveBeenCalledTimes(1);
    emitInline("inline-ai:stream-done", { stop_reason: "end_turn" });
    await vi.waitFor(() => expect(listeners.size).toBe(0));

    setPhaseMode("hidden");
    await expect(
      sendInlineAiStream(
        applyPromptVariant(messages, "別の案"),
        abContext,
        callbacks,
      ),
    ).rejects.toThrow();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(beginMock).toHaveBeenCalledTimes(1);
  });

  it("先行枠の後に別の窓で項目を非表示にしたら次の枠の監査を取り消す", async () => {
    setPhaseMode("mentioned");
    const messages = phaseMessages();
    await sendInlineAiStream(
      applyPromptVariant(messages, null),
      abContext,
      callbacks,
    );
    emitInline("inline-ai:stream-done", { stop_reason: "end_turn" });
    await vi.waitFor(() => expect(listeners.size).toBe(0));
    getEntry.mockResolvedValue({ contextMode: "hidden" });
    await expect(
      sendInlineAiStream(
        applyPromptVariant(messages, "別の案"),
        abContext,
        callbacks,
      ),
    ).rejects.toBeInstanceOf(InlineAiPhaseBodyBlockedError);
    expect(getEntry).toHaveBeenCalledTimes(2);
    expect(invokeMock).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledOnce();
    expect(cancelMock).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
  });

  it.each(["開始前", "遅延読込中", "監査準備中"])(
    "%sの中止では IPC と使用量記録を行わない",
    async (when) => {
      const controller = new AbortController();
      const load = transport.loadSingleShotTransport;
      const spy = vi.spyOn(transport, "loadSingleShotTransport");
      if (when === "開始前") controller.abort();
      if (when === "遅延読込中")
        spy.mockImplementationOnce(async () => {
          controller.abort();
          return load();
        });
      if (when === "監査準備中")
        dispatchMock.mockImplementationOnce(async () => controller.abort());
      try {
        expect((await generateNote(controller.signal)).stopReason).toBe(
          "stopped",
        );
        await vi.dynamicImportSettled();
        expect(invokeMock).not.toHaveBeenCalled();
        expect(recordAiUsage).not.toHaveBeenCalled();
        expect(listeners.size).toBe(0);
        if (when === "監査準備中") expect(cancelMock).toHaveBeenCalledOnce();
        else expect(beginMock).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each(["ab_inline", "inline_ai_stream"])(
    "%s は送信直前に除外したノートを取り消す",
    async (pathId) => {
      dispatchMock.mockImplementationOnce(async () => {
        getNode.mockResolvedValueOnce({
          nodeType: "note",
          contextMode: "hidden",
        });
      });
      await expect(
        pathId === "inline_ai_stream"
          ? generateNote()
          : sendInlineAiStream(
              bindInlineAiPrompt(prompt("本文"), note),
              abContext,
              callbacks,
            ),
      ).rejects.toThrow();
      expect(recordAiUsage).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(cancelMock).toHaveBeenCalledTimes(1);
      expect(listeners.size).toBe(0);
    },
  );

  it.each(["除外", "中止"])(
    "監査取消しの失敗時も%sの例外を返す",
    async (mode) => {
      const controller = new AbortController();
      const reason = new Error("stop");
      dispatchMock.mockImplementationOnce(async () => {
        if (mode === "中止") controller.abort(reason);
        else
          getNode.mockResolvedValueOnce({
            nodeType: "note",
            contextMode: "hidden",
          });
      });
      const failure = new Error("audit unavailable");
      cancelMock.mockRejectedValueOnce(failure);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const pending = sendInlineAiStream(
          bindInlineAiPrompt(prompt("本文"), note),
          abContext,
          callbacks,
          { signal: controller.signal },
        );
        if (mode === "中止") await expect(pending).rejects.toBe(reason);
        else
          await expect(pending).rejects.toBeInstanceOf(
            InlineAiPhaseBodyBlockedError,
          );
        expect(warn).toHaveBeenCalledWith(expect.any(String), failure);
        expect(callbacks.onError).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
        expect(listeners.size).toBe(0);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("通常生成で監査取消しが失敗しても除外時は待機に戻り再試行しない", async () => {
    seedWritableProject();
    useTreeStore.setState({ projectId: "project-1" });
    const editor = new Editor({
      extensions: [StarterKit],
      content: "<p>本文</p>",
    });
    const projection = {
      keyRef: { current: "note" },
      readyRef: { current: true },
      documentKeyRef: { current: note },
    };
    const { result, unmount } = renderHook(() =>
      useInlineAiDiff(editor, null, projection),
    );
    dispatchMock.mockImplementationOnce(async () => {
      getNode.mockResolvedValueOnce({
        nodeType: "note",
        contextMode: "hidden",
      });
    });
    cancelMock.mockRejectedValueOnce(new Error("audit unavailable"));
    try {
      await act(() =>
        result.current.generate(
          {
            id: "continue",
            label: "Continue",
            description: "",
            mode: "insert",
            needsSelection: false,
          },
          noteContext(),
        ),
      );
      expect(cancelMock).toHaveBeenCalledOnce();
      expect(useInlineAiStore.getState().status).toBe("idle");
      vi.useFakeTimers();
      await act(async () => {
        await result.current.retry();
        await vi.runAllTimersAsync();
      });
      expect(beginMock).toHaveBeenCalledOnce();
      expect(invokeMock).not.toHaveBeenCalled();
      expect(recordAiUsage).not.toHaveBeenCalled();
      expect(editor.getText()).toBe("本文");
    } finally {
      vi.useRealTimers();
      unmount();
      editor.destroy();
      useInlineAiStore.getState().reset();
    }
  });

  it("送信経路の読込中に非公開になった Phase は監査開始前に止める", async () => {
    setPhaseMode("mentioned");
    const pending = sendInlineAiStream(phaseMessages(), abContext, callbacks);
    setPhaseMode("hidden");
    await expect(pending).rejects.toThrow();
    expect(beginMock).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("監査の開始後に hidden にした Phase の本文を IPC に送らない", async () => {
    setPhaseMode("mentioned");
    const messages = phaseMessages();
    dispatchMock.mockImplementationOnce(async () => {
      setPhaseMode("hidden");
    });
    await expect(
      sendInlineAiStream(messages, abContext, callbacks),
    ).rejects.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });

  it("文書との対応を失った A/B プロンプトは IPC に送らない", async () => {
    await expect(
      sendInlineAiStream(
        [{ role: "user", content: "unbound" }],
        abContext,
        callbacks,
      ),
    ).rejects.toThrow();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each(INLINE_PATHS)("%s", async (label) => {
    const pathId = label.slice("AI audit path: ".length);
    const onDone = vi.fn();
    const onTextDelta = vi.fn(() => order.push("ui:text"));
    const cleanup = await sendInlineAiStream(
      bindInlineAiPrompt(prompt(`prompt:${pathId}`), null),
      { projectId: "project-1", pathId, operationId: "operation-inline" },
      {
        onTextDelta,
        onDone,
        onError: vi.fn(),
      },
    );

    expect(order).toEqual([
      "audit:begin",
      "audit:dispatch",
      "invoke:send_inline_ai_stream",
    ]);
    expect(invokeMock).toHaveBeenCalledWith(
      "send_inline_ai_stream",
      expect.objectContaining({
        streamId: "execution",
        auditContext: expect.objectContaining({
          expectedWorkspacePath: "/workspace",
          projectId: "project-1",
          operationId: "operation-inline",
          pathId,
        }),
      }),
      ...(pathId === "ab_inline"
        ? [expect.objectContaining({ allow: expect.any(Function) })]
        : []),
    );
    emitInline("inline-ai:stream-chunk", {
      delta: "answer",
      block_type: "text",
    });
    emitInline("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 3,
      output_tokens: 1,
    });
    emitInline("inline-ai:stream-chunk", {
      delta: "must not escape after terminal snapshot",
      block_type: "text",
    });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(order).toContain("audit:complete");
    expect(onDone).toHaveBeenCalledOnce();
    expect(onTextDelta).toHaveBeenCalledOnce();
    expect(completeMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        response: { text: "answer", thinking: "", stopReason: "end_turn" },
      }),
    );
    expect(recordPartialMock).toHaveBeenCalledWith(expect.anything(), {
      streamSequence: 1,
      blockType: "text",
      delta: "answer",
    });
    expect(order.indexOf("audit:partial:1")).toBeLessThan(
      order.indexOf("ui:text"),
    );
    expect(order.indexOf("ui:text")).toBeLessThan(
      order.indexOf("audit:complete"),
    );
    cleanup();
  });

  it("flushes inline deltas before failure and cleanup terminals", async () => {
    const onTextDelta = vi.fn(() => order.push("ui:text"));
    const onError = vi.fn(() => order.push("ui:error"));
    await sendInlineAiStream(
      prompt(),
      { projectId: "project-1", pathId: "inline_ai_stream" },
      { onTextDelta, onDone: vi.fn(), onError },
    );
    emitInline("inline-ai:stream-chunk", {
      delta: "before error",
      block_type: "text",
    });
    emitInline("inline-ai:stream-error", { message: "failed" });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(order.indexOf("audit:partial:1")).toBeLessThan(
      order.indexOf("ui:text"),
    );
    expect(order.indexOf("ui:text")).toBeLessThan(order.indexOf("audit:fail"));

    listeners.clear();
    order.length = 0;
    vi.clearAllMocks();
    const cleanup = await sendInlineAiStream(
      prompt(),
      { projectId: "project-1", pathId: "inline_ai_stream" },
      { onTextDelta, onDone: vi.fn(), onError },
    );
    emitInline("inline-ai:stream-chunk", {
      delta: "before cleanup",
      block_type: "text",
    });
    cleanup();
    emitInline("inline-ai:stream-chunk", {
      delta: "observed after cleanup",
      block_type: "text",
    });
    expect(cancelMock).not.toHaveBeenCalled();
    emitInline("inline-ai:stream-done", {
      stop_reason: "stopped",
      input_tokens: null,
      output_tokens: null,
    });
    await vi.waitFor(() => expect(cancelMock).toHaveBeenCalledOnce());
    expect(recordPartialMock).toHaveBeenCalledTimes(2);
    expect(order).not.toContain("ui:text");
    expect(order.indexOf("audit:partial:2")).toBeLessThan(
      order.indexOf("audit:cancel"),
    );
    expect(cancelMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          transportAbortRequested: true,
          abortCommandAcknowledged: true,
          transportTerminationObserved: true,
          providerAbortReceiptObserved: false,
        }),
      }),
    );
    expect(cancelMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          providerAbortRequested: expect.anything(),
        }),
      }),
    );
    expect(cancelMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          providerAbortConfirmed: expect.anything(),
        }),
      }),
    );
  });

  it("starts the provider abort immediately even when an earlier partial audit is pending", async () => {
    let releasePartial!: () => void;
    recordPartialMock.mockImplementationOnce(
      async () =>
        new Promise<void>((resolve) => {
          releasePartial = resolve;
        }),
    );
    const cleanup = await sendInlineAiStream(
      bindInlineAiPrompt(prompt(), null),
      abContext,
      { onTextDelta: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
    );
    emitInline("inline-ai:stream-chunk", {
      delta: "pending",
      block_type: "text",
    });
    await vi.waitFor(() => expect(recordPartialMock).toHaveBeenCalledOnce());

    cleanup();

    // This call must happen synchronously from cleanup, before the ordered
    // terminal is allowed to wait for the pending partial persistence.
    expect(invokeMock).toHaveBeenCalledWith("abort_inline_ai_stream", {
      streamId: "execution",
    });
    expect(cancelMock).not.toHaveBeenCalled();
    releasePartial();
    emitInline("inline-ai:stream-done", {
      stop_reason: "stopped",
      input_tokens: null,
      output_tokens: null,
    });
    await vi.waitFor(() => expect(cancelMock).toHaveBeenCalledOnce());
    expect(order.indexOf("invoke:abort_inline_ai_stream")).toBeLessThan(
      order.indexOf("audit:cancel"),
    );
  });

  it("records a rejected local abort command without claiming a provider receipt", async () => {
    const cleanup = await sendInlineAiStream(
      prompt(),
      { projectId: "project-1", pathId: "inline_ai_stream" },
      { onTextDelta: vi.fn(), onDone: vi.fn(), onError: vi.fn() },
    );
    invokeMock.mockRejectedValueOnce(new Error("abort command unavailable"));

    cleanup();
    emitInline("inline-ai:stream-done", {
      stop_reason: "stopped",
      input_tokens: null,
      output_tokens: null,
    });

    await vi.waitFor(() => expect(cancelMock).toHaveBeenCalledOnce());
    expect(cancelMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        metadata: expect.objectContaining({
          transportAbortRequested: true,
          abortCommandAcknowledged: false,
          transportTerminationObserved: true,
          providerAbortReceiptObserved: false,
        }),
      }),
    );
  });

  it("fails closed before exposing an inline delta when partial persistence fails", async () => {
    recordPartialMock.mockRejectedValueOnce(new Error("ledger unavailable"));
    const onTextDelta = vi.fn();
    const onError = vi.fn();
    await sendInlineAiStream(
      prompt(),
      { projectId: "project-1", pathId: "inline_ai_stream" },
      { onTextDelta, onDone: vi.fn(), onError },
    );
    emitInline("inline-ai:stream-chunk", {
      delta: "must stay hidden",
      block_type: "text",
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(onTextDelta).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("abort_inline_ai_stream", {
      streamId: "execution",
    });
  });
});
