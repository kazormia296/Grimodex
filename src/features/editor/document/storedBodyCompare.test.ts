// @vitest-environment happy-dom
/**
 * 保存された本文と欄の doc を比べる共通の判定（canonicalStoredBody）。
 * 同じ文は同じ文字列になり、違う内容は違う文字列になる。
 */
import { describe, expect, it } from "vitest";
import { createSnippetDraftBase } from "@/features/snippets/snippetDraftRestore";
import { canonicalStoredBody } from "./storedBodyCompare";

const paragraph = (text: string, marks?: object[]) => ({
  type: "paragraph",
  content: [{ type: "text", text, ...(marks ? { marks } : {}) }],
});

const doc = (...content: object[]) => JSON.stringify({ type: "doc", content });

describe("canonicalStoredBody", () => {
  it("断片の下書きだけは、タグ例を文字のまま照合する", () => {
    const content = "<p> は段落、<br> は改行";
    const escaped = "<p>&lt;p&gt; は段落、&lt;br&gt; は改行</p>";
    const base = createSnippetDraftBase(
      { id: "s", projectId: "p", title: "題", content },
      { kind: "snippet", id: "s" },
    );
    expect(base.same("content", escaped)).toBe(true);
    expect(base.same("content", "<p> は段落、<br> は改行</p>")).toBe(false);
    expect(canonicalStoredBody(content)).not.toBe(canonicalStoredBody(escaped));
  });

  it("途中の空の段落が違えば違う", () => {
    expect(canonicalStoredBody("甲\n乙")).not.toBe(
      canonicalStoredBody("甲\n\n乙"),
    );
  });

  it.each([
    ["平文", "甲\n"],
    ["保存済みの HTML", "<p>甲</p><p></p>"],
    ["欄の doc", doc(paragraph("甲"), { type: "paragraph" })],
  ])("末尾だけの空の段落は同じ（%s）", (_form, raw) => {
    expect(canonicalStoredBody(raw)).toBe(canonicalStoredBody("甲"));
  });

  it("保存済みの HTML と、同じ文の欄の doc は同じ", () => {
    expect(canonicalStoredBody("<p>甲</p>")).toBe(
      canonicalStoredBody(doc(paragraph("甲"))),
    );
  });

  it("出典の印の model だけが違う doc は違う", () => {
    const attributed = (attrs: Record<string, unknown>) =>
      canonicalStoredBody(
        doc(paragraph("甲", [{ type: "authorship", attrs }])),
      );
    const base = { source: "ai", model: "provider/model-a" };

    expect(attributed(base)).not.toBe(
      attributed({ ...base, model: "provider/model-b" }),
    );
    // 対照：既定値は書いても書かなくても同じ（印が schema を通っている）。
    expect(attributed({ ...base, manualOverride: false })).toBe(
      attributed(base),
    );
  });

  it.each(["", null, "{}"])("%j は空の本文", (raw) => {
    expect(canonicalStoredBody(raw)).toBe("");
  });

  it("content が配列でない壊れた doc は、例外にせず生の文字を返す", () => {
    const broken = '{"type":"doc","content":5}';

    expect(canonicalStoredBody(broken)).toBe(broken);
  });
});
