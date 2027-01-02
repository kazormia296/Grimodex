import { expect, it } from "vitest";
import { en, ja } from "@/../electron/test-fixtures/fieldAuthorityRefusal";
import { chatTurnMastraEngine } from "./chatTurnMastraEngine";

it.each([ja, en])(
  "断りの行を画面で一般のエラーに置き換えない: %s",
  (resultSummary) => {
    const result = chatTurnMastraEngine.toAgentLoopResult(
      {},
      {
        finalText: "",
        stoppedReason: "completed",
        citations: [],
        finalThinkingBlocks: [],
        usage: { totalTokens: 0, tokensIn: null, tokensOut: null, cost: null },
        toolCallRecords: [
          { name: "update_event", params: {}, resultSummary, tokensUsed: 0 },
        ],
      },
    );
    expect(result.toolCallRecords[0]?.resultSummary).toBe(resultSummary);
  },
);
