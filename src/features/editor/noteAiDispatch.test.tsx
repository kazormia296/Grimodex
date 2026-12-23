// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { invoke } from "@/lib/tauri";
import i18next from "@/lib/i18n";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { createInlineAbDispatcher } from "@/features/ab-test/abDispatchers";
import { NoteContextControls } from "./NoteContextControls";
import { GeneratedProseBlockNode } from "./GeneratedProseBlockNode";
import { SceneBeatNode } from "./SceneBeatNode";
import { generateInlineAi } from "./inlineAi/inlineAiApi";
import { setInlineAiCodexSources } from "./inlineAi/inlineAiBodySources";
import { bindInlineAiPrompt } from "./inlineAi/inlineAiPhaseBody";
import { useBeatGeneration } from "./beat/useBeatGeneration";
import { generateBeatOnce } from "./beat/generateBeatOnce";
import { generateBeatAlternative } from "./beat/generateBeatAlternative";
import { generateBeatsFromSynopsis } from "./beat/generateBeatsFromSynopsis";
import { inferMentionRoles } from "./beat/inferMentionRoles";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import { appendBeatChunk, ensureGeneratedBlock } from "./beat/insertBeatStream";
import { useSynopsisSuggestionStore } from "./synopsisSuggestionStore";

vi.mock("@/lib/tauri", { spy: true });
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: async (input: object) => ({
    ...input,
    expectedWorkspacePath: "/test.gdx",
    operationId: "operation",
    executionId: "execution",
    parentExecutionId: null,
    startedAt: 1,
  }),
  markAiAuditDispatched: vi.fn(),
  recordAiAuditPartials: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  cancelAiAuditExecution: vi.fn(),
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/attribution/generationLogApi", () => ({
  insertGenerationLog: vi.fn(),
  serializePromptMessages: JSON.stringify,
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
const updateNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({
  getNode: async () => ({ nodeType: "note", contextMode: "mentioned" }),
  updateNode,
  loadSceneContent: async () => "本文",
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: { getState: () => ({ create: vi.fn() }) },
}));

const key = { kind: "tree", id: "note", storage: "database" } as const;
const workspace = { path: "/test.gdx", openRevision: 1 };
const note = {
  id: key.id,
  projectId: "project",
  nodeType: "note",
  contextMode: "mentioned",
  title: "題",
  synopsis: "あらすじ",
} as TreeNodeData;
const stream = "send_inline_ai_stream";
const chat = "send_chat_message";
const updateSynopsis = vi.fn();
const operations = [
  "通常",
  "A/B",
  "本文",
  "再生成",
  "未配置",
  "役割推定",
  "別案",
  "あらすじからビート",
  "あらすじの提案",
] as const;
type Operation = (typeof operations)[number];

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId(note.projectId);
  setCurrentWorkspaceIdentity(workspace);
  useWorkspaceStore.setState({
    activeWorkspacePath: workspace.path,
    workspaceSwitchInProgress: false,
  });
  useTreeStore.setState({
    nodes: [note],
    projectId: note.projectId,
    updateSynopsis,
  });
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useUnplacedBeatsStore.getState().clearScene(key.id);
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

function start(
  operation: Operation,
  editor: Editor,
  generate: (retry: boolean) => Promise<void>,
) {
  const onError = toast.error;
  switch (operation) {
    case "通常":
      return generateInlineAi(
        {
          id: "continue",
          mode: "insert",
          label: "続ける",
          description: "",
          needsSelection: false,
        },
        setInlineAiCodexSources(
          {
            projectTitle: "作品",
            sceneTitle: "題",
            sceneText: "本文",
            codexSummaries: "",
          },
          { summaries: new Map() },
        ),
        vi.fn(),
        new AbortController().signal,
        "ja",
        key,
      );
    case "A/B": {
      const message = { role: "user", content: "本文" };
      setInlineAiCodexSources(message, { summaries: new Map() });
      return createInlineAbDispatcher(note.projectId)(
        bindInlineAiPrompt([message], key),
        {},
        {
          operationId: "op",
          projectId: note.projectId,
          expectedWorkspacePath: workspace.path,
          slotIndex: 0,
          configFingerprint: "a",
        },
      );
    }
    case "本文":
    case "再生成":
      return generate(operation === "再生成");
    case "未配置":
      return generateBeatOnce(
        editor,
        useUnplacedBeatsStore.getState().getBeats(key.id)[0],
        key.id,
      );
    case "役割推定":
      return inferMentionRoles({
        beatInstructions: "指示",
        generatedProse: "本文",
        documentKey: key,
        mentions: [{ codexId: "c1", name: "名前", currentRole: "mentioned" }],
      });
    case "別案":
      return generateBeatAlternative(editor, "b1", key.id, { onError }, key);
    case "あらすじからビート":
      return generateBeatsFromSynopsis(key.id, { onError });
    case "あらすじの提案": {
      useSynopsisSuggestionStore.getState().propose(key.id);
      const { generate, pending } = useSynopsisSuggestionStore.getState();
      return generate(pending!);
    }
  }
}

