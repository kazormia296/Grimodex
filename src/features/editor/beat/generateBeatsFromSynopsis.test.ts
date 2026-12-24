// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { loadInlineAiTransport } from "../inlineAi/inlineAiStreamLoader";
import { loadSingleShotTransport } from "@/features/chat/lazyTransportApi";

type ListenHandler = (payload: unknown) => void;
const listeners = new Map<string, ListenHandler>();
const invokeMock = vi.fn();
const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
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
  invoke: (...args: unknown[]) => invokeMock(...args),
  listen: vi.fn(async (eventName: string, handler: ListenHandler) => {
    listeners.set(eventName, handler);
    return () => {
      if (listeners.get(eventName) === handler) listeners.delete(eventName);
    };
  }),
}));

const addBeatMock = vi.fn();
vi.mock("@/features/editor/beat/unplacedBeatsStore", () => ({
  useUnplacedBeatsStore: {
    getState: () => ({ addBeat: addBeatMock, getBeats: () => [] }),
  },
}));

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: {
    getState: () => ({
      projectId: "p1",
      nodes: [
        {
          id: "scene-1",
          projectId: "p1",
          parentId: null,
          nodeType: "scene",
          title: "第1話",
          synopsis: "主人公が旅立ちの決断をする場面。",
          sortOrder: "a0",
          storyTimeOrder: null,
          storyTimeLabel: null,
          povCharacterId: null,
          locationId: null,
          status: null,
          createdAt: "2026-01-01",
        },
      ],
    }),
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
import i18next from "@/lib/i18n";

vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({
      activeWorkspaceName: "テスト作品",
      activeWorkspacePath: "/workspace/test.gdx",
      workspaceSwitchInProgress: false,
    }),
  },
}));

import { generateBeatsFromSynopsis } from "./generateBeatsFromSynopsis";
import { seedWritableProject } from "@/test-utils/writableProject";
import { useProjectStore } from "@/features/project/projectStore";

function emit(event: string, payload: unknown) {
  listeners.get(event)?.({
    streamId: "execution-test",
    ...(payload as Record<string, unknown>),
  });
}

let streamDispatched: Promise<void>;
async function waitForStreamListeners() {
  // 送信が始まるまではバックエンドからイベントは届かない。
  await streamDispatched;
  expect(listeners.has("inline-ai:stream-chunk")).toBe(true);
  expect(listeners.has("inline-ai:stream-done")).toBe(true);
  expect(listeners.has("inline-ai:stream-error")).toBe(true);
}

const validJson = JSON.stringify({
  beats: [
    { beatType: "free", instructions: "主人公が決断する" },
    { beatType: "dialogue", instructions: "友人との別れの会話" },
  ],
});

