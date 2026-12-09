import { describe, expect, it, vi, beforeEach } from "vitest";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { DEFAULT_SETTINGS } from "@/features/settings/types";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

const mockSendChatMessageWithThinking = vi.hoisted(() => vi.fn());

vi.mock("@/features/chat/chatApi", () => ({
  sendChatMessageWithThinking: mockSendChatMessageWithThinking,
}));

import { proposePastSetups, type ProposeRequest } from "./api";

describe("proposePastSetups", () => {
  beforeEach(() => {
    mockSendChatMessageWithThinking.mockReset();
    useSettingsStore.setState({ cache: { ...DEFAULT_SETTINGS } });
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

    const result = await proposePastSetups(req);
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

    await expect(proposePastSetups(req)).resolves.toEqual([]);
  });

  it("文書の概要を提案のプロンプトに平文で渡す", async () => {
    mockSendChatMessageWithThinking.mockResolvedValue({
      text: '{"candidates":[]}',
    });
    await proposePastSetups({
      intent: "テスト",
      payoffSceneId: "scene-1",
      payoffExcerpt: "一行目",
      pastScenes: [],
      relatedCodex: [
        {
          id: "c-1",
          name: "テスト項目",
          summary: summaryDocFromPlain("テストの概要"),
        },
      ],
    });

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

    await proposePastSetups(req);

    const calledWith = mockSendChatMessageWithThinking.mock.calls[0]?.[0];
    expect(calledWith).toBeDefined();
    const prompt = calledWith[0].content as string;
    expect(prompt).toContain("【追加指示】");
    expect(prompt).toContain("小物描写を優先して伏線候補を作る");
  });
});