async function run(operation: Operation, change: () => void, blocked: boolean) {
  const info = vi.spyOn(toast, "info");
  const error = vi.spyOn(toast, "error");
  const editor = new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark,
      SceneBeatNode,
      GeneratedProseBlockNode,
    ],
    content: "<p>本文</p>",
  });
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: "sceneBeat",
    attrs: { id: "b1" },
    content: [{ type: "text", text: "指示" }],
  });
  if (operation === "再生成") {
    ensureGeneratedBlock(editor, "b1");
    appendBeatChunk(editor, "b1", "元の本文", {
      model: "test",
      traceId: "trace",
    });
  }
  const store = useUnplacedBeatsStore.getState();
  store.setBeats(
    key.id,
    [
      {
        id: "b2",
        beatType: "free",
        pov: null,
        collapsed: false,
        content: [{ type: "text", text: "指示" }],
      },
    ],
    "load",
  );
  const before = editor.getJSON();
  const beats = store.getBeats(key.id);
  const hook = renderHook(() => useBeatGeneration(editor, "b1", key.id, key));
  const listeners = new Map<string, (payload: unknown) => void>();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const bridge = vi.fn(async (cmd: string) => {
    if (cmd === "busy_mutation") await gate;
    if (cmd === stream) {
      listeners.get("inline-ai:stream-chunk")?.({
        streamId: "execution",
        block_type: "text",
        delta: '{"beats":[]}',
      });
      listeners.get("inline-ai:stream-done")?.({
        streamId: "execution",
        stop_reason: "end_turn",
        input_tokens: 1,
        output_tokens: 1,
      });
    }
    return {
      ok: true,
      value: {
        blocks: [{ type: "text", content: "概要" }],
        stopReason: "end_turn",
        inputTokens: 1,
        outputTokens: 1,
      },
    };
  });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    invoke: bridge,
    listen: (name: string, listener: (payload: unknown) => void) => {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    },
  });
  const busy = Array.from({ length: 4 }, () => invoke("busy_mutation"));
  const sends = () =>
    bridge.mock.calls.filter(([cmd]) => cmd === stream || cmd === chat);
  let result: unknown;
  try {
    await act(async () => {
      const response = start(
        operation,
        editor,
        hook.result.current.generate,
      ).catch((e: unknown) => e);
      try {
        const command =
          operation === "役割推定" || operation === "あらすじの提案"
            ? chat
            : stream;
        await vi.waitFor(
          () =>
            expect(vi.mocked(invoke).mock.calls.map(([cmd]) => cmd)).toContain(
              command,
            ),
          { timeout: 5000 },
        );
        expect(sends()).toHaveLength(0);
        change();
      } finally {
        resume();
        await Promise.all(busy);
        result = await response;
        await vi.waitFor(() => expect(listeners.size).toBe(0), {
          timeout: 5000,
        });
      }
    });
    expect(sends()).toHaveLength(blocked ? 0 : 1);
    expect(recordAiUsage).toHaveBeenCalledTimes(blocked ? 0 : 1);
    expect(error).not.toHaveBeenCalled();
    if (blocked) {
      if (operation === "未配置") {
        expect(editor.getJSON().content).toEqual([
          ...(before.content ?? []),
          {
            type: "sceneBeat",
            attrs: expect.objectContaining({ id: beats[0].id }),
            content: beats[0].content,
          },
          { type: "paragraph" },
        ]);
        expect(store.getBeats(key.id)).toEqual([]);
      } else {
        expect(editor.getJSON()).toEqual(before);
        expect(store.getBeats(key.id)).toEqual(beats);
      }
      expect(updateSynopsis).not.toHaveBeenCalled();
    }
    return { info, result };
  } finally {
    hook.unmount();
    editor.destroy();
  }
}

it.each(operations)(
  "%s: 送信待ちの間に除外したノートは送らない",
  async (operation) => {
    const { info } = await run(
      operation,
      () => {
        useTreeStore.setState({ nodes: [{ ...note, contextMode: "hidden" }] });
      },
      true,
    );
    expect(info).toHaveBeenCalledExactlyOnceWith(
      i18next.t("inlineAi.noteHidden"),
      { id: "inlineAi.noteHidden" },
    );
  },
);

it.each(operations)("%s: 公開のままなら一度送る", async (operation) => {
  await run(operation, () => {}, false);
});

it("除外を保存中に別のノートに切り替えると切替先の保存値を表示する", async () => {
  const other = { ...note, id: "other", contextMode: "always" } as TreeNodeData;
  useTreeStore.setState({ nodes: [note, other] });
  let finish!: () => void;
  updateNode.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  const view = render(<NoteContextControls nodeId={key.id} />);
  const selector = () => view.getByTestId("context-mode-selector");
  try {
    fireEvent.change(selector(), { target: { value: "hidden" } });
    expect(selector()).toHaveValue("hidden");
    view.rerender(<NoteContextControls nodeId={other.id} />);
    expect(selector()).toHaveValue("always");
  } finally {
    await act(async () => finish());
    view.unmount();
  }
});

it.each(["通常", "未配置"] as const)(
  "%s: 除外を保存中は送らず、保存に失敗したら元の設定に戻る",
  async (operation) => {
    let reject!: (reason: Error) => void;
    updateNode.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const view = render(<NoteContextControls nodeId={key.id} />);
    const selector = view.getByTestId("context-mode-selector");
    const { info } = await run(
      operation,
      () => {
        fireEvent.change(selector, { target: { value: "hidden" } });
        expect(updateNode).toHaveBeenCalledExactlyOnceWith(key.id, {
          contextMode: "hidden",
        });
      },
      true,
    );
    expect(info).toHaveBeenCalledOnce();
    expect(selector).toHaveValue("hidden");
    await act(async () => reject(new Error("保存失敗")));
    expect(selector).toHaveValue("mentioned");
    vi.clearAllMocks();
    await run(operation, () => {}, false);
    view.unmount();
  },
);

it("A/B は送信待ちの間に本文の提案がオフになると方針の文を返す", async () => {
  const { result } = await run(
    "A/B",
    () => {
      useProjectStore.setState(({ projects }) => ({
        projects: projects.map((p) => ({
          ...p,
          aiPolicy:
            '{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}',
        })),
      }));
    },
    true,
  );
  expect(result).toEqual({
    ok: false,
    error: i18next.t("aiPolicy.disabledReason.policy"),
  });
});