describe("generateBeatsFromSynopsis", () => {
  // 初回送信で順に読む二つのモジュールの変換が混雑時に長引くため、試験とは別に待つ。
  beforeAll(async () => {
    await Promise.all([loadInlineAiTransport(), loadSingleShotTransport()]);
  }, 30_000);

  beforeEach(() => {
    listeners.clear();
    invokeMock.mockReset();
    streamDispatched = new Promise<void>((resolve) => {
      invokeMock.mockImplementation(async (command) => {
        if (command === "send_inline_ai_stream") resolve();
      });
    });
    addBeatMock.mockReset();
    seedWritableProject();
  });

  it("除外ノートの要旨からはビートを提案しない", async () => {
    const { toast } = await import("sonner");
    const info = vi.spyOn(toast, "info");
    getNode.mockResolvedValueOnce({ nodeType: "note", contextMode: "hidden" });
    const onStart = vi.fn();
    const onDone = vi.fn();
    await generateBeatsFromSynopsis("scene-1", { onStart, onDone });
    expect(onDone).toHaveBeenCalledOnce();
    expect(onStart).not.toHaveBeenCalled();
    expect(
      invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
    ).toBe(false);
    expect(info).toHaveBeenCalledWith(expect.any(String), {
      id: "inlineAi.noteHidden",
    });
    info.mockRestore();
  });

  it("本文の提案がオフの作品では AI を呼ばず、ビートを足さない", async () => {
    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) => ({
        ...project,
        aiPolicy:
          '{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}',
      })),
    }));
    const onDone = vi.fn();
    await generateBeatsFromSynopsis("scene-1", { onDone });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(
      invokeMock.mock.calls.some(
        ([command]) => command === "send_inline_ai_stream",
      ),
    ).toBe(false);
    expect(addBeatMock).not.toHaveBeenCalled();
  });

  it("生成の途中で本文の提案がオフになったら、ビートを足さない", async () => {
    const onDone = vi.fn();
    const promise = generateBeatsFromSynopsis("scene-1", { onDone });
    await waitForStreamListeners();
    useProjectStore.setState((state) => ({
      projects: state.projects.map((project) => ({
        ...project,
        aiPolicy:
          '{"preset":"off","toggles":{"chat":false,"bodyWrite":false,"analysis":false}}',
      })),
    }));
    emit("inline-ai:stream-chunk", { delta: validJson, block_type: "text" });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });
    await promise;
    expect(addBeatMock).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("ストリーム完了後に addBeat が各ビートごとに呼ばれる", async () => {
    const onDone = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onDone });
    await waitForStreamListeners();

    emit("inline-ai:stream-chunk", {
      delta: validJson,
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).toHaveBeenCalledTimes(2);
    const firstCall = addBeatMock.mock.calls[0];
    expect(firstCall[0]).toBe("scene-1");
    expect(firstCall[1]).toMatchObject({
      beatType: "free",
      content: [{ type: "text", text: "主人公が決断する" }],
    });
    const secondCall = addBeatMock.mock.calls[1];
    expect(secondCall[1]).toMatchObject({
      beatType: "dialogue",
      content: [{ type: "text", text: "友人との別れの会話" }],
    });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("英語の作品で指示文の読込に失敗したら、送らずに onError で止まる", async () => {
    vi.mocked(getProject).mockResolvedValueOnce({ language: "en" } as never);
    englishPrompts.unloaded = true;
    const onError = vi.fn();
    try {
      await generateBeatsFromSynopsis("scene-1", { onError });
      expect(onError).toHaveBeenCalledWith(
        i18next.t("chat.englishPromptsUnavailable"),
      );
      expect(
        invokeMock.mock.calls.some(([cmd]) => cmd === "send_inline_ai_stream"),
      ).toBe(false);
      expect(addBeatMock).not.toHaveBeenCalled();
    } finally {
      englishPrompts.unloaded = false;
    }
  });

  it("synopsis が空の場合は何もしない（存在しないシーンIDで確認）", async () => {
    // Using a scene ID that has no matching node — synopsis resolves to ""
    await generateBeatsFromSynopsis("scene-no-synopsis");

    expect(invokeMock).not.toHaveBeenCalled();
    expect(addBeatMock).not.toHaveBeenCalled();
  });

  it("JSON が不正な場合は onError が呼ばれ addBeat は呼ばれない", async () => {
    const onError = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onError });
    await waitForStreamListeners();

    emit("inline-ai:stream-chunk", {
      delta: "これは JSON ではありません",
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("beats 配列が存在しない JSON の場合は onError が呼ばれる", async () => {
    const onError = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onError });
    await waitForStreamListeners();

    emit("inline-ai:stream-chunk", {
      delta: JSON.stringify({ something: "else" }),
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
  });

  it("不正な beatType は free にフォールバックする", async () => {
    const promise = generateBeatsFromSynopsis("scene-1");
    await waitForStreamListeners();

    emit("inline-ai:stream-chunk", {
      delta: JSON.stringify({
        beats: [{ beatType: "invalid_type", instructions: "テスト" }],
      }),
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).toHaveBeenCalledOnce();
    expect(addBeatMock.mock.calls[0][1]).toMatchObject({ beatType: "free" });
  });

  it("ストリームエラー時は onError が呼ばれ addBeat は呼ばれない", async () => {
    const onError = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onError });
    await waitForStreamListeners();

    emit("inline-ai:stream-error", { message: "API error" });

    await promise;

    expect(addBeatMock).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("API error");
  });

  it("onStart が呼ばれる", async () => {
    const onStart = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onStart });
    await waitForStreamListeners();

    expect(onStart).toHaveBeenCalledOnce();

    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });
    await promise;
  });

  it("markdown フェンスで囲まれた JSON も正しくパースできる", async () => {
    const onDone = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onDone });
    await waitForStreamListeners();

    const fencedJson = "```json\n" + validJson + "\n```";
    emit("inline-ai:stream-chunk", {
      delta: fencedJson,
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("前置きテキスト付きの JSON もブレース抽出でパースできる", async () => {
    const onDone = vi.fn();

    const promise = generateBeatsFromSynopsis("scene-1", { onDone });
    await waitForStreamListeners();

    const withPreamble = "以下が提案です:\n" + validJson;
    emit("inline-ai:stream-chunk", {
      delta: withPreamble,
      block_type: "text",
    });
    emit("inline-ai:stream-done", {
      stop_reason: "end_turn",
      input_tokens: 0,
      output_tokens: 0,
    });

    await promise;

    expect(addBeatMock).toHaveBeenCalledTimes(2);
    expect(onDone).toHaveBeenCalledOnce();
  });
});
