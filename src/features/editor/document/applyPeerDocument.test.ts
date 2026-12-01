// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it } from "vitest";
import { GeneratedProseBlockNode } from "../GeneratedProseBlockNode";
import { SceneBeatNode } from "../SceneBeatNode";
import { applyPeerDocument, resetPeerUndo } from "./applyPeerDocument";

const doc = (generated: string) => ({
  type: "doc",
  content: [
    {
      type: "sceneBeat",
      attrs: { id: "b1", beatType: "free", pov: null, collapsed: false },
      content: [{ type: "text", text: "beat" }],
    },
    {
      type: "generatedProseBlock",
      attrs: { beatId: "b1", modified: false },
      content: [
        { type: "paragraph", content: [{ type: "text", text: generated }] },
      ],
    },
  ],
});

let editor: Editor;
const create = () => {
  editor = new Editor({
    extensions: [StarterKit, SceneBeatNode, GeneratedProseBlockNode],
    content: doc("ai"),
  });
  return editor;
};
afterEach(() => editor.destroy());

const modified = () => {
  const flags: boolean[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "generatedProseBlock") {
      flags.push(!!node.attrs.modified);
    }
  });
  return flags;
};

const paragraph = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});
const type = (target: Editor, text: string) =>
  target.commands.insertContentAt(
    target.state.doc.firstChild!.nodeSize - 1,
    text,
  );
/** undo を、戻せなくなるまで 1 段ずつ。 */
const undoSteps = (target: Editor) => {
  const steps = [target.state.doc.textContent];
  while (undoDepth(target.state) > 0) {
    target.commands.undo();
    steps.push(target.state.doc.textContent);
  }
  return steps;
};

describe("applyPeerDocument", () => {
  it.each([
    [true, false],
    [false, true],
  ])(
    "生成ブロックの本文が変わる時、modified は asSent=%s なら %s",
    (asSent, flag) => {
      applyPeerDocument(create(), doc("ai の続き"), {
        resetUndo: asSent,
        asSent,
      });

      expect(editor.state.doc.textContent).toBe("beatai の続き");
      expect(modified()).toEqual([flag]);
    },
  );

  it("同じ本文のまま記録だけを空にする時は、本文と caret を変えない", () => {
    editor = new Editor({
      extensions: [StarterKit],
      content: paragraph("start."),
    });
    type(editor, "[R]");
    editor.commands.setTextSelection(3);

    resetPeerUndo(editor);

    expect(editor.state.doc.textContent).toBe("start.[R]");
    expect(editor.state.selection.from).toBe(3);
    expect(undoDepth(editor.state)).toBe(0);
  });

  it("記録を空にする時は、当てた後に打った分だけが戻る", () => {
    editor = new Editor({
      extensions: [StarterKit],
      content: paragraph("start."),
    });
    type(editor, "[R]");
    applyPeerDocument(editor, paragraph("start.[R][P]"), {
      resetUndo: true,
      asSent: true,
    });
    expect(undoDepth(editor.state)).toBe(0);
    type(editor, "[x]");

    expect(undoSteps(editor)).toEqual(["start.[R][P][x]", "start.[R][P]"]);
  });

  it("記録を空にしない時の undo の段は、素の setContent と同じ", () => {
    const steps = (apply: (target: Editor) => void) => {
      const target = new Editor({
        extensions: [StarterKit],
        content: paragraph("start."),
      });
      type(target, "[R]");
      apply(target);
      type(target, "[x]");
      const result = undoSteps(target);
      target.destroy();
      return result;
    };
    editor = new Editor({ extensions: [StarterKit] });
    const plain = steps((target) =>
      target.commands.setContent(paragraph("start.[R][P]"), {
        emitUpdate: false,
      }),
    );

    expect(
      steps((target) =>
        applyPeerDocument(target, paragraph("start.[R][P]"), {
          resetUndo: false,
          asSent: false,
        }),
      ),
    ).toEqual(plain);
    expect(plain.at(-1)).toBe("start.");
  });

  it("strict の時は、読めない本文を当てずに投げる", () => {
    create();
    expect(() =>
      applyPeerDocument(
        editor,
        { type: "doc", content: [{ type: "unknownNode" }] },
        { strict: true, resetUndo: true, asSent: true },
      ),
    ).toThrow();
    expect(editor.state.doc.textContent).toBe("beatai");
  });
});
