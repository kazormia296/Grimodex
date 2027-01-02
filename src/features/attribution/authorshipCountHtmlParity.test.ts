// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSchema, type JSONContent } from "@tiptap/core";
import { DOMSerializer, Node } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { expect, it } from "vitest";
import { countDoc } from "@/../electron/shared/authorshipCount";
import { countHtml } from "@/../electron/shared/authorshipCountHtml";
import { AuthorshipMark } from "./AuthorshipMark";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../src-tauri/crates/grimodex-core/tests/fixtures/authorship_count_cases.json",
);
const { cases } = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  cases: { name: string; value: string }[];
};
const outsideSchema = new Set([
  // 既存の JSON 整合試験と同じく、schema にない型や不正な doc は除く。
  "model-number",
  "non-string-text",
  "scene-beat-excluded",
  "scene-beat-with-outside-text",
  "generated-prose-included",
  "code-block-marked",
  "doc-no-content",
  "doc-empty-content",
  "doc-non-array-content",
]);
const docs = cases.flatMap(({ name, value }) => {
  // ルビは比べない。旧 HTML の本文は、ふりがなも含めた文字をそのまま数える。
  if (outsideSchema.has(name) || name.startsWith("ruby-")) return [];
  let doc: JSONContent | null;
  try {
    doc = JSON.parse(value);
  } catch {
    return [];
  }
  return doc?.type === "doc" ? [{ name, doc }] : [];
});

for (const source of ["ai", "unknown", "human"]) {
  docs.push({
    name: `escaped-text-${source}`,
    doc: {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: 'テスト&<>\u00a0"😀',
              marks: [
                { type: "authorship", attrs: { source, model: 'a&<>"😀' } },
              ],
            },
          ],
        },
      ],
    },
  });
}

const schema = getSchema([StarterKit, AuthorshipMark]);
const serializer = DOMSerializer.fromSchema(schema);
it.each(docs)("DOMSerializer: $name", ({ doc }) => {
  const pmDoc = Node.fromJSON(schema, doc);
  pmDoc.check();
  const container = document.createElement("div");
  container.appendChild(serializer.serializeFragment(pmDoc.content));
  const html = container.innerHTML;
  expect(countHtml(html), html).toEqual(countDoc(doc));
});
