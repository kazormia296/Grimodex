// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { RubyNode } from "@/features/editor/RubyNode";
import { insertTrashItemIntoEditor } from "./editorInsert";
import { createCodexMentionNodeExtension } from "@/features/codex/CodexMentionExtension";
import { sceneTextWithCodexMentions } from "@/features/codex/context/codexMentionText";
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

/** ルビは親文字だけにして、本文の文字を順に並べる（段落の区切りは数えない）。 */
function parentText(editor: Editor): string {
  const doc = editor.state.doc;
  return doc.textBetween(0, doc.content.size, "", (leaf) =>
    leaf.type.name === "ruby" ? String(leaf.attrs.base ?? "") : "",
  );
}

/** 言及の node を持つ挿入先（場面のエディタと同じく mention を登録する）。 */
function createMentionEditor(content = "<p></p>"): Editor {
  return new Editor({
    extensions: [
      StarterKit,
      AuthorshipMark,
      RubyNode,
      createCodexMentionNodeExtension(),
    ],
    content,
  });
}

function mentionNodes(
  editor: Editor,
): { id: unknown; label: unknown; marks: string[] }[] {
  const out: { id: unknown; label: unknown; marks: string[] }[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "mention") {
      out.push({
        id: node.attrs.id,
        label: node.attrs.label,
        marks: node.marks.map((m) => m.type.name),
      });
    }
  });
  return out;
}

function makeSnippetItem(body: string): TrashItemData {
  return {
    id: "snippet-1",
    projectId: "p",
    kind: "structure-item",
    subKind: "snippet",
    originSceneId: null,
    originCodexId: null,
    previewText: "漢字",
    previewMeta: null,
    payload: { body, contentSource: "human" },
    charCount: 2,
    isInteresting: false,
    deletedAt: new Date().toISOString(),
  } as unknown as TrashItemData;
}

