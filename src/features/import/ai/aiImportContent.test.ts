// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { validateAgentProseMirrorJson } from "@/features/agent-writes/richTextInput";
import { readCheckedStoredBody } from "@/features/editor/document/readStoredBody";
import { aiSummaryDoc, originalContent } from "./aiImportContent";

interface Node {
  type: string;
  text?: string;
  marks?: { type: string; attrs?: { source?: string } }[];
  content?: Node[];
}

const texts = (json: string): string[] =>
  (JSON.parse(json) as Node).content!.map((block) =>
    (block.content ?? [])
      .map((node) => (node.type === "hardBreak" ? "\n" : (node.text ?? "")))
      .join(""),
  );

const sources = (json: string): (string | undefined)[] => {
  const found: (string | undefined)[] = [];
  const visit = (node: Node): void => {
    if (node.type === "text") {
      found.push(
        node.marks?.find(({ type }) => type === "authorship")?.attrs?.source,
      );
    }
    node.content?.forEach(visit);
  };
  visit(JSON.parse(json) as Node);
  return found;
};

describe("originalContent", () => {
  it("字下げ・空行・行末の空白を変えず、作者不明として記録する", () => {
    const lines = [
      "",
      "　朝だった。",
      "",
      "「おはよう」  ",
      "　<b>太字</b>",
      "",
    ];
    const json = originalContent(lines, "text");
    expect(texts(json)).toEqual([
      "　朝だった。",
      "",
      "「おはよう」  ",
      "　<b>太字</b>",
    ]);
    expect(new Set(sources(json))).toEqual(new Set(["unknown"]));
    expect(() => validateAgentProseMirrorJson(json)).not.toThrow();
  });

  it("Markdown でも字下げと改行と空行の文字を失わない", () => {
    const lines = ["　朝だった。", "　彼は*走った*。", "", "　夜。"];
    const json = originalContent(lines, "markdown");
    expect(texts(json).join("\n")).toBe("　朝だった。\n　彼は走った。\n　夜。");
    expect(new Set(sources(json))).toEqual(new Set(["unknown"]));
    expect(() => validateAgentProseMirrorJson(json)).not.toThrow();
  });

  it.each([
    ["参照の定義", "[memo]: 伏線のメモ"],
    ["コメント", "<!-- あとで直す -->"],
    ["知らないタグ", "<foo>bar</foo>"],
    ["空白 4 つの字下げ", "    四字下げ"],
  ])("Markdown で隠れる文字（%s）があれば、書いたまま残す", (_, line) => {
    const json = originalContent(["# 題", "", line], "markdown");
    expect(texts(json)).toEqual(["# 題", "", line]);
  });

  it("飛び番号の箇条書きは、番号を振り直さずに書いたまま残す", () => {
    const lines = ["1. プロローグ", "3. 決戦"];
    expect(texts(originalContent(lines, "markdown"))).toEqual(lines);
  });

  it.each([
    ["画像", "![顔](a.png)"],
    ["未完了のタスク", "- [ ] 名前を決める"],
  ])(
    "Codex と断片の編集欄が開けない要素（%s）は、書いたまま残す",
    (_, line) => {
      const lines = ["# 零", "", line];
      const detail = originalContent(lines, "markdown", "detail");
      expect(texts(detail)).toEqual(lines);
      expect(readCheckedStoredBody(detail).readable).toBe(true);
      // The scene editor has both, so a scene keeps the formatting.
      expect(originalContent(lines, "markdown")).toContain('"heading"');
    },
  );

  it("隠れる文字がない Markdown は書式を保つ", () => {
    const lines = [
      "# 第一章",
      "",
      "**太字**と[リンク](https://example.com/a)。",
      "",
      "1. 一つ目",
      "2. 二つ目",
      "",
      "- 項目 &amp; 記号",
    ];
    const doc = JSON.parse(originalContent(lines, "markdown")) as Node;
    expect(doc.content!.map(({ type }) => type)).toEqual([
      "heading",
      "paragraph",
      "orderedList",
      "bulletList",
    ]);
  });
});

it("AI が書いた説明は、AI の印を付けた概要にする", () => {
  const json = aiSummaryDoc("王国の騎士。\n左利き。", "model-x");
  expect(texts(json)).toEqual(["王国の騎士。", "左利き。"]);
  expect(sources(json)).toEqual(["ai", "ai"]);
});
