// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";

type ListenHandler = (payload: unknown) => void;
const listeners = new Map<string, ListenHandler>();
const invokeMock = vi.fn();
const beforeBridgeMock = vi.fn();
const auditMocks = vi.hoisted(() => ({
  begin: vi.fn(async (input: Record<string, unknown>) => ({
    ...input,
    expectedWorkspacePath: "/workspace/test.gdx",
    operationId: "operation-test",
    executionId: "execution-test",
    parentExecutionId: null,
    startedAt: 1,
  })),
  dispatched: vi.fn(async () => undefined),
  complete: vi.fn(async () => undefined),
  fail: vi.fn(async () => undefined),
  cancel: vi.fn(async () => undefined),
  partials: vi.fn(async () => undefined),
  recovery: vi.fn(async () => undefined),
}));

vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: auditMocks.begin,
  markAiAuditDispatched: auditMocks.dispatched,
  completeAiAuditExecution: auditMocks.complete,
  failAiAuditExecution: auditMocks.fail,
  cancelAiAuditExecution: auditMocks.cancel,
  recordAiAuditPartials: auditMocks.partials,
  attemptAiAuditPersistenceFailureTerminal: auditMocks.recovery,
}));

vi.mock("@/lib/tauri", () => ({
  invoke: async (
    command: string,
    args: unknown,
    guard?: { allow: () => boolean; cancelledValue: unknown },
  ) => {
    beforeBridgeMock(command);
    if (guard && !guard.allow()) return guard.cancelledValue;
    return invokeMock(command, args);
  },
  listen: vi.fn(async (eventName: string, handler: ListenHandler) => {
    listeners.set(eventName, handler);
    return () => {
      if (listeners.get(eventName) === handler) listeners.delete(eventName);
    };
  }),
}));

const createMock = vi.fn();
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: {
    getState: () => ({ create: createMock }),
  },
}));

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
}));

import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useCodexStore } from "@/features/codex/codexStore";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorContent } from "@tiptap/react";
import { createElement } from "react";
import { SceneBeatEditorContextProvider } from "./SceneBeatEditorContext";
import { generateBeatAlternative } from "./generateBeatAlternative";
import { seedWritableProject } from "@/test-utils/writableProject";

function emit(event: string, payload: unknown) {
  listeners.get(event)?.({
    streamId: "execution-test",
    ...(payload as Record<string, unknown>),
  });
}

async function waitForStreamDispatch() {
  // A single timer turn is not enough to guarantee that a dynamic import has
  // evaluated under full-suite load. The invoke is the real provider start
  // boundary and must only occur after all stream listeners exist.
  await vi.waitFor(() =>
    expect(
      invokeMock.mock.calls.some(
        ([command]) => command === "send_inline_ai_stream",
      ),
    ).toBe(true),
  );
  expect(listeners.has("inline-ai:stream-chunk")).toBe(true);
  expect(listeners.has("inline-ai:stream-done")).toBe(true);
  expect(listeners.has("inline-ai:stream-error")).toBe(true);
}

function createEditorWithBeat(
  beatId: string,
  instructions = "主人公が決断する",
) {
  const editor = new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark,
      SceneBeatNode,
      GeneratedProseBlockNode,
    ],
    content: "<p>冒頭文。</p>",
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: beatId, beatType: "free", pov: null, collapsed: false },
      content: [{ type: "text", text: instructions }],
    })
    .run();
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: "paragraph",
  });
  return editor;
}

