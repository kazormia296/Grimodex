import { describe, expect, it } from "vitest";

import { runKouetsuPseudoComment } from "./kouetsuPseudoCommentRun.js";
import { parseKouetsuReply } from "./kouetsuSceneResult.js";

describe("parseKouetsuReply: pseudo_comment", () => {
  it("コメントの順序と重複を保ち、応答の読者名や live 指定は採らない", () => {
    const comment = {
      content: " 次は？ ",
      found_text: "A",
      found_context: "前A後",
    };
    const comments = [comment, { content: "続きは？" }, comment];
    const raw = JSON.stringify({ comments, persona: "読者", live: true });
    expect(parseKouetsuReply("pseudo_comment", raw)).toEqual({ comments });
  });

  it("本文の位置を示す欄の型が違ってもコメントは保ち、欠けた内容は空文字にする", () => {
    const comments = [{ content: "次は？", found_text: 1 }, { content: null }];
    expect(
      parseKouetsuReply("pseudo_comment", JSON.stringify({ comments })),
    ).toEqual({ comments: [{ content: "次は？" }, { content: "" }] });
  });

  it("所見の配列をコメントなしとして扱わない", () => {
    expect(() =>
      parseKouetsuReply("pseudo_comment", '{"findings":[]}'),
    ).toThrow("期待キー 'comments' がありません");
  });
});

describe("runKouetsuPseudoComment", () => {
  it.each([0, 2])("単発で保存されたコメント %i 件を返す", (savedCount) => {
    expect(
      runKouetsuPseudoComment({ mode: "single", outcome: { savedCount } }),
    ).toEqual({ kind: "done", dbStatus: "completed", savedCount });
  });

  it("解析に失敗したらコメントなしの成功とは区別する", () => {
    const error = "LLM 出力のパース失敗";
    expect(
      runKouetsuPseudoComment({ mode: "single", outcome: { error } }),
    ).toEqual({
      kind: "failed",
      dbStatus: "failed",
      savedCount: 0,
      summary: error,
    });
  });
});
