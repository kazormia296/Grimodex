import { expect, it } from "vitest";
import { buildInitialAgentRunCheckpoint } from "./agentRunCheckpoint.js";

const input = {
  userMessageId: "user",
  userMessage: "  作者の本文 e\u0301\r\n",
  assistantMessageId: "assistant",
  w0: {
    userCreatedAt: "2026-12-03T03:00:00.000Z",
    assistantCreatedAt: "2026-12-03T03:00:00.001Z",
    turn: {
      activeSceneId: "scene-1",
      effectiveSceneId: null,
      mentionedSceneIds: ["scene-2", "scene-1"],
      mentionedCodexIds: ["codex"],
      commandInstruction: "  指示  ",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
  },
};

const digest =
  "7559816de35e84979c91fbd7d646c562814767b918a2510013bf95e8b7589421";

it("チェックポイント v1 の JSON と digest を固定し、許可された欄だけを写す", () => {
  const privateFields = {
    systemPrompt: "対象外のシステム指示",
    injectedContent: "対象外の注入本文",
    tools: ["対象外のツール"],
    routeSnapshot: { url: "対象外の URL" },
    apiKey: "対象外のキー",
    conversation: ["対象外の過去の会話"],
    initialCodexRefs: [{ entryId: "対象外の設定資料", version: 7 }],
  };
  const result = buildInitialAgentRunCheckpoint({
    ...input,
    ...privateFields,
    w0: {
      ...input.w0,
      ...privateFields,
      turn: { ...input.w0.turn, ...privateFields },
      limits: { ...input.w0.limits, ...privateFields },
    },
  });
  const expected = {
    v: 1,
    route: "legacy",
    origin: {
      user: {
        id: "user",
        content: "  作者の本文 e\u0301\r\n",
        createdAt: "2026-12-03T03:00:00.000Z",
        mentionedSceneIds: ["scene-2", "scene-1"],
      },
      assistant: { id: "assistant", createdAt: "2026-12-03T03:00:00.001Z" },
    },
    turn: {
      activeSceneId: "scene-1",
      effectiveSceneId: null,
      mentionedSceneIds: ["scene-2", "scene-1"],
      mentionedCodexIds: ["codex"],
      commandInstruction: "  指示  ",
    },
    limits: { tokenBudget: 19_200, maxToolCalls: 12, maxUserQuestions: 8 },
    counters: {
      totalCalls: 0,
      userQuestionCalls: 0,
      totalTokens: 0,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { calls: 0, chars: 0 },
      tokensIn: null,
      tokensOut: null,
      cost: null,
    },
    conversation: [],
    phase: "awaiting_response",
    question: null,
  };
  expect(result?.checkpoint).toEqual(expected);
  expect(result?.digest).toBe(digest);
  expect(result?.checkpoint.origin.user.mentionedSceneIds).not.toBe(
    result?.checkpoint.turn.mentionedSceneIds,
  );
});

it("入力のキー順を変えても digest が一致する", () => {
  const { turn, limits } = input.w0;
  const reversed = {
    ...input,
    w0: {
      limits: {
        maxUserQuestions: limits.maxUserQuestions,
        maxToolCalls: limits.maxToolCalls,
        tokenBudget: limits.tokenBudget,
      },
      turn: {
        commandInstruction: turn.commandInstruction,
        mentionedCodexIds: turn.mentionedCodexIds,
        mentionedSceneIds: turn.mentionedSceneIds,
        effectiveSceneId: turn.effectiveSceneId,
        activeSceneId: turn.activeSceneId,
      },
      assistantCreatedAt: input.w0.assistantCreatedAt,
      userCreatedAt: input.w0.userCreatedAt,
    },
  };
  expect(buildInitialAgentRunCheckpoint(reversed)?.digest).toBe(digest);
});
