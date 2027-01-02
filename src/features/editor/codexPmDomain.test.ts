// @vitest-environment happy-dom
import { createElement } from "react";
import { render } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { getSchema, type Editor, type JSONContent } from "@tiptap/core";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { extractAiSpansFromPmJson } from "@/features/agent-writes/authorshipSpans";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/codex_pm_domain.json";
import {
  checkDetailDocument,
  getDetailEditorExtensions,
} from "./detailEditorExtensions";
import {
  centralSchema,
  readCheckedStoredBody,
} from "./document/readStoredBody";

// basic の JSON 読み取りは schema を通さないので、実際に欄を開いた editor の schema を使う。
let basic: Schema;
beforeAll(() => {
  const view = render(
    createElement(CodexContentEditor, {
      basic: true,
      content: "",
      onContentChange: () => {},
    }),
  );
  try {
    basic = view.container.querySelector<HTMLElement & { editor: Editor }>(
      ".ProseMirror",
    )!.editor.schema;
  } finally {
    view.unmount();
  }
});

function checkAccepted(doc: PMNode, input: JSONContent, table: unknown[][]) {
  const schema = doc.type.schema;
  const runs: unknown[][] = [];
  const authorship = schema.mark("authorship");
  let offset = 0;

  function visit(raw: JSONContent, node: PMNode, parent?: PMNode) {
    const { content = [], marks = [], ...props } = raw;
    expect(node.toJSON()).toMatchObject(props);
    expect(node.marks).toHaveLength(marks.length);
    for (const mark of marks) {
      const decoded = schema.marks[mark.type].isInSet(node.marks);
      expect(
        decoded && { type: decoded.type.name, attrs: decoded.attrs },
      ).toEqual({
        ...mark,
        attrs: { ...schema.mark(mark.type).attrs, ...mark.attrs },
      });
    }
    if (node.isText) {
      const from = offset;
      offset += raw.text!.length;
      const existing = marks.find((m) => m.type === "authorship");
      const canAdd =
        !existing &&
        parent!.type.allowsMarkType(authorship.type) &&
        authorship.isInSet(authorship.addToSet(node.marks));
      runs.push([node.text, from, offset, existing?.attrs ?? null, canAdd]);
    }

    // PM が結合した text だけを入力の境界で切る。親や atom の境界は越えない。
    let pos = 0;
    for (const child of content) {
      const { node: decoded, offset: start } = node.childAfter(pos);
      if (!decoded) throw new Error("schema で子が欠落した");
      const piece =
        decoded.isText && child.type === "text"
          ? decoded.cut(pos - start, pos - start + child.text!.length)
          : decoded;
      visit(child, piece, node);
      pos += piece.nodeSize;
    }
    expect(pos).toBe(node.content.size);
  }

  visit(input, doc);
  expect(runs).toEqual(table);
}

function checkWriterRanges(input: JSONContent, runs: unknown[][]) {
  const copy = structuredClone(input);
  const texts: JSONContent[] = [];
  function collect(node: JSONContent) {
    if (node.type === "text") {
      delete node.marks;
      texts.push(node);
    }
    node.content?.forEach(collect);
  }
  collect(copy);
  expect(texts).toHaveLength(runs.length);
  texts.forEach((node, i) => {
    const [text, fromPos, toPos] = runs[i];
    expect(node.text).toBe(text);
    node.marks = [{ type: "authorship", attrs: { source: "ai" } }];
    expect(extractAiSpansFromPmJson(JSON.stringify(copy), {})).toMatchObject([
      { fromPos, toPos },
    ]);
    delete node.marks;
  });
}

describe("Codex 旧範囲の欄別対応表", () => {
  it("入力の traceId が対応表だけから落ちると照合に失敗する", () => {
    const { doc, runs } = cases.documents.common;
    const incomplete = structuredClone(runs);
    for (const [, , , attrs] of incomplete) {
      if (attrs && typeof attrs === "object") {
        Reflect.deleteProperty(attrs, "traceId");
      }
    }
    const decoded = centralSchema().nodeFromJSON(doc);
    expect(() => checkAccepted(decoded, doc, incomplete)).toThrow();
  });

  it("必須の合成ケースを両言語で共有する", () => {
    expect(Object.keys(cases.documents).sort()).toEqual([
      "beat",
      "body-attrs",
      "body-block-attrs",
      "common",
      "decorated",
      "heading-level",
      "headings",
      "link",
      "list-start",
      "lists",
      "mention",
      "quote",
      "quote-list",
      "rules",
      "scene-break",
      "table",
      "unknown-block-attr",
    ]);
    expect(Object.keys(cases.invalidBlocks).sort()).toEqual([
      "bareText",
      "blockMark",
      "directParagraph",
      "duplicate",
      "emptyList",
      "exclusive",
      "futureMark",
      "headingFirst",
      "image",
      "leafChild",
      "missingChild",
      "nestedParagraph",
      "parentMarks",
      "ruleChild",
    ]);
  });

  it.each(Object.entries(cases.documents))(
    "%s を実 schema で照合する",
    (_, c) => {
      if (c.body === "accepted" || c.basic === "accepted") {
        if (!("runs" in c)) throw new Error("受理ケースに旧座標がない");
        checkWriterRanges(c.doc, c.runs);
      }
      const raw = JSON.stringify(c.doc);
      expect(readCheckedStoredBody(raw).readable).toBe(c.body !== "invalid");
      expect(checkDetailDocument(c.doc).readable).toBe(c.body !== "invalid");
      for (const [schema, status] of [
        [centralSchema(), c.body],
        [getSchema(getDetailEditorExtensions()), c.body],
        [basic, c.basic],
      ] as const) {
        const read = () => {
          const doc = schema.nodeFromJSON(c.doc);
          doc.check();
          return doc;
        };
        if (status === "invalid") {
          expect(read).toThrow();
          continue;
        }
        const doc = read();
        if (status !== "accepted") continue;
        if (!("runs" in c)) throw new Error("受理ケースに旧座標がない");
        checkAccepted(doc, c.doc, c.runs);
      }
    },
  );

  it.each(Object.entries(cases.invalidBlocks))(
    "%s は対象位置でも末尾でも不正",
    (_, block) => {
      const good = {
        type: "paragraph",
        content: [{ type: "text", text: "A" }],
      };
      for (const content of [[block], [good, block]]) {
        const doc = { type: "doc", content };
        expect(checkDetailDocument(doc).readable).toBe(false);
        expect(readCheckedStoredBody(JSON.stringify(doc)).readable).toBe(false);
        expect(() => basic.nodeFromJSON(doc).check()).toThrow();
      }
    },
  );

  it("ビートの後の Y は旧 writer とビートを除く座標で位置が異なる", () => {
    const { doc, body } = cases.documents.beat;
    expect(body).toBe("unsupported");
    expect(extractAiSpansFromPmJson(JSON.stringify(doc), {})).toMatchObject([
      { fromPos: 3, toPos: 4 },
    ]);
    let offset = 0;
    centralSchema()
      .nodeFromJSON(doc)
      .descendants((node) => {
        if (node.type.name === "sceneBeat") return false;
        if (node.text === "Y") expect(offset).toBe(1);
        offset += node.text?.length ?? 0;
      });
    expect(offset).toBe(2);
  });
});
