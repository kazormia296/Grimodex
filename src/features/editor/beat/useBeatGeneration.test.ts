// @vitest-environment happy-dom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

// Mock Tauri streaming primitives BEFORE importing the hook so the import
// chain picks up the stub.
type ListenHandler = (payload: unknown) => void;
const listeners = new Map<string, ListenHandler>();
const invokeMock = vi.fn();
const beforeBridgeMock = vi.fn();
beforeEach(() => {
  beforeBridgeMock.mockReset();
});
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("@/features/codex/api", () => ({
  getCodexEntry: async () => ({ contextMode: "always" }),
}));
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
    cmd: string,
    args: unknown,
    guard?: { allow: () => boolean; cancelledValue: unknown },
  ) => {
    if (cmd !== "send_inline_ai_stream") return invokeMock(cmd, args, guard);
    beforeBridgeMock(cmd);
    if (guard && !guard.allow()) return guard.cancelledValue;
    return invokeMock(cmd, args);
  },
  listen: vi.fn(async (eventName: string, handler: ListenHandler) => {
    listeners.set(eventName, handler);
    return () => {
      if (listeners.get(eventName) === handler) listeners.delete(eventName);
    };
  }),
}));

// DB 判定は buildBeatContext.codexHidden.test.ts、ここでは判定結果から送信文までを検証する。
vi.mock("@/features/codex/context/codexHiddenFromAi", () => ({
  visibleCodexIdsForAi: async (ids: readonly string[]) => [...ids],
  visibleCodexForAi: vi.fn(async (ids: readonly string[]) => ({
    ids: [...ids],
    summaries: new Map(),
    suppressed: new Set(),
  })),
}));

vi.mock("@/features/project/api", () => ({
  getProject: vi.fn(() => Promise.resolve({ language: "ja" })),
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
import i18next from "@/lib/i18n";

const insertGenerationLogMock = vi.fn();
vi.mock("@/features/attribution/generationLogApi", () => ({
  insertGenerationLog: (...args: unknown[]) => insertGenerationLogMock(...args),
  serializePromptMessages: (msgs?: { role: string; content: string }[]) =>
    (msgs ?? []).map((m) => `[${m.role}]\n${m.content}`).join("\n\n"),
}));

// Mock inference dependencies for C-7 tests.
const inferMentionRolesMock = vi.fn();
vi.mock("./inferMentionRoles", () => ({
  inferMentionRoles: (...args: unknown[]) => inferMentionRolesMock(...args),
}));

const extractBeatMentionsMock = vi.fn();
vi.mock("./extractBeatMentions", () => ({
  extractBeatMentions: (...args: unknown[]) => extractBeatMentionsMock(...args),
}));

import { createElement } from "react";
import { render, renderHook, act, waitFor } from "@testing-library/react";
import {
  clearBeatContent,
  deleteBeatOnly,
  placeBeatAtEnd,
} from "./beatOperations";
import { createEditorProjectionGuardExtension } from "../editorProjectionGuard";
import { createInlineAIDiffPlugin } from "../inlineAi/InlineAIDiffPlugin";
import { registerEditorDocument } from "../inlineAi/editorDocumentRegistry";
import { useInlineAiStore } from "../inlineAi/inlineAiStore";
import {
  documentKeyForEditor,
  encodeDocumentKey,
} from "../document/documentKey";
import { RoleSuggestionBadges } from "./RoleSuggestionBadges";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { getProject } from "@/features/project/api";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { createCodexMentionNodeExtension } from "@/features/codex/CodexMentionExtension";
import * as chatApi from "@/features/chat/chatApi";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { SceneBeatNode } from "@/features/editor/SceneBeatNode";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";
import { useTreeStore } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useCodexStore } from "@/features/codex/codexStore";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import type { CodexEntry, CodexMatchRow } from "@/features/codex/api";
import type { CodexEntryPhase } from "@/features/codex/phaseApi";
import * as phaseApi from "@/features/codex/phaseApi";
import {
  adoptPeerBodySource,
  recordLoadedPhaseBodySource,
} from "../inlineAi/inlineAiPhaseBody";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  appendBeatChunk,
  beginBeatStream,
  ensureGeneratedBlock,
  findGeneratedBlockForBeat,
  findBeatById,
  isBeatStreaming,
} from "./insertBeatStream";
import { generateBeatOnce } from "./generateBeatOnce";
import { useRoleSuggestionsStore } from "./roleSuggestionsStore";
import { visibleCodexForAi } from "@/features/codex/context/codexHiddenFromAi";
import { runGridBeatMutation } from "./gridBeatMutationQueue";
import { useUnplacedBeatsStore } from "./unplacedBeatsStore";
import { useBeatGeneration } from "./useBeatGeneration";
import { seedWritableProject } from "@/test-utils/writableProject";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

function emit(event: string, payload: unknown) {
  listeners.get(event)?.({
    streamId: "execution-test",
    ...(payload as Record<string, unknown>),
  });
}

function createEditorWithBeat(beatId: string, writable?: { current: boolean }) {
  const editor = new Editor({
    extensions: [
      ...(writable
        ? [createEditorProjectionGuardExtension(writable, { current: false })]
        : []),
      StarterKit,
      AuthorshipMark,
      SceneBeatNode,
      GeneratedProseBlockNode,
    ],
    content: "<p>シーン冒頭の文。</p>",
  });
  editor
    .chain()
    .focus("end")
    .insertContent({
      type: "sceneBeat",
      attrs: { id: beatId, beatType: "free", pov: null, collapsed: false },
      content: [{ type: "text", text: "雨の夜、廃社の前で立ち止まる朱音" }],
    })
    .run();
  // Trailing paragraph so the beat isn't the last node.
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: "paragraph",
  });
  return editor;
}

