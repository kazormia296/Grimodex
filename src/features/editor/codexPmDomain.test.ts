// @vitest-environment happy-dom
import { createElement } from "react";
import { render } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { extractAiSpansFromPmJson } from "@/features/agent-writes/authorshipSpans";
import cases from "../../../src-tauri/crates/grimodex-core/tests/fixtures/codex_pm_domain.json";
import { checkDetailDocument } from "./detailEditorExtensions";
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

describe("Codex 旧範囲の欄別対応表", () => {
  it("必須の合成ケースを両言語で共有する", () => {
    expect(Object.keys(cases.documents).sort()).toEqual([
      "beat",
      "body-attrs",
      "common",
      "decorated",
      "mention",
      "quote",
    ]);
    expect(Object.keys(cases.invalidBlocks).sort()).toEqual([
      "bareText",
      "blockMark",
      "duplicate",
      "exclusive",
      "futureMark",
      "image",
      "leafChild",
      "missingChild",
      "nestedParagraph",
      "parentMarks",
    ]);
  });

  it.each(Object.entries(cases.documents))(
    "%s を実 schema で照合する",
    (_, c) => {
      const raw = JSON.stringify(c.doc);
      expect(readCheckedStoredBody(raw).readable).toBe(c.body !== "invalid");
      expect(checkDetailDocument(c.doc).readable).toBe(c.body !== "invalid");
      for (const [schema, status] of [
        [centralSchema(), c.body],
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
        expect(doc.toJSON()).toMatchObject(c.doc);
        if (!("runs" in c)) throw new Error("受理ケースに旧座標がない");
        const runs: unknown[] = [];
        let offset = 0;
        doc.descendants((node, _pos, parent) => {
          if (!node.isText) return;
          const from = offset;
          offset += node.text!.length;
          const existing = schema.marks.authorship.isInSet(node.marks);
          const mark = schema.mark("authorship");
          const canAdd =
            !existing &&
            parent!.type.allowsMarkType(mark.type) &&
            mark.isInSet(mark.addToSet(node.marks));
          runs.push([node.text, from, offset, existing?.attrs ?? null, canAdd]);
        });
        expect(runs).toMatchObject(c.runs);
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
