import { describe, expect, it } from "vitest";
import { buildAgentPayloadMessages } from "./chatAgentPayloadMessages";

describe("エージェント送信のメッセージ組み立て", () => {
  it("先頭の system と末尾の user の間に、履歴を入力順で整形して挟む", () => {
    const history = Object.freeze([
      Object.freeze({ role: "system", content: "過去の指示" } as const),
      Object.freeze({
        role: "user",
        content: "  <tool_call>ユーザーの本文</tool_call>\n",
      } as const),
      Object.freeze({
        role: "assistant",
        content:
          "前半\n<tool_call>呼び出し</tool_call>\n<tool_response>結果</tool_response>\n後半",
      } as const),
      Object.freeze({ role: "assistant", content: "  応答\n" } as const),
    ]);

    expect(
      buildAgentPayloadMessages({
        systemPrompt: "  今回の指示\n",
        history,
        content: "  追記\n",
      }),
    ).toStrictEqual([
      { role: "system", content: "  今回の指示\n" },
      { role: "user", content: "  <tool_call>ユーザーの本文</tool_call>\n" },
      { role: "assistant", content: "前半\n\n後半" },
      { role: "assistant", content: "  応答\n" },
      { role: "user", content: "  追記\n" },
    ]);
  });

  it("system プロンプトが空なら省き、空の user 本文も末尾へ積む", () => {
    expect(
      buildAgentPayloadMessages({
        systemPrompt: "",
        history: [{ role: "system", content: "過去の指示" }],
        content: "",
      }),
    ).toStrictEqual([{ role: "user", content: "" }]);
  });
});
