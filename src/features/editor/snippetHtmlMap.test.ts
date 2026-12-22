// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  acceptedIds,
  cases,
  checkAccepted,
  read,
} from "./__tests__/snippetHtmlMapCases";

describe("断片 HTML の旧 UTF-16 と実 reader の文字位置", () => {
  it("受理ケースの欠落・照合漏れがない", () => {
    expect(Object.keys(cases.accepted).sort()).toEqual([...acceptedIds].sort());
  });

  // happy-dom が '<' を含むコメントの後の文字を落とす例は Chromium 側で検査する。
  it.each(acceptedIds.filter((id) => id !== "comment-with-lt"))(
    "%s",
    checkAccepted,
  );

  it("深さの上限でも同じ位置を指す", () => {
    const doc = read(
      "<blockquote>".repeat(63) + "<p>X</p>" + "</blockquote>".repeat(63),
    );
    expect(doc.textBetween(64, 65)).toBe("X");
  });

  it("保留ケースの ID の欠落・置き換えがない", () => {
    expect(Object.keys(cases.held).sort()).toEqual([
      "ambiguous-entity",
      "ambiguous-span",
      "attribute-noncharacter",
      "authorship-length",
      "authorship-override",
      "authorship-string-id",
      "authorship-string-model",
      "bad-atom-tail",
      "beat",
      "broken-attr",
      "comment-control",
      "decoded-cr",
      "decoded-crlf",
      "duplicate-attr",
      "early-comment-end",
      "empty-beat-id",
      "empty-mark",
      "empty-mention-label",
      "empty-quote",
      "eof-before-close-name",
      "eof-before-open-name",
      "eof-before-root-close-name",
      "heading-with-nul",
      "implicit-paragraph-end",
      "indentation",
      "late-comment-nul",
      "late-extra-close",
      "late-mention-ids",
      "late-mismatch",
      "late-modified",
      "late-open",
      "late-unsupported",
      "leading-close",
      "leading-incomplete-block",
      "leading-incomplete-inline",
      "leading-inline",
      "leading-space",
      "long-reference",
      "mention-unread-id",
      "mixed-case-close",
      "mixed-case-code-close",
      "mixed-case-mention-close",
      "mixed-case-open",
      "mixed-case-pre-close",
      "mixed-case-scene-break-close",
      "mixed-code",
      "numeric-noncharacter",
      "numeric-remap",
      "omitted-paragraph-at-eof",
      "omitted-paragraph-before-paragraph",
      "omitted-paragraph-before-parent-end",
      "plain-prefix-with-nul",
      "raw-lf",
      "ruby",
      "style",
      "unclosed-code",
      "unconfirmed-atom-children",
      "unfinished-comment",
      "unknown-mention-kind",
      "unknown-mention-role",
    ]);
  });

  // reader が読めることと、修復・正規化なしで旧端点を確定できることは別。
  it.each(Object.entries(cases.held))("保留した %s の実際の読み方", (_, c) => {
    const doc = read(c.html);
    if ("readerText" in c) expect(doc.textContent).toBe(c.readerText);
    if ("node" in c) {
      const names: string[] = [];
      doc.descendants((node) => {
        names.push(node.type.name);
      });
      expect(names).toContain(c.node);
    }
  });
});