describe("useBeatGeneration", () => {
  beforeEach(() => {
    listeners.clear();
    getNode.mockReset().mockResolvedValue({ nodeType: "scene" });
    insertGenerationLogMock.mockClear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    // Reset call history AND return values for inference mocks between tests.
    extractBeatMentionsMock.mockReset();
    extractBeatMentionsMock.mockReturnValue([]);
    inferMentionRolesMock.mockReset();
    inferMentionRolesMock.mockResolvedValue([]);
    // Reset role suggestion store.
    useRoleSuggestionsStore.setState({ byBeatId: {} });
    // Reset settings to defaults (beat.inferRoles = true).
    useSettingsStore.setState((s) => ({
      cache: { ...s.cache, "beat.inferRoles": "true" },
    }));

    // Seed stores with a minimal scene + project + codex.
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
    useCodexHighlightStore.setState({ matchedEntryIds: [] });
    // policy 既定はクリア（projects 空 → fail-open=full）。bodyWrite ガードを
    // 素通りさせ、既存テストの generate を従来どおり走らせる。
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    seedWritableProject();
  });

  it.each(["生成", "再生成", "未配置", "空指示"])(
    "%s: 保存された除外ノートでは本文も推論も開始しない",
    async (operation) => {
      const { toast } = await import("sonner");
      const info = vi.spyOn(toast, "info");
      useTreeStore.setState({
        nodes: useTreeStore.getState().nodes.map((n) => ({
          ...n,
          nodeType: "note",
          contextMode: "always",
        })),
      });
      getNode.mockResolvedValueOnce({
        nodeType: "note",
        contextMode: "hidden",
      });
      const editor = createEditorWithBeat("b1");
      if (operation === "空指示") {
        const { beatPos, beatSize } = findBeatById(editor, "b1")!;
        editor.commands.deleteRange({
          from: beatPos + 1,
          to: beatPos + beatSize - 1,
        });
      }
      if (operation === "再生成") {
        const { beatPos, beatSize } = findBeatById(editor, "b1")!;
        editor.commands.insertContentAt(beatPos + beatSize, {
          type: "generatedProseBlock",
          attrs: { beatId: "b1" },
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "元の本文" }],
            },
          ],
        });
        expect(findGeneratedBlockForBeat(editor, "b1")).not.toBeNull();
      }
      const before = editor.getJSON();
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      try {
        await act(async () => {
          if (operation === "未配置")
            await generateBeatOnce(editor, "b1", "scene-1");
          else await result.current.generate(operation === "再生成");
        });
        expect(
          invokeMock.mock.calls.some(
            ([cmd]) => cmd === "send_inline_ai_stream",
          ),
        ).toBe(false);
        expect(info).toHaveBeenCalledWith(expect.any(String), {
          id: "inlineAi.noteHidden",
        });
        expect(editor.getJSON()).toEqual(before);
        expect(result.current.state.status).toBe("idle");
        expect(inferMentionRolesMock).not.toHaveBeenCalled();
      } finally {
        info.mockRestore();
        editor.destroy();
      }
    },
  );

  it.each(["hidden", "読取失敗", "mentioned", "always", "suppress"])(
    "操作開始時の設定に従って未配置ビートを配置し生成する: %s",
    async (contextMode) => {
      const { toast } = await import("sonner");
      const info = vi.spyOn(toast, "info");
      const editor = createEditorWithBeat("b1");
      const before = editor.getJSON();
      const store = useUnplacedBeatsStore.getState();
      store.setBeats(
        "scene-1",
        [
          {
            id: "u1",
            beatType: "free",
            collapsed: false,
            pov: null,
            content: [{ type: "text", text: "指示" }],
          },
        ],
        "load",
      );
      const beat = store.getBeats("scene-1")[0];
      if (contextMode === "読取失敗")
        getNode.mockRejectedValueOnce(new Error());
      else getNode.mockResolvedValue({ nodeType: "note", contextMode });
      try {
        await generateBeatOnce(editor, beat, "scene-1");
        const sent = invokeMock.mock.calls.filter(
          ([cmd]) => cmd === "send_inline_ai_stream",
        );
        if (contextMode === "hidden" || contextMode === "読取失敗") {
          expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
            id: "inlineAi.noteHidden",
          });
          expect(sent).toHaveLength(0);
          expect(editor.getJSON()).toEqual(before);
          expect(store.getBeats("scene-1")).toEqual([beat]);
        } else {
          expect(sent).toHaveLength(1);
          expect(JSON.stringify(sent[0][1].messages)).toContain("指示");
          expect(findBeatById(editor, beat.id)).not.toBeNull();
          expect(
            editor.getJSON().content?.filter((n) => n.attrs?.id === beat.id),
          ).toHaveLength(1);
          expect(store.getBeats("scene-1")).toEqual([]);
          emit("inline-ai:stream-done", { stop_reason: "end_turn" });
        }
      } finally {
        info.mockRestore();
        store.clearScene("scene-1");
        editor.destroy();
      }
    },
  );

  describe("ビート生成の準備中の編集", () => {
    const scene = "scene-1";
    const beat = {
      id: "b2",
      beatType: "free" as const,
      collapsed: false,
      pov: null,
      content: [{ type: "text", text: "指示" }],
    };
    const store = useUnplacedBeatsStore.getState();
    const writable = { current: true };
    const sent = () =>
      invokeMock.mock.calls.filter(([cmd]) => cmd === "send_inline_ai_stream");
    let editor: Editor;
    let current: string;
    let resume: () => void;
    let unregister: () => void;
    beforeEach(() => {
      current = scene;
      writable.current = true;
      editor = createEditorWithBeat("b1", writable);
      editor.registerPlugin(createInlineAIDiffPlugin(editor));
      unregister = registerEditorDocument(editor, () =>
        encodeDocumentKey(documentKeyForEditor("scene", current)),
      );
      store.setBeats(scene, [beat], "load");
      getNode.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          resume = resolve;
        }),
      );
    });
    afterEach(() => {
      useInlineAiStore.getState().reset();
      unregister();
      store.clearScene(scene);
      editor.destroy();
    });

    it.each([
      ["scene", "空の指示"],
      ["note", "空の指示"],
      ["note", "本文生成オフ"],
    ])(
      "%s: %sでも末尾に配置し、生成ブロックを作らず送信しない",
      async (nodeType, reason) => {
        getNode
          .mockReset()
          .mockResolvedValue({ nodeType, contextMode: "mentioned" });
        if (reason === "空の指示") {
          store.setBeats(scene, [{ ...beat, content: [] }], "load");
        } else {
          useProjectStore.setState(({ projects }) => ({
            projects: projects.map((p) => ({
              ...p,
              aiPolicy:
                '{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}',
            })),
          }));
        }
        const end = editor.state.doc.content.size;
        await generateBeatOnce(editor, store.getBeats(scene)[0], scene);
        expect(findBeatById(editor, beat.id)?.beatPos).toBe(end);
        expect(store.getBeats(scene)).toEqual([]);
        expect(findGeneratedBlockForBeat(editor, beat.id)).toBeNull();
        expect(sent()).toHaveLength(0);
      },
    );

    it("同じ未配置ビートを二度押しても配置と送信は一度だけ", async () => {
      const first = generateBeatOnce(editor, beat, scene);
      const second = generateBeatOnce(editor, beat, scene);
      resume();
      await Promise.all([first, second]);
      expect(
        editor.getJSON().content?.filter((n) => n.attrs?.id === beat.id),
      ).toHaveLength(1);
      expect(store.getBeats(scene)).toEqual([]);
      expect(sent()).toHaveLength(1);
    });

    it.each(["インライン AI", "文書の切替", "書込不可", "Grid の保存"])(
      "%s の間は未配置のままにする",
      async (action) => {
        let release = () => {};
        let saving: Promise<void> | undefined;
        const run = generateBeatOnce(editor, store.getBeats(scene)[0], scene);
        await waitFor(() => expect(getNode).toHaveBeenCalled());
        if (action === "インライン AI") {
          expect(
            useInlineAiStore.getState().startGeneration({
              activeEditor: editor,
              commandId: "continue",
              mode: "insert",
              insertPos: 1,
              originalRange: null,
              originalText: "",
              abortController: new AbortController(),
            }),
          ).toBe(true);
        } else if (action === "文書の切替") current = "other";
        else if (action === "Grid の保存")
          saving = runGridBeatMutation(
            scene,
            () =>
              new Promise<void>((resolve) => {
                release = resolve;
              }),
          );
        else writable.current = false;
        resume();
        await run;
        expect(store.getBeats(scene)).toEqual([beat]);
        expect(findBeatById(editor, beat.id)).toBeNull();
        expect(sent()).toHaveLength(0);
        release();
        await saving;
      },
    );

    it.each([true, false])(
      "文脈構築中に切り替えた文書にはブロックを作らず送信しない（配置済み: %s）",
      async (placed) => {
        if (placed) expect(placeBeatAtEnd(editor, scene, beat)).toBe(true);
        vi.mocked(getProject).mockImplementationOnce(async () => {
          current = "other";
          return undefined;
        });
        const run = generateBeatOnce(editor, placed ? beat.id : beat, scene);
        resume();
        await run;
        expect(findBeatById(editor, beat.id)).not.toBeNull();
        expect(store.getBeats(scene)).toEqual([]);
        expect(findGeneratedBlockForBeat(editor, beat.id)).toBeNull();
        expect(sent()).toHaveLength(0);
      },
    );

    it("別ビートの手直しは再生成の確認対象にしない", async () => {
      const confirm = vi.fn();
      vi.stubGlobal("confirm", confirm);
      try {
        ensureGeneratedBlock(editor, "b1");
        expect(placeBeatAtEnd(editor, scene, beat)).toBe(true);
        ensureGeneratedBlock(editor, beat.id);
        const { result } = renderHook(() =>
          useBeatGeneration(editor, beat.id, scene),
        );
        await act(async () => {
          const run = result.current.generate(true);
          await waitFor(() => expect(getNode).toHaveBeenCalled());
          const pos = findGeneratedBlockForBeat(editor, "b1")!.blockPos;
          editor.commands.insertContentAt(pos + 2, "手直し");
          resume();
          await run;
        });
        expect(editor.getText()).toContain("手直し");
        expect(confirm).not.toHaveBeenCalled();
        expect(sent()).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each(["再生成", "配置して生成", "ブロック削除後のやり直し"])(
      "別ビートの生成中も%sを一度だけ送る",
      async (action) => {
        const place = action === "配置して生成";
        const mark = { model: "test", traceId: "trace" };
        ensureGeneratedBlock(editor, "b1");
        const finish = beginBeatStream(editor);
        if (!place) {
          expect(placeBeatAtEnd(editor, scene, beat)).toBe(true);
          ensureGeneratedBlock(editor, beat.id);
          appendBeatChunk(editor, beat.id, "置換対象", mark);
          if (action !== "再生成") clearBeatContent(editor, beat.id);
        }
        const { result } = renderHook(() =>
          useBeatGeneration(editor, beat.id, scene),
        );
        await act(async () => {
          const run = place
            ? generateBeatOnce(editor, store.getBeats(scene)[0], scene)
            : result.current.generate(true);
          if (!place) await result.current.generate(true);
          await waitFor(() => expect(getNode).toHaveBeenCalled());
          expect(appendBeatChunk(editor, "b1", "生成中", mark)).toBe(true);
          if (place)
            store.setBeats(
              scene,
              [{ ...beat, content: [{ type: "text", text: "最新の指示" }] }],
              "load",
            );
          resume();
          await run;
        });
        finish();
        expect(getNode).toHaveBeenCalledTimes(1);
        expect(sent()).toHaveLength(1);
        if (place)
          expect(JSON.stringify(sent()[0][1].messages)).toContain("最新の指示");
        expect(editor.getText()).toContain("生成中");
        expect(editor.getText()).not.toContain("置換対象");
        expect(findGeneratedBlockForBeat(editor, beat.id)).not.toBeNull();
        expect(store.getBeats(scene)).toEqual([]);
      },
    );
  });

  describe("予定ビートの POV", () => {
    const visible = vi.mocked(visibleCodexForAi);
    beforeEach(() => {
      useCodexStore.setState({
        entries: [
          { id: "x", name: "ミヌ", summary: "予定の要約" },
          { id: "y", name: "ルポ", summary: "予定の要約" },
        ] as CodexEntry[],
        completionTargets: [
          {
            id: "x",
            name: "ミヌ",
            type: "character",
            aliases: "[]",
            excludedAliases: "[]",
          },
          {
            id: "y",
            name: "ルポ",
            type: "character",
            aliases: "[]",
            excludedAliases: "[]",
          },
        ] as CodexMatchRow[],
      });
      useUnplacedBeatsStore.getState().setBeats(
        "scene-1",
        [
          {
            id: "u1",
            beatType: "free",
            pov: "x",
            collapsed: false,
            content: [{ type: "text", text: "戻る" }],
          },
          {
            id: "u2",
            beatType: "free",
            pov: "y",
            collapsed: false,
            content: [{ type: "text", text: "待つ" }],
          },
        ],
        "load",
      );
    });
    afterEach(() => {
      visible.mockReset();
      useCodexStore.setState({ completionTargets: [] });
      useUnplacedBeatsStore.getState().clearScene("scene-1");
    });

    // 後ろの予定ビート（b2）に言及を持つ。指示文（b1）には言及が無い。
    function createMentionBeatEditor() {
      return new Editor({
        extensions: [
          StarterKit,
          AuthorshipMark,
          SceneBeatNode,
          GeneratedProseBlockNode,
          createCodexMentionNodeExtension(),
        ],
        content: {
          type: "doc",
          content: [
            {
              type: "sceneBeat",
              attrs: { id: "b1" },
              content: [{ type: "text", text: "岬で霧が出る。" }],
            },
            {
              type: "sceneBeat",
              attrs: { id: "b2", pov: "x" },
              content: [
                { type: "text", text: "進む" },
                {
                  type: "mention",
                  attrs: { id: "y", label: "旧ルポ", role: "target" },
                },
                {
                  type: "mention",
                  attrs: { id: "x", label: "旧ミヌ", role: "mentioned" },
                },
              ],
            },
          ],
        },
      });
    }

    it("予定ビートの言及は、見せてよい項目の今の名前だけを送る", async () => {
      // y は見せてよく、x は非公開。保存された label（旧ルポ・旧ミヌ）は送らない。
      visible.mockImplementation(async (ids) => ({
        ids: ids.filter((id) => id === "y"),
        summaries: new Map(),
        suppressed: new Set(),
      }));
      const editor = createMentionBeatEditor();
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await act(async () => {
        await result.current.generate();
      });
      const call = invokeMock.mock.calls.find(
        ([cmd]) => cmd === "send_inline_ai_stream",
      );
      const prompt = call?.[1].messages
        .map((m: { content: string }) => m.content)
        .join("\n");
      expect(prompt).toContain("進む@ルポ");
      expect(prompt).not.toContain("旧ルポ");
      expect(prompt).not.toContain("旧ミヌ");
      expect(prompt).not.toContain("ミヌ");
    });

    it("一覧の絞り込みに無い見せてよい項目も、全件の一覧から今の名前を送る", async () => {
      // y は一覧（entries）には無く、全件の一覧（completionTargets）にだけある。
      useCodexStore.setState({
        entries: [
          { id: "x", name: "ミヌ", summary: "予定の要約" },
        ] as CodexEntry[],
        completionTargets: [
          {
            id: "x",
            name: "ミヌ",
            type: "character",
            aliases: "[]",
            excludedAliases: "[]",
          },
          {
            id: "y",
            name: "ルポ",
            type: "character",
            aliases: "[]",
            excludedAliases: "[]",
          },
        ] as CodexMatchRow[],
      });
      visible.mockImplementation(async (ids) => ({
        ids: ids.filter((id) => id === "y"),
        summaries: new Map(),
        suppressed: new Set(),
      }));
      const editor = createMentionBeatEditor();
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await act(async () => {
        await result.current.generate();
      });
      const call = invokeMock.mock.calls.find(
        ([cmd]) => cmd === "send_inline_ai_stream",
      );
      const prompt = call?.[1].messages
        .map((m: { content: string }) => m.content)
        .join("\n");
      expect(prompt).toContain("進む@ルポ");
      expect(prompt).not.toContain("旧ルポ");
    });

    it("予定ビートの言及の名前を出した後に非公開へ変えたら、送らない", async () => {
      // 準備（判定に x を含む）では y を見せてよい。送る直前の照合（y だけ）では見せてよくない。
      visible.mockImplementation(async (ids) => {
        const beforeSend = ids.includes("x");
        return {
          ids: beforeSend ? ids.filter((id) => id === "y") : [],
          summaries: new Map(),
          suppressed: new Set(),
        };
      });
      const editor = createMentionBeatEditor();
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await act(async () => {
        await result.current.generate();
      });
      expect(
        invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
      ).toBe(false);
      expect(result.current.state.status).toBe("error");
    });

    it.each([false, true])(
      "配置済み・未配置の指示を残し、許可された名前だけを送る（判定失敗: %s）",
      async (failed) => {
        // 判定失敗時の visibleCodexForAi の契約は空の許可一覧。
        visible.mockImplementation(async (ids) => ({
          ids: failed ? [] : ids.filter((id) => id === "y"),
          summaries: new Map(),
          suppressed: new Set(),
        }));
        const editor = createEditorWithBeat("b1");
        editor.commands.insertContentAt(editor.state.doc.content.size, {
          type: "sceneBeat",
          attrs: { id: "b2", pov: "x" },
          content: [{ type: "text", text: "進む" }],
        });
        const { result } = renderHook(() =>
          useBeatGeneration(editor, "b1", "scene-1"),
        );
        try {
          await act(async () => {
            await result.current.generate();
          });
          const call = invokeMock.mock.calls.find(
            ([cmd]) => cmd === "send_inline_ai_stream",
          );
          const prompt = call?.[1].messages
            .map((m: { content: string }) => m.content)
            .join("\n");
          expect(prompt).toContain("] 進む");
          expect(prompt).toContain("] 戻る");
          expect(prompt).not.toContain("ミヌ");
          expect(prompt).toContain(
            failed ? "[Unplaced / free] 待つ" : "POV: ルポ] 待つ",
          );
          if (failed) expect(prompt).not.toContain("ルポ");
          expect(prompt).not.toContain("予定の要約");
          expect(visible).toHaveBeenCalledWith(["x", "y"], {
            projectId: "p1",
            sceneId: "scene-1",
          });
        } finally {
          editor.destroy();
        }
      },
    );

    it("判定を待つ間に reset されたらブロックを作らず送信しない", async () => {
      let resume!: () => void;
      visible.mockImplementation(async (ids) => {
        if (ids.includes("x"))
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        return { ids: [...ids], summaries: new Map(), suppressed: new Set() };
      });
      const editor = createEditorWithBeat("b1");
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      try {
        let pending!: Promise<void>;
        await act(async () => {
          pending = result.current.generate();
        });
        expect(resume).toBeTypeOf("function");
        act(() => result.current.reset());
        resume();
        await pending;
        expect(findGeneratedBlockForBeat(editor, "b1")).toBeNull();
        expect(
          invokeMock.mock.calls.some(
            ([cmd]) => cmd === "send_inline_ai_stream",
          ),
        ).toBe(false);
      } finally {
        editor.destroy();
      }
    });
  });

  it("検出 codex の summary が system prompt の 関連設定 に注入される", async () => {
    useCodexStore.setState({
      entries: [
        {
          id: "char-akane",
          projectId: "p1",
          parentId: null,
          type: "character",
          name: "朱音",
          summary: "主人公。雨を嫌う。",
          content: "{}",
          icon: null,
          aliases: "[]",
          excludedAliases: "[]",
          tagsCache: null,
          contextMode: "mentioned",
          childrenBudget: "compact",
          sourceChatMessageId: null,
          notes: null,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        } as CodexEntry,
      ],
    });
    useCodexHighlightStore.setState({ matchedEntryIds: ["char-akane"] });

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.find((c) => c[0] === "send_inline_ai_stream"),
      ).toBeDefined(),
    );
    const call = invokeMock.mock.calls.find(
      (c) => c[0] === "send_inline_ai_stream",
    );
    expect(call).toBeDefined();
    const messages = (
      call![1] as { messages: { role: string; content: string }[] }
    ).messages;
    const system = messages.find((m) => m.role === "system");
    expect(system?.content).toContain("## 関連設定");
    expect(system?.content).toContain("- 朱音: 主人公。雨を嫌う。");

    await act(async () => {
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    editor.destroy();
  });

  it("happy path: streams chunks into a generatedProseBlock and ends in idle state", async () => {
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    expect(result.current.state.status).toBe("idle");

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      // Let the hook publish its generating state; transport readiness is
      // observed explicitly below because the implementation is lazy-loaded.
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    expect(isBeatStreaming(editor)).toBe(true);
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.find((c) => c[0] === "send_inline_ai_stream"),
      ).toBeDefined(),
    );

    await act(async () => {
      emit("inline-ai:stream-chunk", { delta: "ドロシー", block_type: "text" });
      emit("inline-ai:stream-chunk", {
        delta: "は走った。",
        block_type: "text",
      });
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });

    await waitFor(() => expect(result.current.state.status).toBe("idle"));
    expect(isBeatStreaming(editor)).toBe(false);

    const block = findGeneratedBlockForBeat(editor, "b1");
    expect(block).not.toBeNull();
    const blockNode = editor.state.doc.nodeAt(block!.blockPos);
    expect(blockNode?.textContent).toBe("ドロシーは走った。");
    expect(blockNode?.attrs.modified).toBe(false);

    // Sanity: invoke called the right Tauri command.
    expect(invokeMock).toHaveBeenCalledWith(
      "send_inline_ai_stream",
      expect.objectContaining({
        messages: expect.arrayContaining([
          expect.objectContaining({ role: "system" }),
          expect.objectContaining({ role: "user" }),
        ]),
      }),
    );
    expect(insertGenerationLogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "beat",
        commandId: "free",
        instruction: "雨の夜、廃社の前で立ち止まる朱音",
        sceneNodeId: "scene-1",
        model: "claude-sonnet-4-6",
        traceId: expect.any(String),
      }),
    );
    editor.destroy();
  });

  it("error path: stream-error sets status=error", async () => {
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    expect(isBeatStreaming(editor)).toBe(true);

    await act(async () => {
      emit("inline-ai:stream-error", { message: "boom" });
      await pending!;
    });

    await waitFor(() => expect(result.current.state.status).toBe("error"));
    expect(result.current.state.error).toBe("boom");
    expect(isBeatStreaming(editor)).toBe(false);
    editor.destroy();
  });

  it.each(["reset", "unmount", "missing block", "setup error"] as const)(
    "releases the beat stream on %s",
    async (reason) => {
      const editor = createEditorWithBeat("b1");
      const { result, unmount } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      let finishSetup!: () => void;
      auditMocks.dispatched.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          finishSetup = resolve;
        });
        if (reason === "setup error") throw new Error("setup failed");
      });
      let pending!: Promise<void>;
      await act(async () => {
        pending = result.current.generate();
      });
      await waitFor(() => expect(finishSetup).toBeTypeOf("function"));
      expect(isBeatStreaming(editor)).toBe(true);

      if (reason === "reset") act(() => result.current.reset());
      if (reason === "unmount") unmount();
      if (reason === "reset" || reason === "unmount")
        expect(isBeatStreaming(editor)).toBe(false);
      await act(async () => {
        finishSetup();
        await pending;
      });
      await act(async () => {
        if (reason === "missing block") {
          const { blockPos, blockSize } = findGeneratedBlockForBeat(
            editor,
            "b1",
          )!;
          editor.view.dispatch(
            editor.state.tr.delete(blockPos, blockPos + blockSize),
          );
        }
        emit("inline-ai:stream-chunk", {
          delta: "late chunk",
          block_type: "text",
        });
      });
      await waitFor(() => expect(isBeatStreaming(editor)).toBe(false));
      expect(editor.state.doc.textContent).not.toContain("late chunk");
      editor.destroy();
    },
  );

  it.each(["generateBeatOnce", "useBeatGeneration"])(
    "%s: 応答待ちに作品が切り替わっても使用量は開始時の作品に付く",
    async (entry) => {
      vi.mocked(recordAiUsage).mockClear();
      const editor = createEditorWithBeat("b1");
      const { result, unmount } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      try {
        await act(async () => {
          if (entry === "generateBeatOnce")
            await generateBeatOnce(editor, "b1", "scene-1");
          else await result.current.generate();
        });
        expect(invokeMock).toHaveBeenCalledWith(
          "send_inline_ai_stream",
          expect.anything(),
        );
        await act(async () => {
          useTreeStore.setState({ projectId: "p2" });
          emit("inline-ai:stream-done", {
            stop_reason: "end_turn",
            input_tokens: 1,
            output_tokens: 2,
          });
        });
        await waitFor(() => expect(isBeatStreaming(editor)).toBe(false));
        expect(recordAiUsage).toHaveBeenCalledWith(
          expect.objectContaining({ projectId: "p1", surface: "beat" }),
        );
      } finally {
        unmount();
        editor.destroy();
      }
    },
  );

  it.each(["done", "error", "destroy"] as const)(
    "one-shot generation releases the beat stream on %s",
    async (reason) => {
      const editor = createEditorWithBeat("b1");
      await generateBeatOnce(editor, "b1", "scene-1");
      expect(isBeatStreaming(editor)).toBe(true);
      if (reason === "destroy") editor.destroy();
      else {
        emit(`inline-ai:stream-${reason}`, {
          stop_reason: "end_turn",
          input_tokens: 0,
          output_tokens: 0,
          message: "failed",
        });
      }
      await waitFor(() => expect(isBeatStreaming(editor)).toBe(false));
      editor.destroy();
    },
  );

  it("guard: empty instructions trigger error without invoking the stream", async () => {
    const editor = createEditorWithBeat("b1");
    // Wipe the beat's instructions.
    const beat = findBeatById(editor, "b1");
    const node = editor.state.doc.nodeAt(beat!.beatPos);
    const tr = editor.state.tr;
    tr.delete(beat!.beatPos + 1, beat!.beatPos + 1 + (node?.content.size ?? 0));
    editor.view.dispatch(tr);

    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    await act(async () => {
      await result.current.generate();
    });

    expect(result.current.state.status).toBe("error");
    expect(invokeMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("英語の作品で指示文の読込に失敗したら、送らずに画面のエラーで止まる", async () => {
    vi.mocked(getProject).mockResolvedValueOnce({ language: "en" } as never);
    englishPrompts.unloaded = true;
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    try {
      await act(async () => {
        await result.current.generate();
      });
      expect(result.current.state.status).toBe("error");
      expect(result.current.state.error).toBe(
        i18next.t("chat.englishPromptsUnavailable"),
      );
      expect(
        invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
      ).toBe(false);
    } finally {
      englishPrompts.unloaded = false;
      editor.destroy();
    }
  });

  it("running a second generation after the first completes does not double-insert chunks", async () => {
    // Regression for the listener-leak bug: onDone was setting state but
    // never calling the cleanup() the previous run returned. Two listeners
    // would then fire for every chunk of the next generation.
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    // First generation
    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    await act(async () => {
      emit("inline-ai:stream-chunk", { delta: "first.", block_type: "text" });
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    await waitFor(() => expect(result.current.state.status).toBe("idle"));

    // Second generation — should register only one fresh listener, not two.
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    await act(async () => {
      emit("inline-ai:stream-chunk", { delta: "second.", block_type: "text" });
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    await waitFor(() => expect(result.current.state.status).toBe("idle"));

    const block = findGeneratedBlockForBeat(editor, "b1");
    const blockNode = editor.state.doc.nodeAt(block!.blockPos);
    // If the leak were still present, the second-generation chunk would be
    // inserted twice ("second.second.") because the first run's listener is
    // still alive.
    expect(blockNode?.textContent).toBe("first.second.");
    editor.destroy();
  });

  it("a second generate() while one is in flight is a no-op (in-flight guard)", async () => {
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Second click while still generating should bail out before invoke.
    await act(async () => {
      await result.current.generate();
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    editor.destroy();
  });

  it("guard: missing sceneId silently no-ops", async () => {
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() => useBeatGeneration(editor, "b1", null));

    await act(async () => {
      await result.current.generate();
    });

    expect(result.current.state.status).toBe("idle");
    expect(invokeMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("policy bypass: bodyWrite=off blocks generate before invoking the stream", async () => {
    useProjectStore.setState({
      currentProjectId: "p1",
      projects: [
        {
          id: "p1",
          aiPolicy: JSON.stringify({
            preset: "assist-off",
            toggles: { chat: true, bodyWrite: false, analysis: true },
          }),
        },
      ] as never,
    });

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    await act(async () => {
      await result.current.generate();
    });

    expect(result.current.state.status).toBe("idle");
    expect(invokeMock).not.toHaveBeenCalled();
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
      content: "<p>シーン冒頭の文。</p>",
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
          // 別プロバイダ(OpenAI)のモデルを beat に固定。アクティブプロバイダが
          // 何であれ provider/variant/endpoint がそのまま backend に渡るべき。
          model: "gpt-4o",
          modelProvider: "openai",
          modelVariant: "v1",
          modelEndpointId: null,
        },
        content: [{ type: "text", text: "雨の夜、廃社の前で立ち止まる朱音" }],
      })
      .run();
    editor.commands.insertContentAt(editor.state.doc.content.size, {
      type: "paragraph",
    });

    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));

    const call = invokeMock.mock.calls.find(
      (c) => c[0] === "send_inline_ai_stream",
    );
    expect(call).toBeDefined();
    expect(call![1]).toMatchObject({
      model: "gpt-4o",
      provider: "openai",
      apiVariant: "v1",
      endpointId: null,
    });

    await act(async () => {
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    editor.destroy();
  });

  it("モデル未選択(継承)時は provider override なしで送る", async () => {
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));

    const call = invokeMock.mock.calls.find(
      (c) => c[0] === "send_inline_ai_stream",
    );
    expect(call).toBeDefined();
    // 継承時は options 自体を渡さない → backend 既定(provider=null 等)に委ねる。
    expect(call![1]).toMatchObject({
      model: null,
      provider: null,
      apiVariant: null,
      endpointId: null,
    });

    await act(async () => {
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    editor.destroy();
  });
});

// Helper: run a full generate → stream-chunk → stream-done cycle.
async function runGeneration(
  result: { current: ReturnType<typeof useBeatGeneration> },
  chunks: string[] = ["散文テキスト"],
) {
  await act(async () => {
    await result.current.generate();
  });
  await waitFor(() => expect(result.current.state.status).toBe("generating"));
  await act(async () => {
    for (const chunk of chunks) {
      emit("inline-ai:stream-chunk", { delta: chunk, block_type: "text" });
    }
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });
  });
  await waitFor(() => expect(result.current.state.status).toBe("idle"));
}

describe("runRoleInference (C-7)", () => {
  beforeEach(() => {
    listeners.clear();
    insertGenerationLogMock.mockClear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    extractBeatMentionsMock.mockReset();
    extractBeatMentionsMock.mockReturnValue([]);
    inferMentionRolesMock.mockReset();
    inferMentionRolesMock.mockResolvedValue([]);
    useRoleSuggestionsStore.setState({ byBeatId: {} });
    useSettingsStore.setState((s) => ({
      cache: { ...s.cache, "beat.inferRoles": "true" },
    }));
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
    useCodexStore.setState({ entries: [], completionTargets: [] });
    // policy 既定はクリア（projects 空 → fail-open=full）。bodyWrite ガードを
    // 素通りさせ、既存テストの generate を従来どおり走らせる。
    useProjectStore.setState({ currentProjectId: null, projects: [] });
    seedWritableProject();
  });

  it("役割推定の入力は、見せてよい言及の今の名前を全件の一覧から引く", async () => {
    // c1 は一覧（entries）には無く、全件の一覧（completionTargets）にだけある。
    useCodexStore.setState({
      entries: [],
      completionTargets: [
        {
          id: "c1",
          name: "星乃ミツ",
          type: "character",
          aliases: "[]",
          excludedAliases: "[]",
        },
      ] as CodexMatchRow[],
    });
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    const editor = new Editor({
      extensions: [
        StarterKit,
        AuthorshipMark,
        SceneBeatNode,
        GeneratedProseBlockNode,
        createCodexMentionNodeExtension(),
      ],
      content: {
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b1" },
            content: [
              { type: "text", text: "岬で霧が出る。" },
              {
                type: "mention",
                attrs: { id: "c1", label: "旧名", role: "mentioned" },
              },
            ],
          },
        ],
      },
    });
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    await runGeneration(result);
    await waitFor(() => expect(inferMentionRolesMock).toHaveBeenCalled());

    const [input] = inferMentionRolesMock.mock.calls[0];
    expect(input.beatInstructions).toContain("@星乃ミツ");
    expect(input.mentions).toEqual([
      expect.objectContaining({ codexId: "c1", name: "星乃ミツ" }),
    ]);
    editor.destroy();
  });

  it("onDone 後に inferMentionRoles が呼ばれ、提案が store に保存される", async () => {
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    inferMentionRolesMock.mockResolvedValue([
      { codexId: "c1", role: "actor", confidence: 0.9 },
    ]);

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    await runGeneration(result);

    await waitFor(() => expect(inferMentionRolesMock).toHaveBeenCalled());

    const suggestions = useRoleSuggestionsStore.getState().byBeatId["b1"];
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].suggestedRole).toBe("actor");
    expect(suggestions[0].codexId).toBe("c1");
    editor.destroy();
  });

  it("本文の送信後に保存された除外を役割推定の前に一度知らせる", async () => {
    const { toast } = await import("sonner");
    const info = vi.spyOn(toast, "info");
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    getNode
      .mockClear()
      .mockResolvedValueOnce({ nodeType: "note", contextMode: "mentioned" })
      .mockResolvedValueOnce({ nodeType: "note", contextMode: "hidden" });
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    try {
      await runGeneration(result);
      await waitFor(() => expect(getNode).toHaveBeenCalledTimes(2));
      expect(info).toHaveBeenCalledExactlyOnceWith(expect.any(String), {
        id: "inlineAi.noteHidden",
      });
      expect(inferMentionRolesMock).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      editor.destroy();
    }
  });

  it("再生成を取り消しても進行中の役割推定の提案を受け取る", async () => {
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    let resume!: () => void;
    inferMentionRolesMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resume = () =>
          resolve([{ codexId: "c1", role: "actor", confidence: 0.9 }]);
      }),
    );
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    try {
      // 推定の対象を変えず、再生成の取消しだけを挟む。
      const pos = ensureGeneratedBlock(editor, "b1")!.blockPos;
      editor.commands.insertContentAt(pos + 2, "手直し");
      await runGeneration(result);
      await waitFor(() => expect(inferMentionRolesMock).toHaveBeenCalledOnce());
      await act(() => result.current.generate(true));
      expect(confirm).toHaveBeenCalledOnce();
      resume();
      await waitFor(() =>
        expect(useRoleSuggestionsStore.getState().byBeatId.b1).toHaveLength(1),
      );
    } finally {
      vi.unstubAllGlobals();
      editor.destroy();
    }
  });

  describe("役割推定の可視性", () => {
    const visible = vi.mocked(visibleCodexForAi);
    let editor: Editor;
    beforeEach(async () => {
      const { extractBeatMentions } = await vi.importActual<
        typeof import("./extractBeatMentions")
      >("./extractBeatMentions");
      extractBeatMentionsMock.mockImplementation(extractBeatMentions);
      editor = new Editor({
        extensions: [
          StarterKit,
          AuthorshipMark,
          SceneBeatNode,
          GeneratedProseBlockNode,
          createCodexMentionNodeExtension(),
        ],
        content: {
          type: "doc",
          content: [
            {
              type: "sceneBeat",
              attrs: { id: "b1" },
              content: [
                {
                  type: "mention",
                  attrs: { id: "private-id", label: "旧名", role: "target" },
                },
                {
                  type: "mention",
                  attrs: { id: "public-id", label: "乙", role: "mentioned" },
                },
              ],
            },
          ],
        },
      });
      const named = [
        { id: "private-id", name: "甲の新名" },
        { id: "public-id", name: "乙の新名" },
      ];
      // 名前は全件の一覧（completionTargets）から引く。実際の読込みと同じく両方に入れる。
      useCodexStore.setState({
        entries: named as CodexEntry[],
        completionTargets: named as CodexMatchRow[],
      });
    });
    afterEach(() => {
      visible.mockReset();
      vi.restoreAllMocks();
      editor.destroy();
    });

    it("送信本文には作者の @ と許可人物だけを残し、除外 ID の応答は表示しない", async () => {
      const originalBeat = editor.state.doc
        .nodeAt(findBeatById(editor, "b1")!.beatPos)!
        .toJSON();
      visible.mockResolvedValue({
        ids: ["public-id"],
        summaries: new Map(),
        suppressed: new Set(),
      });
      const { inferMentionRoles } = await vi.importActual<
        typeof import("./inferMentionRoles")
      >("./inferMentionRoles");
      inferMentionRolesMock.mockImplementation(inferMentionRoles);
      const send = vi
        .spyOn(chatApi, "sendChatMessageWithThinking")
        .mockResolvedValue({
          text: JSON.stringify({
            results: ["private-id", "public-id"].map((codexId) => ({
              codexId,
              role: "actor",
              confidence: 1,
            })),
          }),
          thinkingBlocks: [],
          inputTokens: 0,
          outputTokens: 0,
        });
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await runGeneration(result, ["待つ。"]);
      expect(send).toHaveBeenCalledOnce();
      const prompt = send.mock.calls[0][0][0].content;
      // 指示文の言及は、見せてよい項目の今の名前だけ。非公開の項目は保存された label を出さない。
      expect(prompt).toContain("@乙の新名");
      expect(prompt).not.toContain("旧名");
      expect(prompt).toContain("public-id");
      expect(prompt).toContain("乙の新名");
      expect(prompt).not.toContain("private-id");
      expect(prompt).not.toContain("甲の新名");
      expect(visible).toHaveBeenLastCalledWith(["private-id", "public-id"], {
        projectId: "p1",
        sceneId: "scene-1",
      });
      expect(useRoleSuggestionsStore.getState().byBeatId.b1).toMatchObject([
        { codexId: "public-id", name: "乙の新名", currentRole: "mentioned" },
      ]);
      expect(
        editor.state.doc.nodeAt(findBeatById(editor, "b1")!.beatPos)!.toJSON(),
      ).toEqual(originalBeat);
    });

    it("指示の言及の名前は、送る直前にも見せてよければ生成を送る", async () => {
      visible.mockResolvedValue({
        ids: ["public-id"],
        summaries: new Map(),
        suppressed: new Set(),
      });
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await runGeneration(result, ["待つ。"]);
      expect(
        invokeMock.mock.calls.filter(
          ([cmd]) => cmd === "send_inline_ai_stream",
        ),
      ).toHaveLength(1);
    });

    it("指示の言及の名前は、送る直前に見せてよくなくなれば送らない", async () => {
      // 作る時点では public-id が見せてよく、送る直前の判定では見せない。
      visible
        .mockResolvedValueOnce({
          ids: ["public-id"],
          summaries: new Map(),
          suppressed: new Set(),
        })
        .mockResolvedValue({
          ids: [],
          summaries: new Map(),
          suppressed: new Set(),
        });
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await act(async () => {
        await result.current.generate();
      });
      expect(
        invokeMock.mock.calls.filter(
          ([cmd]) => cmd === "send_inline_ai_stream",
        ),
      ).toHaveLength(0);
      expect(result.current.state.status).toBe("error");
    });

    it("隠した言及だけのビートを再生成しても、AI へ送らず今の生成文も変えない", async () => {
      // 生成文のあるビート。生成の経路で書いた生成文は、手で直した扱いにならない（再生成の確認も出ない）。
      ensureGeneratedBlock(editor, "b1");
      expect(
        appendBeatChunk(editor, "b1", "元の本文", {
          model: "test",
          traceId: "trace",
        }),
      ).toBe(true);
      const generated = findGeneratedBlockForBeat(editor, "b1");
      expect(generated).not.toBeNull();
      expect(editor.getText()).toContain("元の本文");
      expect(
        editor.state.doc.nodeAt(generated!.blockPos)?.attrs.modified,
      ).not.toBe(true);
      // 判定は両方の言及を見せないと返す。名前を組み立てると指示は空になる。
      visible.mockResolvedValue({
        ids: [],
        summaries: new Map(),
        suppressed: new Set(),
      });
      const before = editor.getJSON();
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await act(async () => {
        await result.current.generate(true);
      });
      // 指示 empty で停止：visible の呼出しと state.status で確認（別の gate ではない）。
      expect(visible).toHaveBeenCalled();
      expect(result.current.state.status).toBe("error");
      expect(
        invokeMock.mock.calls.filter(
          ([cmd]) => cmd === "send_inline_ai_stream",
        ),
      ).toHaveLength(0);
      expect(beforeBridgeMock).not.toHaveBeenCalled();
      expect(inferMentionRolesMock).not.toHaveBeenCalled();
      expect(editor.getJSON()).toEqual(before);
    });

    it("コピー先で通常生成しても同じ beatId のコピー元の提案は消さない", async () => {
      // 指示に本文を置く（言及だけの指示は、隠すと空になり生成を始めないため）。
      editor.commands.insertContentAt(
        findBeatById(editor, "b1")!.beatPos + 1,
        "岬で霧が出る。",
      );
      const copy = new Editor({
        extensions: editor.options.extensions,
        content: editor.getJSON(),
      });
      const original = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      const copied = renderHook(() => useBeatGeneration(copy, "b1", "scene-2"));
      const store = useRoleSuggestionsStore.getState();
      const response = [{ codexId: "public-id", role: "actor", confidence: 1 }];
      inferMentionRolesMock.mockResolvedValue(response);
      try {
        await runGeneration(original.result);
        const [first] = store.getActive("b1");
        expect(first.codexId).toBe("public-id");
        // 出所を持たない旧形式の項目も混ぜ、コピー先の新しい推定で失効させる。
        useRoleSuggestionsStore.setState({
          byBeatId: { b1: [first, { ...first, sceneId: undefined }] },
        });
        visible.mockResolvedValue({
          ids: [],
          summaries: new Map(),
          suppressed: new Set(),
        });
        await runGeneration(copied.result);
        expect(inferMentionRolesMock).toHaveBeenCalledTimes(1);
        expect(store.getActive("b1")).toEqual([first]);

        // コピー先の応答が、コピー元の次の推定より遅れても上書きしない。
        visible.mockResolvedValue({
          ids: ["public-id"],
          summaries: new Map(),
          suppressed: new Set(),
        });
        let resume!: () => void;
        inferMentionRolesMock.mockImplementationOnce(async () => {
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
          return response;
        });
        await runGeneration(copied.result);
        await runGeneration(original.result);
        await act(async () => resume());
        expect(store.getActive("b1").map((s) => s.sceneId)).toEqual([
          "scene-1",
          "scene-2",
        ]);
        visible.mockResolvedValue({
          ids: [],
          summaries: new Map(),
          suppressed: new Set(),
        });
        await runGeneration(original.result);
        expect(store.getActive("b1").map((s) => s.sceneId)).toEqual([
          "scene-2",
        ]);
      } finally {
        copy.destroy();
      }
    });

    it.each(["全員除外", "有効な応答なし"])(
      "通常生成で前回の提案を失効させる: %s",
      async (mode) => {
        // 指示に本文を置く（言及だけの指示は、隠すと空になり生成を始めないため）。
        editor.commands.insertContentAt(
          findBeatById(editor, "b1")!.beatPos + 1,
          "岬で霧が出る。",
        );
        inferMentionRolesMock.mockResolvedValue([
          { codexId: "private-id", role: "actor", confidence: 1 },
        ]);
        const { result } = renderHook(() =>
          useBeatGeneration(editor, "b1", "scene-1"),
        );
        const badges = render(
          createElement(RoleSuggestionBadges, { editor, beatId: "b1" }),
        );
        await runGeneration(result);
        const previous = badges.getByRole("button");
        act(() => previous.click());
        expect(badges.getAllByRole("button").length).toBeGreaterThan(1);
        visible.mockResolvedValue({
          ids: mode === "全員除外" ? [] : ["public-id"],
          summaries: new Map(),
          suppressed: new Set(),
        });
        await runGeneration(result);
        expect(inferMentionRolesMock).toHaveBeenCalledTimes(
          mode === "全員除外" ? 1 : 2,
        );
        expect(useRoleSuggestionsStore.getState().getActive("b1")).toEqual([]);
        expect(badges.queryAllByRole("button")).toEqual([]);
        badges.unmount();
      },
    );

    describe.each([
      "可視性の読取中",
      "監査開始前",
      "IPCキュー",
      "応答待ち",
    ] as const)("%s", (stage) => {
      it.each([
        "人物除外",
        "Phase除外",
        "場面切替",
        "ビート削除",
        "本文破棄",
        "同値の再読込",
        "時系列ラベルのみ",
        "場面の読む順",
        ...(stage === "IPCキュー"
          ? [
              "選択項目の再読で除外",
              "候補一覧で除外",
              "Baseの版変更",
              "Phaseの版変更",
              "場面の時系列",
              "autoの軸切替",
              "本文編集",
            ]
          : []),
      ])("%s を bridge と提案の境界で照合する", async (change) => {
        const { invoke } =
          await vi.importActual<typeof import("@/lib/tauri")>("@/lib/tauri");
        const { inferMentionRoles } = await vi.importActual<
          typeof import("./inferMentionRoles")
        >("./inferMentionRoles");
        const { sendChatMessageWithThinking: send } = chatApi;
        const { settings } = useAiSettingsStore.getState();
        useAiSettingsStore.setState({
          settings: {
            ...DEFAULT_AI_SETTINGS,
            provider: "openrouter",
            model: "gpt-5.6",
          },
        });
        const previousPhaseState = usePhaseStore.getState();
        const scene = {
          ...useTreeStore.getState().nodes[0],
          storyTimeOrder: "a0",
        };
        const anchor = {
          ...scene,
          id: "anchor",
          sortOrder: "a1",
          storyTimeOrder: "a1",
        };
        const temporal = [
          "時系列ラベルのみ",
          "場面の読む順",
          "場面の時系列",
          "autoの軸切替",
        ].includes(change);
        if (temporal) {
          previousPhaseState.setResolutionMode(
            change === "autoの軸切替"
              ? "auto"
              : change === "場面の時系列"
                ? "story"
                : "reading",
          );
          // auto は読む順と時系列が逆。別の場面を未配置にすると読む順に戻る。
          if (change === "autoの軸切替") anchor.sortOrder = "Zz";
          previousPhaseState.recomputeSceneOrder([scene, anchor]);
        }
        const phase = {
          id: "ph",
          version: 1,
          anchorNodeId: temporal ? anchor.id : "scene-1",
          contextModeOverride: temporal ? "hidden" : "mentioned",
        } as CodexEntryPhase;
        usePhaseStore.setState({ phasesByEntry: { "public-id": [phase] } });
        const { selectedEntry, completionTargets, entries } =
          useCodexStore.getState();
        const target = entries.find((e) => e.id === "public-id")!;
        let currentScene = "scene-1";
        const { result } = renderHook(() =>
          useBeatGeneration(
            editor,
            "b1",
            "scene-1",
            { kind: "tree", storage: "database", id: "scene-1" },
            (key) => key?.id === currentScene,
          ),
        );
        const mutate = vi.fn(() => {
          switch (change) {
            case "時系列ラベルのみ":
              previousPhaseState.recomputeSceneOrder([
                { ...scene, storyTimeLabel: "朝" },
                anchor,
              ]);
              break;
            case "場面の読む順":
              previousPhaseState.recomputeSceneOrder([
                scene,
                { ...anchor, sortOrder: "Zz" },
              ]);
              break;
            case "場面の時系列":
              previousPhaseState.recomputeSceneOrder([
                scene,
                { ...anchor, storyTimeOrder: "Zz" },
              ]);
              break;
            case "autoの軸切替":
              // 並びの対象外の孤児でも live/scheduled の網羅率は変わる。
              previousPhaseState.recomputeSceneOrder([
                scene,
                anchor,
                {
                  ...scene,
                  id: "orphan",
                  parentId: "none",
                  storyTimeOrder: null,
                },
              ]);
              break;
            case "場面切替":
              currentScene = "scene-2";
              break;
            case "ビート削除":
              expect(deleteBeatOnly(editor, "b1")).toBe(true);
              break;
            case "本文破棄":
              expect(clearBeatContent(editor, "b1")).toBe(true);
              break;
            case "人物除外":
            case "同値の再読込":
              useCodexStore.setState(({ entries }) => ({
                entries: entries.map((e) =>
                  e.id === "public-id" && change === "人物除外"
                    ? { ...e, contextMode: "hidden" }
                    : { ...e },
                ),
              }));
              if (change === "人物除外") break;
              // 同じ版・指定の新しい Phase オブジェクトでも推定を止めない。
              usePhaseStore.setState({
                phasesByEntry: { "public-id": [{ ...phase }] },
              });
              break;
            case "選択項目の再読で除外":
              useCodexStore.setState({
                selectedEntry: { ...target, contextMode: "hidden" },
              });
              break;
            case "候補一覧で除外":
              useCodexStore.setState({
                completionTargets: [{ ...target, contextMode: "hidden" }],
              });
              break;
            case "Baseの版変更":
              useCodexStore.setState({ entries: [{ ...target, version: 2 }] });
              break;
            case "Phaseの版変更":
              usePhaseStore.setState({
                phasesByEntry: { "public-id": [{ ...phase, version: 2 }] },
              });
              break;
            case "本文編集": {
              const { blockPos } = findGeneratedBlockForBeat(editor, "b1")!;
              editor.view.dispatch(
                editor.state.tr.insertText("別", blockPos + 2),
              );
              break;
            }
            case "Phase除外":
              usePhaseStore.setState({
                phasesByEntry: {
                  "public-id": [{ ...phase, contextModeOverride: "hidden" }],
                },
              });
              break;
          }
        });
        auditMocks.begin.mockClear();
        auditMocks.cancel.mockClear();
        let releaseQueue!: () => void;
        const queued = new Promise<void>((resolve) => {
          releaseQueue = resolve;
        });
        const bridge = vi.fn(async (cmd: string) => {
          if (cmd === "busy_mutation") await queued;
          if (cmd === "send_chat_message" && stage === "応答待ち") mutate();
          return {
            ok: true,
            value: {
              blocks: [
                {
                  type: "text",
                  content:
                    '{"results":[{"codexId":"public-id","role":"actor","confidence":1}]}',
                },
              ],
              stopReason: "end_turn",
              inputTokens: 1,
              outputTokens: 1,
            },
          };
        });
        vi.stubGlobal("grimodex", { shell: "electron", invoke: bridge });
        const busy =
          stage === "IPCキュー"
            ? Array.from({ length: 4 }, () => invoke("busy_mutation"))
            : [];
        inferMentionRolesMock.mockImplementation(inferMentionRoles);
        vi.spyOn(chatApi, "sendChatMessageWithThinking").mockImplementation(
          (...args) => {
            if (stage === "監査開始前") mutate();
            return send(...args);
          },
        );
        auditMocks.complete.mockImplementationOnce(async () => {
          invokeMock.mockImplementation((cmd, args, guard) =>
            cmd === "send_chat_message" ? invoke(cmd, args, guard) : undefined,
          );
          visible.mockImplementationOnce(async () => {
            if (stage === "可視性の読取中") mutate();
            return {
              ids: ["public-id"],
              summaries: new Map(),
              suppressed: new Set(),
            };
          });
        });
        try {
          await runGeneration(result);
          if (stage === "IPCキュー") {
            await waitFor(() =>
              expect(
                invokeMock.mock.calls.some(
                  ([cmd]) => cmd === "send_chat_message",
                ),
              ).toBe(true),
            );
            expect(bridge.mock.calls.flat()).not.toContain("send_chat_message");
            mutate();
          }
          releaseQueue();
          await act(async () => {
            await inferMentionRolesMock.mock.results[0]?.value;
          });
          expect(mutate).toHaveBeenCalledOnce();
          const unchanged =
            change === "同値の再読込" || change === "時系列ラベルのみ";
          expect(
            bridge.mock.calls.filter(([cmd]) => cmd === "send_chat_message"),
          ).toHaveLength(unchanged || stage === "応答待ち" ? 1 : 0);
          expect(
            useRoleSuggestionsStore.getState().getActive("b1"),
          ).toHaveLength(unchanged ? 1 : 0);
          if (!unchanged && stage === "可視性の読取中")
            expect(inferMentionRolesMock).not.toHaveBeenCalled();
          if (!unchanged && stage === "監査開始前")
            expect(
              auditMocks.begin.mock.calls.map(([ctx]) => ctx.pathId),
            ).not.toContain("beat_role");
          if (!unchanged && stage === "IPCキュー")
            expect(auditMocks.cancel).toHaveBeenCalledWith(expect.anything(), {
              reason: "inline-ai-phase-body-blocked",
              metadata: {
                phase: "before-ipc-dispatch",
                providerDispatched: false,
              },
            });
        } finally {
          releaseQueue();
          await Promise.all(busy);
          vi.unstubAllGlobals();
          usePhaseStore.setState(previousPhaseState, true);
          useCodexStore.setState({ selectedEntry, completionTargets });
          useAiSettingsStore.setState({ settings });
        }
      });
    });

    it.each(["全員除外", "判定失敗"])("%s なら送信しない", async (mode) => {
      auditMocks.complete.mockImplementationOnce(async () => {
        if (mode === "判定失敗")
          visible.mockRejectedValueOnce(new Error("判定失敗"));
        else
          visible.mockResolvedValueOnce({
            ids: [],
            summaries: new Map(),
            suppressed: new Set(),
          });
      });
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await runGeneration(result);
      expect(inferMentionRolesMock).not.toHaveBeenCalled();
      expect(useRoleSuggestionsStore.getState().byBeatId.b1).toBeUndefined();
    });

    it("言語取得は可視性の読取より先に済ませ、判定後の指示と mention を使う", async () => {
      const { inferMentionRoles } = await vi.importActual<
        typeof import("./inferMentionRoles")
      >("./inferMentionRoles");
      inferMentionRolesMock.mockImplementation(inferMentionRoles);
      const send = vi
        .spyOn(chatApi, "sendChatMessageWithThinking")
        .mockResolvedValue({ text: "{}", thinkingBlocks: [] });
      auditMocks.complete.mockImplementationOnce(async () => {
        visible.mockImplementationOnce(async (ids) => {
          const { beatPos } = findBeatById(editor, "b1")!;
          // 古い mention を取り消し、残した人物の指定を変更する。
          const tr = editor.state.tr.delete(beatPos + 1, beatPos + 2);
          const pos = beatPos + 1;
          tr.setNodeMarkup(pos, undefined, {
            ...tr.doc.nodeAt(pos)!.attrs,
            role: "actor",
          });
          editor.view.dispatch(tr);
          return { ids: [...ids], summaries: new Map(), suppressed: new Set() };
        });
      });
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1"),
      );
      await runGeneration(result);
      expect(send).toHaveBeenCalledOnce();
      expect(
        vi.mocked(getProject).mock.invocationCallOrder.at(-1)!,
      ).toBeLessThan(visible.mock.invocationCallOrder.at(-1)!);
      expect(inferMentionRolesMock.mock.calls[0][0]).toMatchObject({
        // 見せてよい言及は、保存された label ではなく今の名前で出す。
        beatInstructions: "@乙の新名",
        mentions: [{ codexId: "public-id", currentRole: "actor" }],
      });
    });

    it.each([
      "文書切替",
      "ビート削除",
      "本文破棄",
      "設定OFF",
      "editor破棄",
      "reset",
    ])("判定を待つ間の %s では送信も提案もしない", async (change) => {
      let resume!: () => void;
      const pending = new Promise<void>((resolve) => {
        resume = resolve;
      });
      auditMocks.complete.mockImplementationOnce(async () => {
        visible.mockImplementationOnce(async (ids) => {
          await pending;
          return {
            ids: [...ids],
            summaries: new Map(),
            suppressed: new Set(),
          };
        });
      });
      let current = true;
      const { result } = renderHook(() =>
        useBeatGeneration(editor, "b1", "scene-1", null, () => current),
      );
      inferMentionRolesMock.mockResolvedValue([
        { codexId: "public-id", role: "actor", confidence: 1 },
      ]);
      await runGeneration(result);
      if (change === "文書切替") current = false;
      if (change === "ビート削除") {
        const beat = findBeatById(editor, "b1")!;
        editor.commands.deleteRange({
          from: beat.beatPos,
          to: beat.beatPos + beat.beatSize,
        });
      }
      if (change === "本文破棄")
        expect(clearBeatContent(editor, "b1")).toBe(true);
      if (change === "設定OFF")
        useSettingsStore.setState((s) => ({
          cache: { ...s.cache, "beat.inferRoles": "false" },
        }));
      if (change === "editor破棄") editor.destroy();
      if (change === "reset") act(() => result.current.reset());
      await act(async () => resume());
      expect(inferMentionRolesMock).not.toHaveBeenCalled();
      expect(useRoleSuggestionsStore.getState().byBeatId.b1).toBeUndefined();
    });
  });

  it("生成中に hidden にした Phase ではビートの役割推論を始めない", async () => {
    const documentKey = {
      kind: "codex",
      id: "entry",
      phaseId: "phase",
    } as const;
    const phase = {
      id: documentKey.phaseId,
      entryId: documentKey.id,
      contextModeOverride: "mentioned",
    } as CodexEntryPhase;
    const previousPhases = usePhaseStore.getState().phasesByEntry;
    const { completionTargets } = useCodexStore.getState();
    useCodexStore.setState({
      completionTargets: [
        {
          id: documentKey.id,
          name: "項目",
          type: "character",
          aliases: null,
          excludedAliases: null,
          contextMode: "always",
        },
      ],
    });
    usePhaseStore.setState({ phasesByEntry: { entry: [phase] } });
    const read = vi
      .spyOn(phaseApi, "getPhase")
      .mockReset()
      .mockResolvedValue(phase);
    auditMocks.complete.mockImplementationOnce(async () => {
      usePhaseStore.setState({
        phasesByEntry: { entry: [{ ...phase, contextModeOverride: "hidden" }] },
      });
    });
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "entry", documentKey),
    );
    try {
      await runGeneration(result);
      expect(inferMentionRolesMock).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      editor.destroy();
      useCodexStore.setState({ completionTargets });
      usePhaseStore.setState({ phasesByEntry: previousPhases });
    }
  });

  it("mention が 0 件のとき inferMentionRoles を呼ばない", async () => {
    // extractBeatMentionsMock already returns [] by default.
    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    await runGeneration(result);

    // Give a tick for any async work.
    await act(async () => {
      await Promise.resolve();
    });

    expect(inferMentionRolesMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("beat.inferRoles が OFF のとき API を呼ばない", async () => {
    useSettingsStore.setState((s) => ({
      cache: { ...s.cache, "beat.inferRoles": "false" },
    }));
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    await runGeneration(result);

    await act(async () => {
      await Promise.resolve();
    });

    expect(inferMentionRolesMock).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("beat が削除済みのとき setSuggestions を呼ばない（孤立チェック）", async () => {
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "mentioned" },
    ]);
    // Controlled promise — resolves only when we call resolveInference.
    let resolveInference!: (
      v: { codexId: string; role: string; confidence: number }[],
    ) => void;
    inferMentionRolesMock.mockReturnValue(
      new Promise((res) => {
        resolveInference = res;
      }),
    );

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );

    let pending: Promise<void>;
    await act(async () => {
      pending = result.current.generate();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.state.status).toBe("generating"));
    await act(async () => {
      emit("inline-ai:stream-chunk", {
        delta: "散文テキスト",
        block_type: "text",
      });
      emit("inline-ai:stream-done", {
        stop_reason: "end_turn",
        input_tokens: 0,
        output_tokens: 0,
      });
      await pending!;
    });
    await waitFor(() => expect(result.current.state.status).toBe("idle"));

    // Delete the beat from the doc while inference is in flight.
    const beat = findBeatById(editor, "b1");
    if (beat) {
      const tr = editor.state.tr;
      tr.delete(beat.beatPos, beat.beatPos + beat.beatSize);
      editor.view.dispatch(tr);
    }

    // Resolve inference now that the beat is gone.
    await act(async () => {
      resolveInference([{ codexId: "c1", role: "actor", confidence: 0.9 }]);
      await Promise.resolve();
    });

    expect(useRoleSuggestionsStore.getState().byBeatId["b1"]).toBeUndefined();
    editor.destroy();
  });

  it("信頼度しきい値未満・同 role の提案はフィルタされる", async () => {
    extractBeatMentionsMock.mockReturnValue([
      { beatId: "b1", codexId: "c1", role: "actor" }, // same role
      { beatId: "b1", codexId: "c2", role: "mentioned" }, // low confidence
    ]);
    inferMentionRolesMock.mockResolvedValue([
      { codexId: "c1", role: "actor", confidence: 0.9 }, // same role → excluded
      { codexId: "c2", role: "target", confidence: 0.5 }, // below 0.7 → excluded
    ]);

    const editor = createEditorWithBeat("b1");
    const { result } = renderHook(() =>
      useBeatGeneration(editor, "b1", "scene-1"),
    );
    await runGeneration(result);

    await waitFor(() => expect(inferMentionRolesMock).toHaveBeenCalled());

    const suggestions = useRoleSuggestionsStore.getState().byBeatId["b1"];
    expect(suggestions).toBeUndefined();
    editor.destroy();
  });

  describe("ビートの本文の参照元", () => {
    const key = { kind: "codex", id: "entry", phaseId: "phase" } as const;
    let editor: Editor;
    let rows: CodexEntryPhase[];
    let hook: ReturnType<typeof renderBeat>;
    function renderBeat() {
      return renderHook(() => useBeatGeneration(editor, "b1", "entry", key));
    }
    function save() {
      rows = rows.map((p) =>
        p.id === key.phaseId
          ? { ...p, contentOverride: JSON.stringify(editor.getJSON()) }
          : p,
      );
      usePhaseStore.setState({ phasesByEntry: { entry: rows } });
    }
    function hide(id = "S", where = "両方") {
      const next = rows.map((p) =>
        p.id === id ? { ...p, contextModeOverride: "hidden" } : p,
      );
      if (where !== "store") rows = next;
      if (where !== "getPhase")
        usePhaseStore.setState({ phasesByEntry: { entry: next } });
    }
    function sent() {
      return invokeMock.mock.calls.filter(
        ([cmd]) => cmd === "send_inline_ai_stream",
      ).length;
    }
    function gate() {
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { wait, release };
    }

    beforeEach(() => {
      vi.clearAllMocks();
      getNode.mockReset().mockResolvedValue({ nodeType: "scene" });
      const previous = usePhaseStore.getState();
      const { completionTargets } = useCodexStore.getState();
      const { settings } = useAiSettingsStore.getState();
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
      editor = createEditorWithBeat("b1");
      const ids = ["Q", "S", key.phaseId];
      const [scene] = useTreeStore.getState().nodes;
      previous.recomputeSceneOrder(
        ids.map((id, n) => ({ ...scene, id, sortOrder: `a${n}` })),
      );
      rows = ids.map(
        (id) =>
          ({
            id,
            entryId: key.id,
            anchorNodeId: id,
            contextModeOverride: "always",
            contentOverride:
              id === key.phaseId ? null : JSON.stringify(editor.getJSON()),
          }) as CodexEntryPhase,
      );
      usePhaseStore.setState({ phasesByEntry: { entry: rows } });
      recordLoadedPhaseBodySource(key, "S");
      const read = vi
        .spyOn(phaseApi, "getPhase")
        .mockImplementation(async (id) => rows.find((p) => p.id === id));
      hook = renderBeat();
      return () => {
        hook.unmount();
        editor.destroy();
        read.mockRestore();
        usePhaseStore.setState(previous);
        useCodexStore.setState({ completionTargets });
        useAiSettingsStore.setState({ settings });
      };
    });

    async function prepare(stage: string) {
      const note = gate();
      const project = gate();
      const audit = gate();
      getNode.mockReturnValueOnce(note.wait);
      vi.mocked(getProject).mockImplementationOnce(async () => {
        await project.wait;
        return undefined;
      });
      auditMocks.dispatched.mockImplementationOnce(async () => {
        await audit.wait;
      });
      if (stage === "IPC 待ち")
        beforeBridgeMock.mockImplementationOnce(() => hide());
      await act(async () => {
        const result = hook.result.current.generate();
        expect(getNode).toHaveBeenCalledOnce();
        if (stage === "本文の前") save();
        if (stage === "分割")
          adoptPeerBodySource(key, { bodySourcePhaseId: "Q" });
        note.release();
        await vi.waitFor(() => expect(getProject).toHaveBeenCalledOnce());
        if (stage !== "本文の前") save();
        project.release();
        await vi.waitFor(() =>
          expect(auditMocks.dispatched).toHaveBeenCalledOnce(),
        );
        if (stage !== "IPC 待ち") hide(stage === "分割" ? "Q" : "S");
        audit.release();
        await result;
        if (sent()) emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      });
      expect({
        sent: sent(),
        cancel: auditMocks.cancel.mock.calls.length,
        listeners: listeners.size,
      }).toEqual({ sent: 0, cancel: 1, listeners: 0 });
      expect(auditMocks.complete).not.toHaveBeenCalled();
      expect(auditMocks.fail).not.toHaveBeenCalled();
      expect(findGeneratedBlockForBeat(editor, "b1")).toBeFalsy();
    }

    it.each(["監査待ち", "IPC 待ち"])(
      "準備の間に保存した生成も、押した時の参照元を確かめる（%s）",
      prepare,
    );
    it("本文を読む前に保存した生成も、押した時の参照元を確かめる", () =>
      prepare("本文の前"));
    it("本文を読む時に替わっていた参照元も確かめる", () => prepare("分割"));

    it("自分の本文を保存した後に押した再生成は送る", async () => {
      await runGeneration(hook.result);
      expect(sent()).toBe(1);
      save();
      hide();
      await act(async () => {
        await hook.result.current.generate(true);
        emit("inline-ai:stream-done", { stop_reason: "end_turn" });
      });
      expect(sent()).toBe(2);
      expect(auditMocks.complete).toHaveBeenCalledTimes(2);
      expect(auditMocks.cancel).not.toHaveBeenCalled();
      expect(listeners.size).toBe(0);
    });

    it.each(["store", "getPhase", "IPC 待ち"])(
      "役割推定も同じ参照元を確かめる（%s）",
      async (stage) => {
        extractBeatMentionsMock.mockReturnValue([
          { beatId: "b1", codexId: "c1", role: "mentioned" },
        ]);
        auditMocks.complete.mockImplementationOnce(async () => {
          save();
          if (stage !== "IPC 待ち") hide("S", stage);
        });
        if (stage !== "IPC 待ち") {
          await runGeneration(hook.result);
          expect(sent()).toBe(1);
          expect(listeners.size).toBe(0);
          expect(auditMocks.cancel).not.toHaveBeenCalled();
          expect(inferMentionRolesMock).not.toHaveBeenCalled();
          return;
        }
        const { inferMentionRoles } = await vi.importActual<
          typeof import("./inferMentionRoles")
        >("./inferMentionRoles");
        const { invoke } =
          await vi.importActual<typeof import("@/lib/tauri")>("@/lib/tauri");
        inferMentionRolesMock.mockImplementation(inferMentionRoles);
        invokeMock.mockImplementation((cmd, args, guard) =>
          cmd === "send_chat_message" ? invoke(cmd, args, guard) : undefined,
        );
        const queue = gate();
        const bridge = vi.fn(async (cmd: string) => {
          if (cmd === "busy_mutation") await queue.wait;
          return { ok: true, value: { blocks: [], stopReason: "end_turn" } };
        });
        vi.stubGlobal("grimodex", { shell: "electron", invoke: bridge });
        const pending = Array.from({ length: 4 }, () =>
          invoke("busy_mutation"),
        );
        try {
          await runGeneration(hook.result);
          await vi.waitFor(() =>
            expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toContain(
              "send_chat_message",
            ),
          );
          expect(bridge.mock.calls.flat()).not.toContain("send_chat_message");
          hide();
          queue.release();
          await inferMentionRolesMock.mock.results[0].value;
          expect({
            sent: bridge.mock.calls.filter(
              ([cmd]) => cmd === "send_chat_message",
            ).length,
            cancel: auditMocks.cancel.mock.calls.length,
            listeners: listeners.size,
          }).toEqual({ sent: 0, cancel: 1, listeners: 0 });
        } finally {
          queue.release();
          await Promise.all(pending);
          vi.unstubAllGlobals();
        }
      },
    );
  });
});
