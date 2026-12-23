// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";

type ListenHandler = (payload: unknown) => void;
const listeners = new Map<string, ListenHandler>();
const invokeMock = vi.fn();
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
const getEntry = vi.hoisted(() => vi.fn());
vi.mock("@/features/codex/api", () => ({ getCodexEntry: getEntry }));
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

// 判定の実装は保つ。試験ごとに返り値だけ差し替える（既定は実装どおり）。
vi.mock(
  "@/features/codex/context/codexHiddenFromAi",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/features/codex/context/codexHiddenFromAi")
      >();
    return {
      ...actual,
      visibleCodexForAi: vi.fn(actual.visibleCodexForAi),
    };
  },
);

const createMock = vi.fn();
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: {
    getState: () => ({ create: createMock }),
  },
}));

const englishPrompts = vi.hoisted(() => ({ unloaded: false }));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
    ensurePromptsForLanguage: async (lang: string) => {
      if (englishPrompts.unloaded && lang === "en") {
        throw new Error("英語の指示文を読めない（試験）");
      }
      return actual.ensurePromptsForLanguage(lang);
    },
  };
});

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
}));

import { getProject } from "@/features/project/api";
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
import * as phaseApi from "@/features/codex/phaseApi";
import { recordLoadedPhaseBodySource } from "../inlineAi/inlineAiPhaseBody";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorContent } from "@tiptap/react";
import { createElement } from "react";
import { SceneBeatEditorContextProvider } from "./SceneBeatEditorContext";
import { generateBeatAlternative } from "./generateBeatAlternative";
import { seedWritableProject } from "@/test-utils/writableProject";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { createCodexMentionNodeExtension } from "@/features/codex/CodexMentionExtension";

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
      content: instructions ? [{ type: "text", text: instructions }] : [],
    })
    .run();
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: "paragraph",
  });
  return editor;
}

