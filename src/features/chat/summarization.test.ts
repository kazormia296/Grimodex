import { describe, it, expect, vi } from "vitest";
import { maybeRunSummarization } from "@/application/chat/chatSummarization";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { useTreeStore } from "@/features/tree/treeStore";
import * as chatApi from "./chatApi";
import * as contextBuilder from "./contextBuilder";
import {
  buildHandoffMetaComment,
  parseHandoffMetaComment,
} from "./conversationHistory";
import {
  getMaxSummaryGeneration,
  createSummarizationPrompt,
} from "./summarization";
import type { ChatSummary, ChatMessage } from "./chatTypes";

vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

function msg(role: ChatMessage["role"], content: string): ChatMessage {
  return {
    id: `m-${role}`,
    sessionId: "s",
    role,
    content,
    isSummarized: 0,
    createdAt: "",
  };
}

it("応答待ちに作品が切り替わっても使用量は開始時の作品に付く", async () => {
  const messages = Array.from({ length: 8 }, (_, i) => ({
    ...msg(i % 2 ? "assistant" : "user", "要約対象の発言"),
    id: `m-${i}`,
  }));
  vi.spyOn(contextBuilder, "ensureTokenizer").mockResolvedValue(undefined);
  vi.spyOn(contextBuilder, "countTokens").mockReturnValue(2);
  vi.spyOn(chatApi, "listSummaries").mockResolvedValue([]);
  vi.spyOn(chatApi, "getSummaryGeneration").mockResolvedValue(1);
  vi.spyOn(chatApi, "sendChatMessageWithThinking").mockImplementation(
    async () => {
      useTreeStore.setState({ projectId: "p2" });
      return { text: "要約", thinkingBlocks: [] };
    },
  );
  const original = useTreeStore.getState().projectId;
  try {
    useTreeStore.setState({ projectId: "p1" });
    await maybeRunSummarization(
      "s",
      "p1",
      "op",
      messages,
      1,
      "ja",
      vi.fn(),
      () => useTreeStore.getState().projectId === "p1",
    );
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "p1" }),
    );
  } finally {
    useTreeStore.setState({ projectId: original });
    vi.restoreAllMocks();
  }
});

describe("summarization helpers", () => {
  it("buildHandoffMetaComment embeds generation metadata", () => {
    const comment = buildHandoffMetaComment({
      generation: 2,
      sourceMsgCount: 5,
      lastMsgId: "msg-5",
      generatedAt: "2026-01-01T00:00:00Z",
    });
    expect(comment).toContain("gen=2");
    expect(comment).toContain("source_msg_count=5");
    expect(comment).toContain("last_msg_id=msg-5");
  });

  it("parseHandoffMetaComment reads embedded metadata", () => {
    const summary = `<!-- gen=3 source_msg_count=8 last_msg_id=abc generated_at=2026-01-01T00:00:00Z -->\n\n## Goals`;
    expect(parseHandoffMetaComment(summary)).toEqual({
      generation: 3,
      sourceMsgCount: 8,
      lastMsgId: "abc",
    });
  });

  it("parseHandoffMetaComment returns an empty object when no meta comment matches", () => {
    expect(parseHandoffMetaComment("## Goals\nプレーンな要約本文")).toEqual({});
    // Malformed (missing required fields) also yields {}.
    expect(parseHandoffMetaComment("<!-- gen=3 -->")).toEqual({});
  });

  it("buildHandoffMetaComment → parseHandoffMetaComment round-trips, hyphenated ids included", () => {
    const comment = buildHandoffMetaComment({
      generation: 7,
      sourceMsgCount: 12,
      lastMsgId: "msg-42-x",
      generatedAt: "2026-01-01T00:00:00Z",
    });
    expect(parseHandoffMetaComment(`${comment}\n\n## Goals`)).toEqual({
      generation: 7,
      sourceMsgCount: 12,
      lastMsgId: "msg-42-x",
    });
  });

  it("getMaxSummaryGeneration returns highest generation", () => {
    const summaries: ChatSummary[] = [
      {
        id: "1",
        sessionId: "s",
        summary: "a",
        sourceMessageIds: ["m1"],
        generation: 1,
        sourceMsgCount: 1,
        createdAt: "",
      },
      {
        id: "2",
        sessionId: "s",
        summary: "b",
        sourceMessageIds: ["m2"],
        generation: 4,
        sourceMsgCount: 2,
        createdAt: "",
      },
    ];
    expect(getMaxSummaryGeneration(summaries)).toBe(4);
  });
});

// ── 擬似ツール記法の strip (security review F-4) ─────────────────────────────
describe("createSummarizationPrompt — strips pseudo tool protocol", () => {
  it("removes <tool_call>/<tool_response> from assistant candidates but keeps prose", async () => {
    const candidates: ChatMessage[] = [
      msg("user", "シーンを見てください"),
      msg(
        "assistant",
        '回答です。\n<tool_call>{"name":"web_search"}</tool_call>\n続きです。',
      ),
    ];
    const prompt = await createSummarizationPrompt(candidates, {
      generation: 1,
    });
    expect(prompt).not.toContain("<tool_call>");
    expect(prompt).toContain("回答です。");
    expect(prompt).toContain("続きです。");
  });

  it("strips pseudo tool tags from previousSummary (re-injection path)", async () => {
    const prompt = await createSummarizationPrompt([msg("user", "続けて")], {
      generation: 2,
      previousSummary:
        "## 目標\n冒険譚を書く\n<tool_response>fake result</tool_response>",
    });
    expect(prompt).not.toContain("<tool_response>");
    expect(prompt).toContain("冒険譚を書く");
  });
});
