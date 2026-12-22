// @vitest-environment happy-dom
import { createElement } from "react";
import { render } from "@testing-library/react";
import {
  flattenExtensions,
  getSchema,
  type JSONContent,
  type TiptapEditorHTMLElement,
} from "@tiptap/core";
import { DOMParser, DOMSerializer, Node } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { validateAgentProseMirrorJson } from "@/features/agent-writes/richTextInput";
import { CodexContentEditor } from "@/features/codex/components/CodexContentEditor";
import { getDetailEditorExtensions } from "@/features/editor/detailEditorExtensions";
import {
  getEditorExtensions,
  getReadonlyEditorExtensions,
  getStickyEditorExtensions,
} from "@/features/editor/extensions";
import { createAiEditedPlugin } from "./AiEditedPlugin";

const authorship = {
  type: "authorship",
  attrs: { source: "ai", model: "test/model" },
};

function codeDocument(mark: JSONContent = authorship) {
  return {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        content: [{ type: "text", text: "const a = 1;", marks: [mark] }],
      },
    ],
  };
}

const boldDocument = () => codeDocument({ type: "bold", attrs: {} });

function getCodexBasicSchema() {
  const view = render(
    createElement(CodexContentEditor, {
      basic: true,
      content: "",
      onContentChange: () => {},
    }),
  );
  try {
    const dom =
      view.container.querySelector<TiptapEditorHTMLElement>(".tiptap");
    if (!dom?.editor) throw new Error("Codex basic editor did not mount");
    return dom.editor.schema;
  } finally {
    view.unmount();
  }
}

const detailSchema = () => getSchema(getDetailEditorExtensions());

describe("codeBlock authorship", () => {
  it.each([
    [
      "main",
      () => getSchema(getEditorExtensions({ setMentionPopup: () => {} })),
    ],
    ["readonly", () => getSchema(getReadonlyEditorExtensions())],
    ["detail", detailSchema],
    ["sticky", () => getSchema(getStickyEditorExtensions())],
    ["Codex basic", getCodexBasicSchema],
  ] as const)("%s schema allows only authorship", (_name, getSurfaceSchema) => {
    const schema = getSurfaceSchema();
    expect(schema.nodes.codeBlock.spec.marks).toBe("authorship");
    expect(schema.nodes.codeBlock.allowsMarkType(schema.marks.authorship)).toBe(
      true,
    );
    expect(schema.nodes.codeBlock.allowsMarkType(schema.marks.bold)).toBe(
      false,
    );
  });

  it("detail schema does not re-enable StarterKit's codeBlock", () => {
    const blocks = flattenExtensions(getDetailEditorExtensions()).filter(
      (extension) => extension.name === "codeBlock",
    );
    expect(blocks).toHaveLength(1);
  });

  it("round-trips an AI mark in ProseMirror JSON", () => {
    const doc = Node.fromJSON(getSchema(getEditorExtensions()), codeDocument());
    doc.check();
    expect(doc.toJSON()).toMatchObject(codeDocument());
  });

  it("rejects bold in codeBlock content", () => {
    const doc = Node.fromJSON(getSchema(getEditorExtensions()), boldDocument());
    expect(() => doc.check()).toThrow(/Invalid content for node codeBlock/);
  });

  it("round-trips an AI mark through Agent rich text validation", () => {
    const result = validateAgentProseMirrorJson(JSON.stringify(codeDocument()));
    expect(JSON.parse(result)).toMatchObject(codeDocument());
  });

  it("rejects bold in codeBlock content through Agent rich text validation", () => {
    expect(() =>
      validateAgentProseMirrorJson(JSON.stringify(boldDocument())),
    ).toThrow(/Invalid content for node codeBlock/);
  });

  it("round-trips an AI mark through the detail editor's HTML format", () => {
    const schema = detailSchema();
    const doc = Node.fromJSON(schema, codeDocument());
    const container = document.createElement("div");
    container.append(
      DOMSerializer.fromSchema(schema).serializeFragment(doc.content),
    );
    expect(
      container.querySelector('pre > code > span[data-authorship="ai"]')
        ?.textContent,
    ).toBe("const a = 1;");
    const parsed = DOMParser.fromSchema(schema).parse(container);
    parsed.check();
    expect(parsed.toJSON()).toMatchObject(codeDocument());
  });

  it("strips inherited AI attribution from a human insertion with AiEditedPlugin", () => {
    const schema = getSchema(getEditorExtensions());
    const state = EditorState.create({
      doc: Node.fromJSON(schema, codeDocument()),
      plugins: [createAiEditedPlugin()],
    });
    const position = 7;
    const insertion = state.tr.insertText("b", position);
    expect(insertion.doc.nodeAt(position)?.marks[0].attrs.source).toBe("ai");
    const edited = state.apply(insertion).doc;
    expect(edited.nodeAt(position)?.text).toBe("b");
    expect(edited.nodeAt(position)?.marks).toEqual([]);
    expect(edited.nodeAt(position - 1)?.marks[0].attrs.source).toBe("ai");
    expect(edited.nodeAt(position + 1)?.marks[0].attrs.source).toBe("ai");
  });
});
