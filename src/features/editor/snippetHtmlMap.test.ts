// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/snippet_html_map.json";
import { centralSchema, readStoredBody } from "./document/readStoredBody";

function read(raw: string) {
  const doc = centralSchema().nodeFromJSON(readStoredBody(raw));
  doc.check();
  return doc;
}

const nodes = {
  "marks-and-entities": ["paragraph", "paragraph", "hardBreak"],
  "paragraph-spaces": ["paragraph", "paragraph"],
  "scene-break": ["paragraph", "sceneBreak", "paragraph"],
  mention: ["paragraph", "mention"],
  "generated-prose": ["generatedProseBlock", "paragraph", "paragraph"],
  code: ["codeBlock", "paragraph"],
} satisfies Record<keyof typeof cases.accepted, string[]>;

describe("断片 HTML の旧 UTF-16 と実 reader の文字位置", () => {
  it("受理ケースの欠落・照合漏れがない", () => {
    expect(Object.keys(cases.accepted).sort()).toEqual(
      Object.keys(nodes).sort(),
    );
  });

  it.each(Object.entries(cases.accepted))("%s", (id, parts) => {
    const html = parts
      .map((part) => (typeof part === "string" ? part : part.raw))
      .join("");
    const expected = parts.filter((part) => typeof part !== "string");
    const actual: { pm: number; text: string; kind: string }[] = [];
    const structure: string[] = [];
    read(html).descendants((node, pos) => {
      if (!node.isText) {
        structure.push(node.type.name);
        return;
      }
      const marks = node.marks.map((mark) => mark.type.name);
      const kind = marks.includes("authorship")
        ? "Covered"
        : marks.includes("code")
          ? "Excluded"
          : "Free";
      if (id === "marks-and-entities" && pos === 2) {
        expect(marks.sort()).toEqual(["bold", "italic"]);
      }
      for (const text of node.text!) {
        actual.push({ pm: pos, text, kind });
        pos += text.length;
      }
    });
    expect(structure).toEqual(nodes[id as keyof typeof nodes]);
    expect(actual).toEqual(
      expected.map(({ pm, text, kind }) => ({ pm, text, kind })),
    );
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

  it("深さの上限でも同じ位置を指す", () => {
    const doc = read(
      "<blockquote>".repeat(63) + "<p>X</p>" + "</blockquote>".repeat(63),
    );
    expect(doc.textBetween(64, 65)).toBe("X");
  });
});