// 言及（Codex の mention）だけの指示を持つ beat。
function createEditorWithMentionBeat(beatId: string, mentionId: string) {
  const editor = new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark,
      SceneBeatNode,
      GeneratedProseBlockNode,
      createCodexMentionNodeExtension(),
    ],
    content: "<p>冒頭文。</p>",
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: beatId, beatType: "free", pov: null, collapsed: false },
      content: [
        {
          type: "mention",
          attrs: { id: mentionId, label: "隠れた人物", role: "mentioned" },
        },
      ],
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
    getEntry.mockReset().mockResolvedValue({ contextMode: "always" });
    stubOpenedPhaseRead();
  });

  const phaseDocument = {
    kind: "codex",
    id: "entry",
    phaseId: "phase",
  } as const;
  const phaseContext = { sceneId: "entry", documentKey: phaseDocument };

  // 送る前の読み直しは、窓と同じ entryId の保存済みの段階の行を返す。
  // 窓の hidden は store の判定だけで扱うので、保存済みの行は変えない。
  function stubOpenedPhaseRead() {
    vi.spyOn(phaseApi, "getPhase")
      .mockReset()
      .mockImplementation(async (id) =>
        id === phaseDocument.phaseId
          ? ({
              id,
              entryId: phaseDocument.id,
              contextModeOverride: "mentioned",
            } as CodexEntryPhase)
          : undefined,
      );
  }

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

  it.each(["regenerate", "generate-alternative"])(
    "別の窓で項目を非表示にしたら公開の段階も送らない（%s）",
    async (action) => {
      setPhaseMode("mentioned");
      getEntry.mockResolvedValue({ contextMode: "hidden" });
      const dispose = renderPhaseBeat();
      try {
        fireEvent.click(await screen.findByTestId("beat-menu-btn"));
        fireEvent.click(await screen.findByTestId(`beat-menu-${action}`));
        await waitFor(() =>
          expect(
            auditMocks.cancel.mock.calls.length + invokeMock.mock.calls.length,
          ).toBeGreaterThan(0),
        );
        expect(invokeMock).not.toHaveBeenCalled();
        expect(auditMocks.cancel).toHaveBeenCalledOnce();
        expect(getEntry).toHaveBeenCalledOnce();
        expect(listeners.size).toBe(0);
      } finally {
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        dispose();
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

  it("項目の別案はノートの読取を待たず、段階の切替前の本文を使う", async () => {
    setPhaseMode("mentioned");
    let resume!: () => void;
    getNode.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resume = resolve;
      }),
    );
    const editor = createEditorWithBeat("b1");
    try {
      const pending = generateBeatAlternative(
        editor,
        "b1",
        "entry",
        undefined,
        phaseDocument,
      );
      editor.commands.insertContentAt(1, "切替先");
      resume();
      await waitForStreamDispatch();
      emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      await pending;
      expect(getNode).not.toHaveBeenCalled();
      const messages = JSON.stringify(invokeMock.mock.calls[0][1].messages);
      expect(messages).toContain("冒頭文。");
      expect(messages).not.toContain("切替先");
    } finally {
      getNode.mockReset();
      editor.destroy();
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

  it("公開 Phase の通常保存後は継承元が hidden のままでも同じキーの別案を要求ごとに一度送る", async () => {
    const previous = usePhaseStore.getState();
    const editor = createEditorWithBeat("b1");
    const request = () =>
      generateBeatAlternative(editor, "b1", "entry", undefined, phaseDocument);
    try {
      const [scene] = useTreeStore.getState().nodes;
      previous.recomputeSceneOrder([
        scene,
        { ...scene, id: "scene-2", sortOrder: "a1" },
      ]);
      setPhaseMode("mentioned");
      const source = {
        id: "source",
        anchorNodeId: scene.id,
        contextModeOverride: "hidden",
        contentOverride: JSON.stringify(editor.getJSON()),
      } as CodexEntryPhase;
      const phase = usePhaseStore.getState().phasesByEntry.entry[0];
      const setBody = (contentOverride: string | null) =>
        usePhaseStore.setState({
          phasesByEntry: {
            entry: [
              source,
              { ...phase, anchorNodeId: "scene-2", contentOverride },
            ],
          },
        });
      setBody(null);
      await request();
      expect(auditMocks.begin).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalled();

      editor.commands.insertContentAt(1, "追記。");
      setBody(JSON.stringify(editor.getJSON()));
      for (const count of [1, 2]) {
        invokeMock.mockClear();
        const pending = request();
        await waitForStreamDispatch();
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        await pending;
        expect(
          invokeMock.mock.calls.filter(
            ([cmd]) => cmd === "send_inline_ai_stream",
          ),
        ).toHaveLength(1);
        expect(auditMocks.complete).toHaveBeenCalledTimes(count);
        expect(auditMocks.cancel).not.toHaveBeenCalled();
        expect(listeners.size).toBe(0);
      }
    } finally {
      editor.destroy();
      usePhaseStore.setState(previous, true);
    }
  });

  it("別案の準備中に表示文書が変わったら生成を始めない", async () => {
    const { registerEditorDocument } =
      await import("../inlineAi/editorDocumentRegistry");
    const { documentKeyForEditor, encodeDocumentKey } =
      await import("../document/documentKey");
    const editor = createEditorWithBeat("b1");
    let scene = "scene-1";
    const unregister = registerEditorDocument(editor, () =>
      encodeDocumentKey(documentKeyForEditor("scene", scene)),
    );
    getNode.mockImplementationOnce(async () => {
      scene = "scene-2";
    });
    const onStart = vi.fn(() => {
      throw new Error("別の文書");
    });
    try {
      await generateBeatAlternative(editor, "b1", "scene-1", { onStart });
      expect(onStart).not.toHaveBeenCalled();
      expect(invokeMock).not.toHaveBeenCalled();
    } finally {
      unregister();
      editor.destroy();
    }
  });

  it("除外ノートの別案は生成を開始しない", async () => {
    const { toast } = await import("sonner");
    const info = vi.spyOn(toast, "info");
    getNode.mockResolvedValueOnce({ nodeType: "note", contextMode: "hidden" });
    const editor = createEditorWithBeat("b1");
    const onStart = vi.fn();
    await generateBeatAlternative(editor, "b1", "scene-1", { onStart });
    expect(onStart).not.toHaveBeenCalled();
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
    ).toBe(false);
    expect(info).toHaveBeenCalledWith(expect.any(String), {
      id: "inlineAi.noteHidden",
    });
    info.mockRestore();
    editor.destroy();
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

  it("代案の自動保存は、読み直しの失敗を失敗として返す指定（strictReadBack）を付けて保存する", async () => {
    const editor = createEditorWithBeat("b1");
    try {
      invokeMock.mockImplementation(async (command) => {
        if (command !== "send_inline_ai_stream") return;
        emit("inline-ai:stream-chunk", { delta: "代案", block_type: "text" });
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      });
      await generateBeatAlternative(editor, "b1", "scene-1");
      expect(createMock.mock.calls[0][1]).toEqual({ strictReadBack: true });
    } finally {
      editor.destroy();
    }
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

  it("英語の作品で指示文の読込に失敗したら、送らずに onError で止まる", async () => {
    vi.mocked(getProject).mockResolvedValueOnce({ language: "en" } as never);
    englishPrompts.unloaded = true;
    const editor = createEditorWithBeat("b1");
    const onError = vi.fn();
    try {
      await generateBeatAlternative(editor, "b1", "scene-1", { onError });
      expect(onError).toHaveBeenCalledWith(
        i18next.t("chat.englishPromptsUnavailable"),
      );
      expect(
        invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
      ).toBe(false);
      expect(createMock).not.toHaveBeenCalled();
    } finally {
      englishPrompts.unloaded = false;
      editor.destroy();
    }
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

  it("除外ノートの空のビートも別案の前に設定を知らせる", async () => {
    const { toast } = await import("sonner");
    const info = vi.spyOn(toast, "info");
    const editor = createEditorWithBeat("b1", "");
    getNode.mockResolvedValueOnce({ nodeType: "note", contextMode: "hidden" });
    await generateBeatAlternative(editor, "b1", "scene-1");
    expect(info).toHaveBeenCalledWith(expect.any(String), {
      id: "inlineAi.noteHidden",
    });
    expect(invokeMock).not.toHaveBeenCalled();
    info.mockRestore();
    editor.destroy();
  });

  it("beat の instructions が空の場合は何もしない", async () => {
    const editor = createEditorWithBeat("b1", "");
    await generateBeatAlternative(editor, "b1", "scene-1");
    expect(invokeMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("非公開の言及だけの指示は、別案を生成せず、今の本文も変えない", async () => {
    // 判定は、この言及を見せない（名前を出せない）と返す。
    vi.mocked(visibleCodexForAi).mockResolvedValueOnce({
      ids: [],
      summaries: new Map(),
      suppressed: new Set(),
    });
    const editor = createEditorWithMentionBeat("b1", "h1");
    const before = editor.getText();
    // 生成を始めるなら、この await の間に送信が始まる。始めなければ、すぐ終わる。
    await generateBeatAlternative(editor, "b1", "scene-1");
    expect(invokeMock).not.toHaveBeenCalled();
    expect(createMock).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(before);
    editor.destroy();
  });

  it.each(["監査待ち", "IPC 待ち", "公開のまま"])(
    "準備の間に保存した別案も、押した時の参照元を確かめる（%s）",
    async (stage) => {
      const previous = usePhaseStore.getState();
      const editor = createEditorWithBeat("b1");
      const key = { ...phaseDocument };
      const [scene] = useTreeStore.getState().nodes;
      previous.recomputeSceneOrder([
        scene,
        { ...scene, id: "next", sortOrder: "a1" },
      ]);
      let source = {
        id: "source",
        entryId: key.id,
        anchorNodeId: scene.id,
        contextModeOverride: "always",
        contentOverride: JSON.stringify(editor.getJSON()),
      } as CodexEntryPhase;
      const setBody = (contentOverride: string | null) =>
        usePhaseStore.setState({
          phasesByEntry: {
            entry: [
              source,
              {
                ...source,
                id: key.phaseId,
                anchorNodeId: "next",
                contextModeOverride: "always",
                contentOverride,
              },
            ],
          },
        });
      setBody(null);
      recordLoadedPhaseBodySource(key, source.id);
      const read = vi
        .spyOn(phaseApi, "getPhase")
        .mockImplementation(async (id) => {
          if (id === source.id) return source;
          return id === key.phaseId
            ? ({
                id,
                entryId: key.id,
                contextModeOverride: "mentioned",
              } as CodexEntryPhase)
            : undefined;
        });
      const hide = () => {
        source = { ...source, contextModeOverride: "hidden" };
        setBody(JSON.stringify(editor.getJSON()));
      };
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(getProject).mockImplementationOnce(async () => {
        await gate;
        return undefined;
      });
      let resume!: () => void;
      const audit = new Promise<void>((resolve) => {
        resume = resolve;
      });
      if (stage === "監査待ち")
        auditMocks.dispatched.mockImplementationOnce(async () => {
          await audit;
        });
      if (stage === "IPC 待ち") beforeBridgeMock.mockImplementationOnce(hide);
      invokeMock.mockImplementation(async (cmd) => {
        if (cmd === "send_inline_ai_stream") {
          emit("inline-ai:stream-chunk", { block_type: "text", delta: "別案" });
          emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        }
      });
      try {
        const result = generateBeatAlternative(
          editor,
          "b1",
          "entry",
          undefined,
          key,
        );
        await vi.waitFor(() => expect(getProject).toHaveBeenCalledOnce());
        setBody(JSON.stringify(editor.getJSON()));
        release();
        if (stage === "監査待ち") {
          await vi.waitFor(() =>
            expect(auditMocks.dispatched).toHaveBeenCalledOnce(),
          );
          hide();
          resume();
        }
        await result;
        const allowed = stage === "公開のまま";
        expect({
          sent: invokeMock.mock.calls.filter(
            ([cmd]) => cmd === "send_inline_ai_stream",
          ).length,
          snippets: createMock.mock.calls.length,
          cancel: auditMocks.cancel.mock.calls.length,
          listeners: listeners.size,
        }).toEqual({
          sent: +allowed,
          snippets: +allowed,
          cancel: +!allowed,
          listeners: 0,
        });
        expect(auditMocks.complete).toHaveBeenCalledTimes(+allowed);
        expect(auditMocks.fail).not.toHaveBeenCalled();
      } finally {
        release();
        resume();
        read.mockRestore();
        beforeBridgeMock.mockReset();
        usePhaseStore.setState(previous);
        editor.destroy();
      }
    },
  );
});