describe("generateBeatAlternative", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listeners.clear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    createMock.mockReset();
    createMock.mockResolvedValue({ id: "s1", title: "test" });

    useTreeStore.setState({
      projectId: "p1",
      nodes: [
        {
          id: "scene-1",
          projectId: "p1",
          parentId: null,
          nodeType: "scene",
          title: "第1話",
          synopsis: null,

          intent: null,
          sortOrder: "a0",
          storyTimeOrder: null,
          storyTimeLabel: null,
          povCharacterId: null,
          locationId: null,
          status: null,
          createdAt: "2026-01-01",

          charCount: 0,
          updatedAt: "2026-01-01",
        },
      ],
    });
    useWorkspaceStore.setState({
      activeWorkspaceName: "テスト作品",
      activeWorkspacePath: "/workspace/test.gdx",
      workspaceSwitchInProgress: false,
    });
    useCodexStore.setState({ entries: [] });
    setBaseMode("always");
    usePhaseStore.setState({ phasesByEntry: {} });
    useAiSettingsStore.setState({ settings: null });
    seedWritableProject();
  });

  const phaseDocument = {
    kind: "codex",
    id: "entry",
    phaseId: "phase",
  } as const;
  const phaseContext = { sceneId: "entry", documentKey: phaseDocument };

  function setBaseMode(contextMode: string) {
    const target = {
      id: phaseDocument.id,
      name: "項目",
      type: "character",
      aliases: null,
      excludedAliases: null,
      contextMode,
    };
    useCodexStore.setState({ completionTargets: [target] });
  }

  function setPhaseMode(contextModeOverride: string) {
    usePhaseStore.setState({
      phasesByEntry: {
        entry: [{ id: "phase", contextModeOverride } as CodexEntryPhase],
      },
    });
  }

  function renderPhaseBeat() {
    useAiSettingsStore.setState({
      settings: { ...DEFAULT_AI_SETTINGS, model: "test-model" },
      hasApiKey: true,
    });
    const editor = createEditorWithBeat("b1");
    const view = render(
      createElement(
        SceneBeatEditorContextProvider,
        { value: phaseContext },
        createElement(EditorContent, { editor }),
      ),
    );
    return () => {
      view.unmount();
      editor.destroy();
    };
  }

  it.each([
    ["Phase が hidden", "hidden", "inlineAi.phaseBodyHidden"],
    [
      "Phase の露出モードが不明",
      "unknown",
      "inlineAi.phaseVisibilityUnavailable",
    ],
    ["Phase が未ロード", undefined, "inlineAi.phaseVisibilityUnavailable"],
    [
      "基本設定が hidden で Phase が公開",
      "mentioned",
      "inlineAi.entryBodyHidden",
      "hidden",
    ],
  ])(
    "%s のときはビート生成でプロバイダーを呼び出さない",
    async (_label, phaseMode, key, baseMode?: string) => {
      if (baseMode !== undefined) setBaseMode(baseMode);
      if (phaseMode !== undefined) setPhaseMode(phaseMode);
      const notify = vi.spyOn(toast, "info");
      const dispose = renderPhaseBeat();
      try {
        const button = (await screen.findByTestId(
          "beat-generate-btn",
        )) as HTMLButtonElement;
        expect(button.disabled).toBe(false);
        fireEvent.click(button);
        await waitFor(() =>
          expect(
            notify.mock.calls.length + invokeMock.mock.calls.length,
          ).toBeGreaterThan(0),
        );
        expect(notify).toHaveBeenCalledWith(i18next.t(key), { id: key });
        expect(auditMocks.begin).not.toHaveBeenCalled();
        expect(invokeMock).not.toHaveBeenCalled();
      } finally {
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        dispose();
        notify.mockRestore();
      }
    },
  );

  it.each(["regenerate", "generate-alternative"])(
    "Phase のビート %s は監査開始後に hidden になると IPC を止める",
    async (action) => {
      setPhaseMode("mentioned");
      auditMocks.dispatched.mockImplementationOnce(async () => {
        setPhaseMode("hidden");
      });
      const notify = vi.spyOn(toast, "info");
      const dispose = renderPhaseBeat();
      try {
        fireEvent.click(await screen.findByTestId("beat-menu-btn"));
        fireEvent.click(await screen.findByTestId(`beat-menu-${action}`));
        await waitFor(() =>
          expect(
            auditMocks.cancel.mock.calls.length + invokeMock.mock.calls.length,
          ).toBeGreaterThan(0),
        );
        expect(auditMocks.dispatched).toHaveBeenCalledOnce();
        expect(invokeMock).not.toHaveBeenCalled();
        expect(auditMocks.cancel).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            metadata: {
              phase: "before-ipc-dispatch",
              providerDispatched: false,
            },
          }),
        );
        expect(notify).toHaveBeenCalledWith(
          i18next.t("inlineAi.phaseBodyHidden"),
          { id: "inlineAi.phaseBodyHidden" },
        );
        expect(listeners.size).toBe(0);
        expect(createMock).not.toHaveBeenCalled();
      } finally {
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        dispose();
        notify.mockRestore();
      }
    },
  );

  it("公開 Phase の別案は編集中の本文を IPC に送る", async () => {
    setPhaseMode("mentioned");
    const dispose = renderPhaseBeat();
    try {
      fireEvent.click(await screen.findByTestId("beat-menu-btn"));
      fireEvent.click(
        await screen.findByTestId("beat-menu-generate-alternative"),
      );
      await waitForStreamDispatch();
      expect(invokeMock).toHaveBeenCalledWith(
        "send_inline_ai_stream",
        expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              content: expect.stringContaining("冒頭文。"),
            }),
          ]),
        }),
      );
      emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      await vi.waitFor(() => expect(createMock).toHaveBeenCalledOnce());
    } finally {
      dispose();
    }
  });

  it("Phase のビート別案は IPC 待ちの間に hidden になると送らない", async () => {
    setPhaseMode("mentioned");
    beforeBridgeMock.mockImplementationOnce(() => setPhaseMode("hidden"));
    const dispose = renderPhaseBeat();
    try {
      fireEvent.click(await screen.findByTestId("beat-menu-btn"));
      fireEvent.click(
        await screen.findByTestId("beat-menu-generate-alternative"),
      );
      await waitFor(() =>
        expect(
          auditMocks.cancel.mock.calls.length + invokeMock.mock.calls.length,
        ).toBeGreaterThan(0),
      );
      expect(invokeMock).not.toHaveBeenCalled();
      expect(auditMocks.cancel).toHaveBeenCalledOnce();
      expect(listeners.size).toBe(0);
    } finally {
      emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      dispose();
    }
  });

  it("ストリーム完了後に snippetStore.create が呼ばれる", async () => {
    const editor = createEditorWithBeat("b1");
    const onDone = vi.fn();

    const promise = generateBeatAlternative(editor, "b1", "scene-1", {
      onDone,
    });

    await waitForStreamDispatch();

    emit("inline-ai:stream-chunk", {
      delta: "代替案テキスト",
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(createMock).toHaveBeenCalledOnce();
    const callArg = createMock.mock.calls[0][0] as {
      content: string;
      sceneId: string;
      contentSource: string;
    };
    expect(callArg.content).toContain("代替案テキスト");
    expect(callArg.sceneId).toBe("scene-1");
    expect(callArg.contentSource).toBe("ai");
    expect(onDone).toHaveBeenCalledOnce();
    editor.destroy();
  });

  it("snippet のタイトルは生成テキストの先頭から作られる", async () => {
    const editor = createEditorWithBeat("b1", "決断シーン");

    const promise = generateBeatAlternative(editor, "b1", "scene-1");
    await waitForStreamDispatch();

    const longText =
      "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめも";
    emit("inline-ai:stream-chunk", {
      delta: longText,
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    const title = (createMock.mock.calls[0][0] as { title: string }).title;
    expect(title.length).toBeLessThanOrEqual(43); // 40 chars + "..."
    editor.destroy();
  });

  it("エラー時は snippetStore.create が呼ばれず onError が呼ばれる", async () => {
    const editor = createEditorWithBeat("b1");
    const onError = vi.fn();

    const promise = generateBeatAlternative(editor, "b1", "scene-1", {
      onError,
    });
    await waitForStreamDispatch();

    emit("inline-ai:stream-error", { message: "API error" });

    await promise;

    expect(createMock).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("API error");
    editor.destroy();
  });

  it("beat のモデル属性(provider/variant/endpoint)を send_inline_ai_stream に渡す", async () => {
    const editor = new Editor({
      extensions: [
        StarterKit,
        AuthorshipMark,
        SceneBeatNode,
        GeneratedProseBlockNode,
      ],
      content: "<p>冒頭文。</p>",
    });
    editor
      .chain()
      .focus("end")
      .insertContent({
        type: "sceneBeat",
        attrs: {
          id: "b1",
          beatType: "free",
          pov: null,
          collapsed: false,
          // 別プロバイダ(OpenAI)のモデルを beat に固定。endpoint override は
          // openai-compatible 専用で、他プロバイダとの組み合わせは
          // resolveChatAuditRoute が fail-closed に拒否する契約のため null。
          model: "gpt-4o",
          modelProvider: "openai-compatible",
          modelVariant: "v1",
          modelEndpointId: null,
        },
        content: [{ type: "text", text: "主人公が決断する" }],
      })
      .run();
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: "paragraph",
    });

    useAiSettingsStore.setState({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openai-compatible",
        openaiCompatibleEndpoints: [
          {
            id: "ep-2",
            label: "Test endpoint",
            baseUrl: "https://example.test/v1",
            apiVariant: "v1",
          },
        ],
        activeOpenaiCompatibleEndpointId: "ep-2",
      },
    });

    const promise = generateBeatAlternative(editor, "b1", "scene-1");
    await waitForStreamDispatch();

    const call = invokeMock.mock.calls.find(
      (c) => c[0] === "send_inline_ai_stream",
    );
    expect(call).toBeDefined();
    expect(call![1]).toMatchObject({
      model: "gpt-4o",
      provider: "openai-compatible",
      apiVariant: "v1",
      endpointId: null,
    });

    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });
    await promise;
    editor.destroy();
  });

  it("beat が存在しない場合は何もしない", async () => {
    const editor = createEditorWithBeat("b1");
    await generateBeatAlternative(editor, "ghost", "scene-1");
    expect(invokeMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("beat の instructions が空の場合は何もしない", async () => {
    const editor = createEditorWithBeat("b1", "");
    await generateBeatAlternative(editor, "b1", "scene-1");
    expect(invokeMock).not.toHaveBeenCalled();
    editor.destroy();
  });
});
