// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { BEAT_STREAM_META } from "@/features/editor/GeneratedProseBlockNode";
import {
  META_ORIGIN,
  createTrashBinCapturePlugin,
} from "@/features/editor/TrashBinCapturePlugin";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { useProjectStore } from "@/features/project/projectStore";
import { createSharedDocument } from "./sharedDocument";
import { sharedDocumentDeps } from "./sharedDocumentDeps";

const editors: Editor[] = [];
let shared: ReturnType<typeof createSharedDocument> | null = null;
const undoIn = (e: Editor) => (shared ? shared.undo(e) : e.commands.undo());

function pair(content: unknown): [Editor, Editor] {
  const make = () => {
    const editor = new Editor({
      extensions: getEditorExtensions(),
      content: content as object,
    });
    editor.registerPlugin(createAiEditedPlugin());
    editor.registerPlugin(createTrashBinCapturePlugin());
    editor.view.dispatch(
      editor.state.tr
        .setMeta(META_ORIGIN, { kind: "scene", id: "scene-1" })
        .setMeta("addToHistory", false),
    );
    editors.push(editor);
    return editor;
  };
  const a = make();
  const b = make();
  shared = createSharedDocument(a, sharedDocumentDeps);
  shared.attach(a);
  shared.attach(b);
  return [a, b];
}

afterEach(() => {
  vi.useRealTimers();
  for (const editor of editors.splice(0)) editor.destroy();
  expect(shared?.failures ?? []).toEqual([]);
  shared = null;
});

const json = (e: Editor) => JSON.stringify(e.getJSON());
const para = (text: string) => ({
  type: "paragraph",
  content: text ? [{ type: "text", text }] : [],
});
const blocks = (e: Editor) => {
  const found: boolean[] = [];
  e.state.doc.descendants((n) => {
    if (n.type.name === "generatedProseBlock") found.push(n.attrs.modified);
  });
  return found;
};
const posOf = (e: Editor, needle: string) => {
  let at = -1;
  e.state.doc.descendants((n, pos) => {
    const i = n.isText ? n.text!.indexOf(needle) : -1;
    if (i >= 0 && at < 0) at = pos + i;
  });
  return at;
};
const withBlock = {
  type: "doc",
  content: [
    {
      type: "sceneBeat",
      attrs: { id: "b1" },
      content: [{ type: "text", text: "beat" }],
    },
    {
      type: "generatedProseBlock",
      attrs: { beatId: "b1" },
      content: [para("生成した文")],
    },
    para("外の段落"),
  ],
};

describe("場面の共有本体：印とごみ箱の捕捉が二重に作用しない", () => {
  it("AI の流し込みは、どちらの面でも「手で直した」にしない", () => {
    const [a, b] = pair(withBlock);
    expect(blocks(a)).toEqual([false]);
    a.view.dispatch(
      a.state.tr
        .insertText("続き", posOf(a, "成"))
        .setMeta("programmaticInsert", true)
        .setMeta(BEAT_STREAM_META, true),
    );
    expect(json(b)).toBe(json(a));
    expect(blocks(a)).toEqual([false]);
    expect(blocks(b)).toEqual([false]);
  });

  it("受け手で block の中を手で打つと、両方が 1 回だけ「手で直した」になる", () => {
    const [a, b] = pair(withBlock);
    b.view.dispatch(b.state.tr.insertText("手", posOf(b, "成")));
    expect(json(b)).toBe(json(a));
    expect(blocks(a)).toEqual([true]);
    expect(blocks(b)).toEqual([true]);
  });

  it("beat を消すと block の解除は 1 回で、両方が一致する", () => {
    const [a, b] = pair(withBlock);
    const size = a.state.doc.child(0).nodeSize;
    a.view.dispatch(a.state.tr.delete(0, size));
    expect(json(b)).toBe(json(a));
    expect(blocks(a)).toEqual([]);
    expect(a.state.doc.textContent).toBe("生成した文外の段落");
  });

  it("AI の文の中への AI の挿入は、受け手でも印が外れない", () => {
    const ai = [{ type: "authorship", attrs: { source: "ai" } }];
    const [a, b] = pair({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "AIの文章", marks: ai }],
        },
      ],
    });
    a.view.dispatch(
      a.state.tr
        .replaceWith(
          3,
          3,
          a.schema.text("足す", [
            a.schema.marks.authorship!.create({ source: "ai" }),
          ]),
        )
        .setMeta("programmaticInsert", true),
    );
    expect(json(b)).toBe(json(a));
    expect(b.state.doc.firstChild!.childCount).toBe(1);
  });

  it("消した文のごみ箱への捕捉は 1 件で、元に戻すと取り消される", () => {
    vi.useFakeTimers();
    useProjectStore.setState({ currentProjectId: null });
    useTrashBinStore.setState({
      activeProjectId: "default-project",
      items: new Map(),
      pendingQueue: [],
      isCapturing: true,
    });
    const [a, b] = pair({ type: "doc", content: [para("これは消す文章です")] });
    a.view.dispatch(a.state.tr.delete(1, 5));
    vi.advanceTimersByTime(600);
    expect(json(b)).toBe(json(a));
    expect(useTrashBinStore.getState().pendingQueue).toHaveLength(1);
    undoIn(a);
    vi.advanceTimersByTime(600);
    expect(json(b)).toBe(json(a));
    expect(useTrashBinStore.getState().pendingQueue).toHaveLength(0);
  });
});
