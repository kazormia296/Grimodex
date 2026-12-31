// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { RubyNode } from "@/features/editor/RubyNode";
import { insertTrashItemIntoEditor } from "./editorInsert";
import { Plugin } from "@tiptap/pm/state";
import type { TrashItemData } from "./types";

function createTestEditor(content = "<p></p>"): Editor {
  return new Editor({
    extensions: [StarterKit, AuthorshipMark, RubyNode],
    content,
  });
}

function authorshipSources(editor: Editor): string[] {
  const sources: string[] = [];
  editor.state.doc.descendants((node) => {
    // ルビ（atom）の出典も数える。
    const mark = node.marks.find((m) => m.type.name === "authorship");
    if (mark) sources.push(mark.attrs.source as string);
  });
  return sources;
}

function makeTextFragmentItem(
  spans: Array<{
    text: string;
    source: "human" | "ai" | "unknown";
    ruby?: string;
  }>,
): TrashItemData {
  const text = spans.map((s) => s.text).join("");
  return {
    id: "frag-1",
    projectId: "p",
    kind: "text-fragment",
    subKind: "text-fragment",
    originSceneId: null,
    originCodexId: null,
    previewText: text,
    previewMeta: null,
    payload: {
      text,
      spans: spans.map((s) => ({
        text: s.text,
        source: s.source,
        model: null,
        chatMessageId: null,
        traceId: null,
        timestamp: null,
        ...(s.ruby ? { ruby: s.ruby } : {}),
      })),
    },
    charCount: [...text].length,
    isInteresting: false,
    deletedAt: new Date().toISOString(),
  };
}

describe("insertTrashItemIntoEditor — text-fragment", () => {
  let editor: Editor;
  beforeEach(() => {
    editor = createTestEditor("<p></p>");
  });
  afterEach(() => editor.destroy());

  it("reports no insertion when ProseMirror rejects the command", () => {
    editor.registerPlugin(
      new Plugin({ filterTransaction: (tr) => !tr.docChanged }),
    );
    const item = makeTextFragmentItem([{ text: "削除済み", source: "human" }]);
    expect(insertTrashItemIntoEditor(editor, item)).toBe(0);
    expect(editor.getText()).toBe("");
  });

  it("inserts spans with authorship marks preserved", () => {
    const item = makeTextFragmentItem([
      { text: "人間が書いた", source: "human" },
      { text: "AIが書いた", source: "ai" },
    ]);
    const inserted = insertTrashItemIntoEditor(editor, item);
    expect(inserted).toBeGreaterThan(0);
    const sources = authorshipSources(editor);
    expect(sources).toContain("human");
    expect(sources).toContain("ai");
  });

  it("読みの残る親文字は、ふりがな付きのルビで出典を保って入る", () => {
    const item = makeTextFragmentItem([
      { text: "前", source: "human" },
      { text: "山田", source: "ai", ruby: "やまだ" },
    ]);
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    const rubies: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubies.push(node.attrs);
    });
    expect(rubies).toEqual([{ base: "山田", annotation: "やまだ" }]);
    expect(authorshipSources(editor)).toEqual(["human", "ai"]);
  });

  it("コードブロックの中では読みを入れず、親文字だけでブロックを割らずに入る", () => {
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark, RubyNode],
      content: "<pre><code>abcd</code></pre>",
    });
    editor.commands.setTextSelection(3);
    const item = makeTextFragmentItem([
      { text: "山田", source: "ai", ruby: "やまだ" },
    ]);
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    const json = editor.getJSON();
    expect(json.content?.[0]).toMatchObject({
      type: "codeBlock",
      content: [{ type: "text", text: "ab山田cd" }],
    });
    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount += 1;
    });
    expect(rubyCount).toBe(0);
  });

  it("読みの無い旧い記録は、今どおり親文字だけの本文で入る", () => {
    const item = makeTextFragmentItem([{ text: "山田", source: "ai" }]);
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount += 1;
    });
    expect(rubyCount).toBe(0);
    expect(editor.getText()).toBe("山田");
  });

  it("falls back to text when spans is empty", () => {
    const item: TrashItemData = {
      ...makeTextFragmentItem([]),
      payload: { text: "fallback", spans: [] },
      previewText: "fallback",
    };
    const inserted = insertTrashItemIntoEditor(editor, item);
    expect(inserted).toBe([..."fallback"].length);
    expect(editor.getText()).toContain("fallback");
  });

  it("returns 0 for empty payload", () => {
    const item: TrashItemData = {
      ...makeTextFragmentItem([]),
      payload: { text: "", spans: [] },
      previewText: "",
    };
    const inserted = insertTrashItemIntoEditor(editor, item);
    expect(inserted).toBe(0);
  });
});

describe("insertTrashItemIntoEditor — structure items", () => {
  let editor: Editor;
  beforeEach(() => {
    editor = createTestEditor("<p></p>");
  });
  afterEach(() => editor.destroy());

  it("inserts scene as title + body text", () => {
    const item: TrashItemData = {
      id: "scene-1",
      projectId: "p",
      kind: "structure-item",
      subKind: "scene",
      originSceneId: null,
      originCodexId: null,
      previewText: "シーン1",
      previewMeta: null,
      payload: {
        originalId: "old-1",
        title: "シーン1",
        body: '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"本文だ"}]}]}',
        beats: "[]",
        povCharacterId: null,
        folderHintId: null,
        folderHintName: null,
        metadata: {
          synopsis: null,
          status: null,
          nodeType: "scene",
          locationId: null,
          sortOrder: "1",
          storyTimeOrder: null,
          storyTimeLabel: null,
        },
        charCount: 3,
      },
      charCount: 3,
      isInteresting: false,
      deletedAt: new Date().toISOString(),
    };
    const inserted = insertTrashItemIntoEditor(editor, item);
    expect(inserted).toBeGreaterThan(0);
    const text = editor.getText();
    expect(text).toContain("シーン1");
    expect(text).toContain("本文だ");
  });

  it("keeps structure text human when inserted after an AI span", () => {
    editor
      .chain()
      .insertContent([
        {
          type: "text",
          text: "AI本文",
          marks: [{ type: "authorship", attrs: { source: "ai" } }],
        },
      ])
      .setTextSelection(5)
      .run();

    const item: TrashItemData = {
      id: "chapter-1",
      projectId: "p",
      kind: "structure-item",
      subKind: "grid-chapter",
      originSceneId: null,
      originCodexId: null,
      previewText: "人間章",
      previewMeta: null,
      payload: {
        originalId: "old-chapter-1",
        title: "人間章",
        parentId: null,
        sortOrder: "1",
        metadata: {},
      },
      charCount: 3,
      isInteresting: false,
      deletedAt: new Date().toISOString(),
    };

    insertTrashItemIntoEditor(editor, item);

    const runs: Array<{ text: string; source: string | null }> = [];
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      const mark = node.marks.find((m) => m.type.name === "authorship");
      runs.push({
        text: node.text ?? "",
        source: mark ? (mark.attrs.source as string) : null,
      });
    });
    expect(runs).toEqual([
      { text: "AI本文", source: "ai" },
      { text: "人間章", source: "human" },
    ]);
  });
});