function makeTextFragmentItem(
  spans: Array<{
    text: string;
    source: "human" | "ai" | "unknown";
    ruby?: string;
    rubyAuthorship?: unknown[];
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
        ...(s.rubyAuthorship ? { rubyAuthorship: s.rubyAuthorship } : {}),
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
    expect(rubies).toMatchObject([{ base: "山田", annotation: "やまだ" }]);
    expect(authorshipSources(editor)).toEqual(["human", "ai"]);
  });

  it("印の混ざるルビは、戻した後に外しても文字ごとの印に戻る", () => {
    const item = makeTextFragmentItem([
      {
        text: "霧島",
        source: "ai",
        ruby: "きりしま",
        rubyAuthorship: [
          { length: 1, attrs: { source: "ai" } },
          { length: 1, attrs: { source: "human" } },
        ],
      },
    ]);
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    editor.commands.unsetRuby({ from: 1, to: 2 });
    expect(editor.getText()).toBe("霧島");
    expect(authorshipSources(editor)).toEqual(["ai", "human"]);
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

  it("ルビだけの断片は、親文字と読みの両方がルビで入る（ドロップ・ボタンの両方の経路）", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    const rubies: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubies.push(node.attrs);
    });
    expect(rubies).toMatchObject([{ base: "漢字", annotation: "かんじ" }]);
  });

  it("コードブロックに入れ直す時は、読みを捨てて親文字を残す（ブロックは割らない）", () => {
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark, RubyNode],
      content: "<pre><code>abcd</code></pre>",
    });
    editor.commands.setTextSelection(3);
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount += 1;
    });
    expect(rubyCount).toBe(0);
    expect(editor.getJSON().content?.[0]).toMatchObject({
      type: "codeBlock",
      content: [{ type: "text", text: "ab漢字cd" }],
    });
  });

  it("ruby を持たない schema（ファイル連携など）では、親文字を消さずに文字で入る", () => {
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark],
      content: "<p>ABCD</p>",
    });
    editor.commands.setTextSelection(3);
    const fragment = makeTextFragmentItem([
      { text: "前", source: "human" },
      { text: "山田", source: "ai", ruby: "やまだ" },
    ]);
    expect(insertTrashItemIntoEditor(editor, fragment)).toBeGreaterThan(0);
    expect(editor.getText()).toContain("山田");
    const snippet = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, snippet)).toBeGreaterThan(0);
    expect(editor.getText()).toContain("漢字");
  });

  it("複数段落の断片をコードブロックに入れても、ブロックは割らず 1 つの文字列で入る", () => {
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark, RubyNode],
      content: "<pre><code>abcd</code></pre>",
    });
    editor.commands.setTextSelection(3);
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"}]},{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    const first = editor.getJSON().content?.[0];
    expect(first?.type).toBe("codeBlock");
    const firstText = (first?.content?.[0] as { text?: string } | undefined)
      ?.text;
    expect(firstText).toContain("前\n漢字");
    let rubyCount = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "ruby") rubyCount += 1;
    });
    expect(rubyCount).toBe(0);
  });

  it("リストの項目は、ルビがあっても項目ごとの段落になり、くっつかない", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"一","annotation":"いち"}}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"二"}]}]}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    const paragraphs: string[] = [];
    editor.state.doc.descendants((node) => {
      // ルビは atom で textContent に入らないので、親文字で読む。
      if (node.type.name === "paragraph")
        paragraphs.push(
          node.textBetween(0, node.content.size, "", (leaf) =>
            leaf.type.name === "ruby" ? String(leaf.attrs.base ?? "") : "",
          ),
        );
    });
    expect(paragraphs.filter(Boolean)).toEqual(["一", "二"]);
  });

  it("ruby の無い schema では、コードブロックとリストでも親文字が欠けずに入る", () => {
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark],
      content: "<pre><code>abcd</code></pre>",
    });
    editor.commands.setTextSelection(3);
    const code = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"前","annotation":"まえ"}}]},{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, code)).toBeGreaterThan(0);
    expect(editor.getText()).toContain("前\n漢字");
    editor.destroy();
    editor = new Editor({
      extensions: [StarterKit, AuthorshipMark],
      content: "<p></p>",
    });
    const list = makeSnippetItem(
      '{"type":"doc","content":[{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"一","annotation":"いち"}}]}]},{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"二"}]}]}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, list)).toBeGreaterThan(0);
    expect(editor.getText()).toContain("一");
    expect(editor.getText()).toContain("二");
  });

  it("挿入を別の拡張が断ったら 0 を返し、本文は変えない（ゴミ箱の行は残る）", () => {
    editor.registerPlugin(
      new Plugin({ filterTransaction: (tr) => !tr.docChanged }),
    );
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBe(0);
    expect(editor.getText()).toBe("");
  });

  it("段落のルビと、挿入先に無い型（ビート）の文が混じる断片は、1 文字も欠けず、取り消し 1 回で外れる", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]},{"type":"sceneBeat","content":[{"type":"text","text":"ビート文"}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBe(6);
    expect(parentText(editor)).toBe("漢字ビート文");
    editor.commands.undo();
    expect(parentText(editor)).toBe("");
  });

  it("段落の文と、挿入先に無い型（ビート）のルビが混じる断片は、行の順を保ち、取り消し 1 回で挿入の分だけ外れる", () => {
    editor.commands.insertContent("直前");
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"甲"}]},{"type":"sceneBeat","content":[{"type":"ruby","attrs":{"base":"乙","annotation":"おつ"}},{"type":"text","text":"丙"}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBe(3);
    expect(parentText(editor)).toBe("直前甲乙丙");
    editor.commands.undo();
    expect(parentText(editor)).toBe("直前");
  });

  it("挿入先に無い型（ビート）だけにルビがある断片は、親文字と文を欠かさず入り、取り消し 1 回で外れる", () => {
    editor.commands.insertContent("本文");
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"sceneBeat","attrs":{"id":"q"},"content":[{"type":"text","text":"彼は"},{"type":"ruby","attrs":{"base":"山田","annotation":"よみ"}},{"type":"text","text":"だ"}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBe(5);
    expect(parentText(editor)).toBe("本文彼は山田だ");
    editor.commands.undo();
    expect(parentText(editor)).toBe("本文");
  });

  it("置いた後の確かめで親文字の欠けが見つかると、0 を返して本文と直前の編集を変えない", () => {
    editor.commands.insertContent("直前");
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"乙","annotation":"おつ"}}]},{"type":"text","text":"直下"}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item)).toBe(0);
    expect(parentText(editor)).toBe("直前");
  });

  it("言及（ルビの無い段落）の文字は、前後の文字と一緒に 1 文字も欠けず入り、取り消し 1 回で外れる", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"},{"type":"mention","attrs":{"id":"c1","label":"太郎","kind":"codex"}},{"type":"text","text":"後"}]}]}',
    );
    expect(
      insertTrashItemIntoEditor(editor, item, new Map([["c1", "太郎"]])),
    ).toBe(5);
    expect(parentText(editor)).toBe("前@太郎後");
    editor.commands.undo();
    expect(parentText(editor)).toBe("");
  });

  it("言及（挿入先に無い型の中）の文字は、行の順を保って全部入る", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"sceneBeat","attrs":{"id":"q"},"content":[{"type":"text","text":"甲"},{"type":"mention","attrs":{"id":"c2","label":"乙","kind":"codex"}}]},{"type":"paragraph","content":[{"type":"text","text":"丙"}]}]}',
    );
    expect(
      insertTrashItemIntoEditor(editor, item, new Map([["c2", "乙"]])),
    ).toBe(4);
    expect(parentText(editor)).toBe("甲@乙丙");
  });

  it("言及の文字は今の名前を使う（保存された label が古くても、今の名前で入る）", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"},{"type":"mention","attrs":{"id":"c1","label":"太郎","kind":"codex"}},{"type":"text","text":"後"}]}]}',
    );
    expect(
      insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
    ).toBe(5);
    expect(parentText(editor)).toBe("前@次郎後");
  });

  it("言及の id が名前の表に無い（削除した項目）は、文字に落ちる所では断る（label で入れない）", () => {
    const editor = createTestEditor();
    const before = editor.state.doc;
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"},{"type":"mention","attrs":{"id":"c1","label":"太郎","kind":"codex"}},{"type":"text","text":"後"}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
    expect(editor.state.doc).toBe(before);
  });

  it("label の無い言及（名前の表に無い）は、文字に落ちる所では断る", () => {
    const editor = createTestEditor();
    const before = editor.state.doc;
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"前"},{"type":"mention","attrs":{"id":"c3","kind":"codex"}},{"type":"text","text":"後"}]}]}',
    );
    expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
    expect(editor.state.doc).toBe(before);
  });

  it("ルビと言及が両方ある断片は、読みの親文字と言及の文字を欠かさず入る", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}},{"type":"text","text":"の"},{"type":"mention","attrs":{"id":"c1","label":"太郎","kind":"codex"}}]}]}',
    );
    expect(
      insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
    ).toBe(6);
    expect(parentText(editor)).toBe("漢字の@次郎");
  });

  it("保存された HTML の断片の言及も、今の名前で入る", () => {
    const item = makeSnippetItem(
      '<p>前<span data-type="mention" data-id="c1" data-label="太郎">@太郎</span>後</p>',
    );
    expect(
      insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
    ).toBe(5);
    expect(parentText(editor)).toBe("前@次郎後");
  });

  describe("文字に落ちる所で、AI へ渡す文字が空になる言及は断る", () => {
    const doc = (content: string) =>
      `{"type":"doc","content":[{"type":"paragraph","content":[${content}]}]}`;
    const codex = (id: string, label: string) =>
      `{"type":"mention","attrs":{"id":"${id}","label":"${label}","kind":"codex"}}`;
    const text = (t: string) => `{"type":"text","text":"${t}"}`;
    // 挿入先はコードブロックの中（言及の node は置けない）。
    const codeEditor = () => {
      const editor = createMentionEditor("<pre><code>x</code></pre>");
      editor.commands.setTextSelection(2);
      return editor;
    };

    it("hidden の言及入りの断片は、コードブロックで断る（本文・選択は変わらず、名前も出ない）", () => {
      const editor = codeEditor();
      const before = editor.state.doc;
      const selection = editor.state.selection;
      const textBefore = editor.getText();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("h1", "謎の男")},${text("後")}`),
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
      expect(editor.state.doc).toBe(before);
      expect(editor.state.selection.eq(selection)).toBe(true);
      expect(editor.getText()).toBe(textBefore);
      expect(
        sceneTextWithCodexMentions(editor.state.doc, new Map()),
      ).not.toContain("謎の男");
    });

    it("今の名前が分かる言及だけの断片は、コードブロックで今の名前の文字で入る", () => {
      const editor = codeEditor();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("c1", "太郎")},${text("後")}`),
      );
      expect(
        insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
      ).toBe(5);
      expect(editor.getText()).toContain("前@次郎後");
      expect(mentionNodes(editor)).toHaveLength(0);
    });

    it("一つでも AI で空になる言及が混ざると、断片全体をコードブロックで断る", () => {
      const editor = codeEditor();
      const before = editor.state.doc;
      const item = makeSnippetItem(
        doc(
          `${text("前")},${codex("c1", "太郎")},${codex("h1", "謎の男")},${text("後")}`,
        ),
      );
      expect(
        insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
      ).toBe(0);
      expect(editor.state.doc).toBe(before);
    });

    it("保存 HTML の断片の hidden の言及も、コードブロックで断る（本文は変えない）", () => {
      const editor = codeEditor();
      const before = editor.state.doc;
      const item = makeSnippetItem(
        '<p>前<span data-type="mention" class="mention" data-id="h1" data-label="謎の男">@謎の男</span>後</p>',
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
      expect(editor.state.doc).toBe(before);
    });

    it("一覧が読めていない（名前の表が空）時は、コードブロックで断る", () => {
      const editor = codeEditor();
      const before = editor.state.doc;
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("c1", "太郎")},${text("後")}`),
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
      expect(editor.state.doc).toBe(before);
    });

    it("hidden の言及入りの断片は、段落では node のまま入り、AI の文字に名前も label も出ない", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("h1", "謎の男")},${text("後")}`),
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(6);
      expect(mentionNodes(editor)).toEqual([
        { id: "h1", label: "謎の男", marks: ["authorship"] },
      ]);
      expect(
        sceneTextWithCodexMentions(editor.state.doc, new Map()),
      ).not.toContain("謎の男");
    });
  });

  describe("言及を node のまま入れる（挿入先に mention がある時）", () => {
    const doc = (content: string) =>
      `{"type":"doc","content":[{"type":"paragraph","content":[${content}]}]}`;
    const codex = (id: string, label: string) =>
      `{"type":"mention","attrs":{"id":"${id}","label":"${label}","kind":"codex"}}`;
    const text = (t: string) => `{"type":"text","text":"${t}"}`;

    it("codex の言及は node のまま入り、id・label を保ち、名前の表の名前で数える", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("c1", "太郎")},${text("後")}`),
      );
      expect(
        insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
      ).toBe(5);
      expect(mentionNodes(editor)).toEqual([
        { id: "c1", label: "太郎", marks: ["authorship"] },
      ]);
      expect(parentText(editor)).toBe("前後");
    });

    it("隠した項目（名前の表に無い）の言及は node のまま入り、AI 用の文字に名前も label も出ない", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("h1", "謎の男")},${text("後")}`),
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(6);
      expect(mentionNodes(editor)).toHaveLength(1);
      const aiText = sceneTextWithCodexMentions(editor.state.doc, new Map());
      expect(aiText).toBe("前後");
      expect(aiText).not.toContain("謎の男");
    });

    it("言及を入れた後の取り消しは 1 回で言及ごと戻る", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(doc(`${text("前")},${codex("c1", "太郎")}`));
      insertTrashItemIntoEditor(editor, item, new Map());
      expect(mentionNodes(editor)).toHaveLength(1);
      editor.commands.undo();
      expect(mentionNodes(editor)).toHaveLength(0);
      expect(parentText(editor)).toBe("");
    });

    it("挿入が断られた時は 0 を返し、言及も本文も変えない", () => {
      const editor = createMentionEditor("<p>直前</p>");
      editor.registerPlugin(
        new Plugin({ filterTransaction: (tr) => !tr.docChanged }),
      );
      const item = makeSnippetItem(doc(`${text("前")},${codex("c1", "太郎")}`));
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(0);
      expect(mentionNodes(editor)).toHaveLength(0);
      expect(parentText(editor)).toBe("直前");
    });

    it("コードブロックの中では言及を今の名前の文字にする", () => {
      const editor = createMentionEditor("<pre><code>x</code></pre>");
      editor.commands.setTextSelection(2);
      const item = makeSnippetItem(doc(`${text("前")},${codex("c1", "太郎")}`));
      expect(
        insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
      ).toBe(4);
      expect(mentionNodes(editor)).toHaveLength(0);
      expect(editor.getText()).toContain("前@次郎");
    });

    it("codex 以外の言及（kind が scene）は node にせず、label の文字で入る", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        doc(
          `${text("前")},{"type":"mention","attrs":{"id":"s1","label":"場面","kind":"scene"}},${text("後")}`,
        ),
      );
      expect(insertTrashItemIntoEditor(editor, item, new Map())).toBe(5);
      expect(mentionNodes(editor)).toHaveLength(0);
      expect(parentText(editor)).toBe("前@場面後");
    });

    it("保存された HTML の断片の言及も node のまま入り、今の名前で数える", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        '<p>前<span data-type="mention" data-id="c1" data-label="太郎">@太郎</span>後</p>',
      );
      expect(
        insertTrashItemIntoEditor(editor, item, new Map([["c1", "次郎"]])),
      ).toBe(5);
      expect(mentionNodes(editor)).toHaveLength(1);
      expect(parentText(editor)).toBe("前後");
    });

    it("名前の表に無い id（削除済み）の言及を含む場面は、保存して読み直しても壊れない", () => {
      const editor = createMentionEditor();
      const item = makeSnippetItem(
        doc(`${text("前")},${codex("gone", "太郎")}`),
      );
      insertTrashItemIntoEditor(editor, item, new Map());
      const saved = editor.getJSON();
      const reread = createMentionEditor();
      reread.commands.setContent(saved);
      expect(mentionNodes(reread)).toEqual([
        { id: "gone", label: "太郎", marks: ["authorship"] },
      ]);
    });
  });

  it("ルビの断片の挿入は、取り消し 1 回で元に戻る", () => {
    const item = makeSnippetItem(
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"ruby","attrs":{"base":"漢字","annotation":"かんじ"}}]}]}',
    );
    const rubyCount = () => {
      let n = 0;
      editor.state.doc.descendants((node) => {
        if (node.type.name === "ruby") n += 1;
      });
      return n;
    };
    expect(insertTrashItemIntoEditor(editor, item)).toBeGreaterThan(0);
    expect(rubyCount()).toBe(1);
    editor.commands.undo();
    expect(rubyCount()).toBe(0);
    expect(editor.getText()).toBe("");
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
