import { describe, expect, it, vi, beforeEach } from "vitest";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { DEFAULT_SETTINGS } from "@/features/settings/types";

const mockSendChatMessageWithThinking = vi.hoisted(() => vi.fn());

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: mockSendChatMessageWithThinking,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

// 英語の指示文の「未読込」と「読込の失敗」だけを、この試験の中で作る（実体は読込み済みのまま）。
const englishPrompts = vi.hoisted(() => ({ unloaded: false }));
vi.mock("@/prompts/index", async (original) => {
  const actual = await original<typeof import("@/prompts/index")>();
  return {
    ...actual,
    englishPromptsPending: (lang: string) =>
      englishPrompts.unloaded
        ? lang === "en"
        : actual.englishPromptsPending(lang),
    ensurePromptsForLanguage: async (
      lang: Parameters<typeof actual.ensurePromptsForLanguage>[0],
    ) => {
      if (englishPrompts.unloaded && lang === "en") {
        throw new Error("英語の指示文の読込に失敗");
      }
      return actual.ensurePromptsForLanguage(lang);
    },
  };
});
// 作品の言語だけを、試験ごとに変えられるようにする（既定は ja で、従来と同じ経路）。
const mockGetProject = vi.hoisted(() =>
  vi.fn(async () => ({ language: "ja" })),
);
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: mockGetProject,
}));

import { proposePastSetups, type ProposeRequest } from "./api";

const operation = {
  projectId: "p",
  expectedWorkspacePath: "/workspace",
  resourceId: "foreshadow_propose_past_setups",
  operationId: "operation",
};

describe("proposePastSetups", () => {
  beforeEach(() => {
    mockSendChatMessageWithThinking.mockReset();
    useSettingsStore.setState({ cache: { ...DEFAULT_SETTINGS } });
  });

  it("英語の作品で指示文の読込に失敗したら、送信せずに止まる", async () => {
    mockGetProject.mockResolvedValueOnce({ language: "en" });
    englishPrompts.unloaded = true;
    try {
      await expect(
        proposePastSetups(
          {
            intent: "古井戸の秘密が後半で明かされる",
            payoffSceneId: "scene-9",
            payoffExcerpt: "井戸の底から王家の印章が見つかった。",
            pastScenes: [
              {
                sceneId: "scene-1",
                title: "第一章",
                excerpt: "古井戸の描写がある。",
                orderIndex: 1,
              },
            ],
            relatedCodex: [],
          },
          operation,
        ),
      ).rejects.toThrow();
    } finally {
      englishPrompts.unloaded = false;
    }
    expect(mockSendChatMessageWithThinking).not.toHaveBeenCalled();
  });

  it("returns parsed candidates from JSON response", async () => {
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: JSON.stringify({
        candidates: [
          {
            sceneId: "scene-1",
            kind: "designated_existing",
            existingExcerpt: "古井戸の底に冷たい風が吹いた。",
            rationale: "井戸と終盤の秘密の接続を作れるため",
            predictedStrength: "subtle",
          },
        ],
      }),
      thinkingBlocks: [],
    });

    const req: ProposeRequest = {
      intent: "古井戸の秘密が後半で明かされる",
      payoffSceneId: "scene-9",
      payoffExcerpt: "井戸の底から王家の印章が見つかった。",
      pastScenes: [
        {
          sceneId: "scene-1",
          title: "第一章",
          excerpt: "古井戸の描写がある。",
          orderIndex: 1,
        },
      ],
      relatedCodex: [],
    };

    const result = await proposePastSetups(req, operation);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      sceneId: "scene-1",
      kind: "designated_existing",
      predictedStrength: "subtle",
    });
  });

  it("returns empty list when response is not valid JSON", async () => {
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: "候補はありません。",
      thinkingBlocks: [],
    });

    const req: ProposeRequest = {
      intent: "意図",
      payoffSceneId: "scene-9",
      payoffExcerpt: "本文",
      pastScenes: [],
      relatedCodex: [],
    };

    await expect(proposePastSetups(req, operation)).resolves.toEqual([]);
  });

  it("検出済みの概要を提案のプロンプトに平文で渡す", async () => {
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: '{"candidates":[]}',
    });
    const req = {
      intent: "テスト",
      payoffSceneId: "scene-1",
      payoffExcerpt: "一行目",
      pastScenes: [],
      relatedCodex: [
        {
          id: "c-1",
          name: "テスト項目",
          summary: "テストの概要",
        },
      ],
    };
    await proposePastSetups(req, operation);

    const prompt =
      mockSendChatMessageWithThinking.mock.calls[0]?.[0][0].content;
    expect(prompt).toContain("- テスト項目: テストの概要");
    expect(prompt).not.toContain('"type":"doc"');
  });

  it("includes foreshadow custom prompt instruction from settings", async () => {
    useSettingsStore.setState({
      cache: {
        ...DEFAULT_SETTINGS,
        "aiPrompt.custom.foreshadow": "小物描写を優先して伏線候補を作る",
      },
    });
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: JSON.stringify({ candidates: [] }),
      thinkingBlocks: [],
    });

    const req: ProposeRequest = {
      intent: "意図",
      payoffSceneId: "scene-9",
      payoffExcerpt: "本文",
      pastScenes: [],
      relatedCodex: [],
    };

    await proposePastSetups(req, operation);

    const calledWith = mockSendChatMessageWithThinking.mock.calls[0]?.[0];
    expect(calledWith).toBeDefined();
    const prompt = calledWith[0].content as string;
    expect(prompt).toContain("【追加指示】");
    expect(prompt).toContain("小物描写を優先して伏線候補を作る");
  });
});
