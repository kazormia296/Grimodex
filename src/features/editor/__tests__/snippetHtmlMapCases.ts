import { expect } from "vitest";
import cases from "../../../../src-tauri/crates/grimodex-core/tests/fixtures/snippet_html_map.json";
import { centralSchema, readStoredBody } from "../document/readStoredBody";

export { cases };

export function read(raw: string) {
  const doc = centralSchema().nodeFromJSON(readStoredBody(raw));
  doc.check();
  return doc;
}

const nodes = {
  "marks-and-entities": ["paragraph", "paragraph", "hardBreak"],
  "comment-with-lt": ["paragraph"],
  "modified-prose-mention": ["generatedProseBlock", "paragraph", "mention"],
  "paragraph-spaces": ["paragraph", "paragraph"],
  "scene-break": ["paragraph", "sceneBreak", "paragraph"],
  mention: ["paragraph", "mention"],
  "generated-prose": ["generatedProseBlock", "paragraph", "paragraph"],
  code: ["codeBlock", "paragraph"],
} satisfies Record<keyof typeof cases.accepted, string[]>;

export const acceptedIds = Object.keys(nodes) as (keyof typeof nodes)[];

export function checkAccepted(id: keyof typeof nodes) {
  const parts = cases.accepted[id];
  const html = parts
    .map((part) => (typeof part === "string" ? part : part.raw))
    .join("");
  const expected = parts.filter((part) => typeof part !== "string");
  const actual: { pm: number; text: string; kind: string }[] = [];
  const structure: string[] = [];
  const doc = read(html);
  if (id === "modified-prose-mention") {
    const block = doc.child(0);
    expect(block.attrs.modified).toBe(true);
    expect(block.child(0).child(0).attrs).toMatchObject({
      id: "007",
      role: "target",
      kind: "scene",
    });
    expect(block.child(0).child(1).marks[0].attrs).toMatchObject({
      manualOverride: false,
      originalLength: 1,
      traceId: "t1",
    });
  }
  doc.descendants((node, pos) => {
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
  expect(structure).toEqual(nodes[id]);
  expect(actual).toEqual(
    expected.map(({ pm, text, kind }) => ({ pm, text, kind })),
  );
}
