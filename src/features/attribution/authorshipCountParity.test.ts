import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import StarterKit from "@tiptap/starter-kit";
import { expect, it } from "vitest";
import {
  authorshipTotal,
  countDoc,
} from "@/../electron/shared/authorshipCount";
import { countSceneBodyCharsFromJson } from "@/features/editor/charCountForBody";
import { RubyNode } from "@/features/editor/RubyNode";
import { AuthorshipMark } from "./AuthorshipMark";
import { computeAttributionStats } from "./attributionStats";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../src-tauri/crates/grimodex-core/tests/fixtures/authorship_count_cases.json",
);
const { cases } = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  cases: { name: string; value: string }[];
};
const docs = cases.flatMap(({ name, value }) => {
  let doc: { type?: string } | null;
  try {
    doc = JSON.parse(value);
  } catch {
    return [];
  }
  return doc?.type === "doc" ? [{ name, doc }] : [];
});

const outsideSchema = new Set([
  // model-number と non-string-text は mark 属性・text の正規入力ではない。
  "model-number",
  "non-string-text",
  // scene-beat-excluded、scene-beat-with-outside-text、generated-prose-included、ruby-in-scene-beat のノード型は schema に無い。
  "scene-beat-excluded",
  "scene-beat-with-outside-text",
  "generated-prose-included",
  "ruby-in-scene-beat",
  // code-block-marked: 現行 schema の codeBlock は mark を許さない。
  "code-block-marked",
  // doc-no-content、doc-empty-content、doc-non-array-content は doc の block+ を満たさない。
  "doc-no-content",
  "doc-empty-content",
  "doc-non-array-content",
]);
const schema = getSchema([StarterKit, AuthorshipMark, RubyNode]);

it.each(docs.filter(({ name }) => !outsideSchema.has(name)))(
  "computeAttributionStats: $name",
  ({ doc }) => {
    const pmDoc = Node.fromJSON(schema, doc);
    pmDoc.check();
    const { human, ai, unknown, unmarked, modelBreakdown } =
      computeAttributionStats(pmDoc);
    expect(countDoc(doc)).toEqual({
      human,
      ai,
      unknown,
      unmarked,
      aiByModel: modelBreakdown,
    });
  },
);

// non-string-text のような不正 JSON では通常保存の counter が配列などの長さを数えるので比べない。
it.each(docs.filter(({ name }) => name !== "non-string-text"))(
  "countSceneBodyCharsFromJson: $name",
  ({ doc }) => {
    expect(authorshipTotal(countDoc(doc))).toBe(
      countSceneBodyCharsFromJson(doc),
    );
  },
);
