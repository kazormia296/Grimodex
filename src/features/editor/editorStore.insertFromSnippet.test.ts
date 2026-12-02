// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { getEditorExtensions } from "@/features/editor/extensions";
import { getDetailEditorExtensions } from "@/features/editor/detailEditorExtensions";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import {
  NOTATION_DOC,
  UNREADABLE_DOC,
} from "@/test-utils/detailNotationFixture";
import { getFileBackedEditorExtensions } from "@/features/external-mount/fileBackedEditorExtensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { createAttributionPlugin } from "@/features/attribution/AttributionPlugin";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import { useEditorStore } from "./editorStore";
import {
  deriveSceneAiRatio,
  deriveSceneBodySnapshot,
} from "./sceneBodySnapshot";

// 断片を本文へ入れる store の入口（insertFromSnippet）を、実の中央 Editor で通す。
// 5 つの入口（詳細欄・一覧の右クリック・Ctrl+Enter・本文の右クリック・drop）は
// すべてここへ集まるので、保存形式 3 つ × 挿入位置の結果をここで固定する。

const h = vi.hoisted(() => ({
  increment: vi.fn(() => Promise.resolve()),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("@/features/snippets/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/snippets/api")>()),
  incrementSnippetUsageCount: h.increment,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), info: h.toastInfo, error: h.toastError },
}));

const para = (text: string): JSONContent =>
  text
    ? { type: "paragraph", content: [{ type: "text", text }] }
    : { type: "paragraph" };
const docOf = (lines: string[]): JSONContent => ({
  type: "doc",
  content: lines.map(para),
});

/** 同じ本文の保存形式 3 つ（JSON の doc・平文・人が詳細欄で保存した HTML）。 */
const forms = (lines: string[]): Array<[string, string]> => [
  ["JSON", JSON.stringify(docOf(lines))],
  ["平文", lines.join("\n")],
  ["HTML", serializeSnippet(centralSchema().nodeFromJSON(docOf(lines)))],
];

let editor: Editor;

function host(html: string, selection?: number | [number, number]) {
  editor = new Editor({ extensions: getEditorExtensions(), content: html });
  if (selection !== undefined) {
    if (typeof selection === "number") {
      editor.commands.setTextSelection(selection);
    } else {
      editor.commands.setTextSelection({
        from: selection[0],
        to: selection[1],
      });
    }
  }
  useEditorStore.getState().setEditor(editor);
  return editor;
}

type Piece = {
  text: string;
  source?: string;
  originalLength?: number;
  chatMessageId?: string | null;
};

/** 段落ごとの text node。帰属の mark が付いていれば、その内容も持つ。 */
function pieces(target: Editor = editor): Piece[][] {
  return ((target.getJSON() as JSONContent).content ?? []).map((block) =>
    (block.content ?? []).map((node) => {
      const mark = node.marks?.find((m) => m.type === "authorship");
      return mark
        ? {
            text: node.text ?? "",
            source: mark.attrs?.source as string,
            originalLength: mark.attrs?.originalLength as number,
            chatMessageId: (mark.attrs?.chatMessageId ?? null) as string | null,
          }
        : { text: node.text ?? "" };
    }),
  );
}
const lines = (target: Editor = editor) =>
  pieces(target).map((block) => block.map((p) => p.text).join(""));

function insert(
  content: string,
  source: "ai" | "human" = "human",
  extra: {
    originalContent?: string | null;
    dropPos?: number;
    chatMessageId?: string | null;
  } = {},
) {
  return useEditorStore
    .getState()
    .insertFromSnippet(
      "s1",
      content,
      source,
      extra.originalContent ?? null,
      extra.dropPos,
      extra.chatMessageId ?? null,
    );
}

beforeEach(() => {
  h.increment.mockClear();
  h.toastError.mockClear();
  h.toastInfo.mockClear();
  useEditorStore.setState({ editor: null, lastInsertRange: null });
});
afterEach(() => {
  useEditorStore.getState().clearInsertRange();
  useEditorStore.getState().setEditor(null);
  editor?.destroy();
});

const HOST = "<p>前半後半</p>";
const CURSORS: Array<[string, number]> = [
  ["段落の途中", 3],
  ["段落の先頭", 1],
  ["段落の末尾", 5],
];
const EXPECTED_TWO: Record<string, string[]> = {
  段落の途中: ["前半あ", "い後半"],
  段落の先頭: ["あ", "い前半後半"],
  段落の末尾: ["前半後半あ", "い"],
};
const EXPECTED_ONE: Record<string, string[]> = {
  段落の途中: ["前半あ後半"],
  段落の先頭: ["あ前半後半"],
  段落の末尾: ["前半後半あ"],
};

describe("insertFromSnippet: 保存形式 × 挿入位置", () => {
  for (const [form, content] of forms(["あ", "い"])) {
    for (const [where, cursor] of CURSORS) {
      it(`${form}・2 行・${where}: 文字だけが、貼り付けと同じ open slice で前後の段落につながる`, () => {
        host(HOST, cursor);

        expect(insert(content)).toBe(true);

        expect(lines()).toEqual(EXPECTED_TWO[where]);
      });
    }
  }

  for (const [form, content] of forms(["あ"])) {
    for (const [where, cursor] of CURSORS) {
      it(`${form}・1 行・${where}: 段落を増やさず、その場の文字として入る`, () => {
        host(HOST, cursor);

        expect(insert(content)).toBe(true);

        expect(lines()).toEqual(EXPECTED_ONE[where]);
      });
    }
  }

  for (const [form, content] of forms(["あ", "い"])) {
    it(`${form}・空の doc: 段落が 2 つになる`, () => {
      host("<p></p>", 1);

      expect(insert(content)).toBe(true);

      expect(lines()).toEqual(["あ", "い"]);
    });
  }

  for (const [form, content] of forms(["あ", "", "い"])) {
    it(`${form}・空行を含む: 空の段落を保つ`, () => {
      host(HOST, 3);

      expect(insert(content)).toBe(true);

      expect(lines()).toEqual(["前半あ", "", "い後半"]);
    });
  }

  it("選択範囲は置換せず、選択の先頭に入れる", () => {
    host(HOST, [2, 4]);

    expect(insert(JSON.stringify(docOf(["あ"])))).toBe(true);

    expect(lines()).toEqual(["前あ半後半"]);
  });

  it("タグも JSON の記号も、文字として入らない", () => {
    for (const [, content] of forms(["あ", "い"])) {
      host(HOST, 3);
      insert(content);
      const joined = lines().join("");
      expect(joined).not.toMatch(/[<>{}"]/);
      editor.destroy();
    }
  });
});

describe("insertFromSnippet: 帰属", () => {
  for (const [form, content] of forms(["あい", "うえお"])) {
    it(`${form}: 入れた全部の text node に同じ内容の mark が付き、host の文字には付かない`, () => {
      host(HOST, 3);

      insert(content, "ai", { chatMessageId: "msg-1" });

      expect(pieces()).toEqual([
        [
          { text: "前半" },
          // originalLength は入れた文字数（段落の区切りを除く）
          {
            text: "あい",
            source: "ai",
            originalLength: 5,
            chatMessageId: "msg-1",
          },
        ],
        [
          {
            text: "うえお",
            source: "ai",
            originalLength: 5,
            chatMessageId: "msg-1",
          },
          { text: "後半" },
        ],
      ]);
    });
  }

  it("human の断片は chatMessageId を持たない", () => {
    host("<p></p>", 1);

    insert(JSON.stringify(docOf(["あ", "い"])), "human", {
      chatMessageId: "msg-1",
    });

    expect(pieces()).toEqual([
      [{ text: "あ", source: "human", originalLength: 2, chatMessageId: null }],
      [{ text: "い", source: "human", originalLength: 2, chatMessageId: null }],
    ]);
  });

  it("保存時の span 化で、入れた ai の断片は全文字が ai になる", () => {
    host("<p></p>", 1);

    insert(JSON.stringify(docOf(["一段落目", "二段落目", "三段落目"])), "ai", {
      chatMessageId: "msg-1",
    });

    const snapshot = deriveSceneBodySnapshot(editor.state.doc, []);
    expect(snapshot.charCount).toBe(12);
    expect(snapshot.authorshipSpans.map((s) => s.source)).toEqual([
      "ai",
      "ai",
      "ai",
    ]);
    const covered = snapshot.authorshipSpans.reduce(
      (sum, s) => sum + (s.toPos - s.fromPos),
      0,
    );
    expect(covered).toBe(12);
    expect(deriveSceneAiRatio(snapshot)).toBe(100);
  });

  it("入口が渡す meta は programmaticInsert のままで、貼り付けの meta は足さない", () => {
    host(HOST, 3);
    const metas: Array<Record<string, unknown>> = [];
    editor.on("transaction", ({ transaction }) => {
      if (!transaction.docChanged) return;
      metas.push({
        programmaticInsert: transaction.getMeta("programmaticInsert"),
        paste: transaction.getMeta("paste"),
        uiEvent: transaction.getMeta("uiEvent"),
      });
    });

    insert(JSON.stringify(docOf(["あ", "い"])));

    expect(metas).toEqual([
      { programmaticInsert: true, paste: undefined, uiEvent: undefined },
    ]);
  });
});

describe("insertFromSnippet: undo と InsertHighlight の範囲", () => {
  for (const [form, content] of forms(["あ", "い"])) {
    it(`${form}: undo は 1 回で元に戻る（履歴の項目は 1 つ）`, () => {
      host(HOST, 3);
      const before = editor.getJSON();

      insert(content);
      expect(undoDepth(editor.state)).toBe(1);
      editor.commands.undo();

      expect(editor.getJSON()).toEqual(before);
    });
  }

  for (const [where, cursor] of CURSORS) {
    for (const [form, content] of forms(["あ", "い"])) {
      it(`${form}・${where}: lastInsertRange は実際に入った範囲（段落の境界を含む）`, () => {
        host(HOST, cursor);

        insert(content);

        const range = useEditorStore.getState().lastInsertRange;
        expect(range).not.toBeNull();
        expect(range!.chatMessageId).toBe("snippet-s1");
        expect(range!.from).toBe(cursor);
        expect(editor.state.doc.textBetween(range!.from, range!.to, "\n")).toBe(
          "あ\nい",
        );
      });
    }
  }

  for (const [form, content] of forms(["あ", "い"])) {
    it(`${form}: 入れた後のカーソルは、入れた文字の末尾（続けて書ける）`, () => {
      host(HOST, 3);

      insert(content);

      const range = useEditorStore.getState().lastInsertRange!;
      expect(editor.state.selection.empty).toBe(true);
      expect(editor.state.selection.from).toBe(range.to);
    });
  }

  it("1 行の範囲も、入った文字だけ", () => {
    host(HOST, 3);

    insert("あいう");

    const range = useEditorStore.getState().lastInsertRange!;
    expect(editor.state.doc.textBetween(range.from, range.to, "\n")).toBe(
      "あいう",
    );
  });
});

describe("insertFromSnippet: 本文の読み", () => {
  it("複数段落の JSON は、複数の段落で入る（1 行に畳まない）", () => {
    host("<p></p>", 1);

    insert(JSON.stringify(docOf(["一段落目", "二段落目", "三段落目"])));

    expect(lines()).toEqual(["一段落目", "二段落目", "三段落目"]);
  });

  it("hardBreak は行の区切り、ruby は base の文字、mention は @名になる", () => {
    host("<p></p>", 1);
    const body: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "前" },
            { type: "hardBreak" },
            { type: "text", text: "後" },
          ],
        },
        {
          type: "paragraph",
          content: [
            { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
            { type: "mention", attrs: { id: "e2", label: "人物" } },
          ],
        },
      ],
    };

    insert(JSON.stringify(body));

    expect(lines()).toEqual(["前", "後", "漢字@人物"]);
  });

  it("書式の mark は落ち、ルビの annotation は入らない", () => {
    host("<p></p>", 1);
    const body: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "傍点",
              marks: [{ type: "emphasisDots" }],
            },
            { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
          ],
        },
      ],
    };

    insert(JSON.stringify(body));

    const json = JSON.stringify(editor.getJSON());
    expect(json).not.toContain("emphasisDots");
    expect(json).not.toContain("かんじ");
    expect(json).not.toContain('"ruby"');
  });

  it("全記法の本文（表・リスト・引用・ビート）も、段落の文字として入る", () => {
    host("<p></p>", 1);

    expect(insert(JSON.stringify(NOTATION_DOC))).toBe(true);

    const inserted = lines();
    expect(inserted).toContain("小見出し");
    expect(inserted).toContain("引用");
    expect(inserted).toContain("升目");
    expect(inserted).toContain("改行の前");
    expect(inserted).toContain("改行の後");
    expect(
      inserted.some((l) => l.includes("漢字") && l.includes("@人物")),
    ).toBe(true);
    expect(JSON.stringify(editor.getJSON())).not.toContain('"table"');
  });

  it("詳細欄の editor が出す JSON（getJSON）も、弾かれずに入る", () => {
    const detail = new Editor({
      extensions: getDetailEditorExtensions(),
      content: NOTATION_DOC,
    });
    const fromDetail = JSON.stringify(detail.getJSON());
    detail.destroy();
    host("<p></p>", 1);

    expect(insert(fromDetail)).toBe(true);

    expect(lines()).toContain("末尾の段落");
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("HTML の本文に残る字下げと連続する空白は、そのまま入る", () => {
    host("<p></p>", 1);

    insert("<p>  字下げ  と  空白 </p>");

    expect(lines()).toEqual(["  字下げ  と  空白 "]);
  });
});

describe("insertFromSnippet: 入れないもの", () => {
  it("読めない本文（詳細欄の schema に無い node）は、何も入れず、false を返して通知する", () => {
    host(HOST, 3);
    const before = editor.getJSON();

    expect(insert(JSON.stringify(UNREADABLE_DOC))).toBe(false);

    expect(editor.getJSON()).toEqual(before);
    expect(useEditorStore.getState().lastInsertRange).toBeNull();
    expect(h.increment).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledTimes(1);
  });

  it("型は schema にあっても並びが不正な本文（doc 直下に text）も、読めない本文として何も入れない", () => {
    host(HOST, 3);
    const before = editor.getJSON();
    const invalid = { type: "doc", content: [{ type: "text", text: "裸" }] };

    expect(insert(JSON.stringify(invalid))).toBe(false);

    expect(editor.getJSON()).toEqual(before);
    expect(useEditorStore.getState().lastInsertRange).toBeNull();
    expect(h.increment).not.toHaveBeenCalled();
    expect(h.toastError).toHaveBeenCalledTimes(1);
  });

  for (const [name, content] of [
    ["空文字", ""],
    ["空の段落だけの JSON", JSON.stringify(docOf(["", ""]))],
    ["空行だけの平文", "\n\n"],
    ["空の段落だけの HTML", "<p></p><p></p>"],
  ] as const) {
    it(`空の本文（${name}）は、何も入れず false を返し、入れなかった理由を 1 回だけ伝える`, () => {
      host(HOST, 3);
      const before = editor.getJSON();

      expect(insert(content)).toBe(false);

      expect(editor.getJSON()).toEqual(before);
      expect(useEditorStore.getState().lastInsertRange).toBeNull();
      expect(h.increment).not.toHaveBeenCalled();
      expect(undoDepth(editor.state)).toBe(0);
      expect(h.toastInfo).toHaveBeenCalledTimes(1);
      expect(h.toastError).not.toHaveBeenCalled();
    });
  }

  it("空白だけの本文は文字そのままなので入る（空の通知は出ない）", () => {
    host(HOST, 3);

    expect(insert("  ")).toBe(true);

    expect(lines()).toEqual(["前半  後半"]);
    expect(h.toastInfo).not.toHaveBeenCalled();
    expect(h.increment).toHaveBeenCalledTimes(1);
  });

  it("transaction が拒まれた時は、入ったことにせず false を返す（本文・範囲・使用回数・履歴は変わらない）", () => {
    host(HOST, 3);
    // host() の選択の設定は通してから、doc を変える transaction だけを拒む plugin を載せる
    // （書込権限が無い・projection の切替中・Inline AI の generating と同じ形）。
    const key = new PluginKey("rejectDocChange");
    editor.registerPlugin(
      new Plugin({
        key,
        filterTransaction: (transaction) => !transaction.docChanged,
      }),
    );
    const before = editor.getJSON();
    const docBefore = editor.state.doc;

    expect(insert("あ\nい")).toBe(false);

    expect(editor.state.doc).toBe(docBefore);
    expect(editor.getJSON()).toEqual(before);
    expect(useEditorStore.getState().lastInsertRange).toBeNull();
    expect(h.increment).not.toHaveBeenCalled();
    expect(undoDepth(editor.state)).toBe(0);
    expect(h.toastError).not.toHaveBeenCalled();
    expect(h.toastInfo).not.toHaveBeenCalled();

    // 対照: plugin を外せば、同じ入力が入って true になる。
    editor.unregisterPlugin(key);
    expect(insert("あ\nい")).toBe(true);
    expect(lines()).toEqual(["前半あ", "い後半"]);
    expect(useEditorStore.getState().lastInsertRange).not.toBeNull();
    expect(h.increment).toHaveBeenCalledTimes(1);
  });

  it("filterTransaction がすべての transaction を拒んでも、例外を出さず false を返す", () => {
    host(HOST, 3);
    editor.registerPlugin(new Plugin({ filterTransaction: () => false }));
    const docBefore = editor.state.doc;

    expect(insert("あ")).toBe(false);

    expect(editor.state.doc).toBe(docBefore);
    expect(useEditorStore.getState().lastInsertRange).toBeNull();
    expect(h.increment).not.toHaveBeenCalled();
  });

  it("editor が無ければ false", () => {
    expect(insert("あ")).toBe(false);
  });

  it("入れた時は使用回数を 1 度だけ数える（呼び手の加算は別件で残る）", () => {
    host(HOST, 3);

    insert("あ");

    expect(h.increment).toHaveBeenCalledTimes(1);
    expect(h.increment).toHaveBeenCalledWith(expect.anything(), "s1");
  });
});

describe("insertFromSnippet: 帰属の mark が無い schema（file-backed の編集欄）", () => {
  function fileBackedHost(selection: number) {
    editor = new Editor({
      extensions: getFileBackedEditorExtensions(),
      content: docOf(["前半後半"]),
    });
    editor.commands.setTextSelection(selection);
    useEditorStore.getState().setEditor(editor);
    return editor;
  }
  const marksOf = () => JSON.stringify(editor.getJSON()).includes('"marks"');

  it("schema に authorship が無い（この試験の前提）", () => {
    fileBackedHost(3);

    expect(editor.schema.marks["authorship"]).toBeUndefined();
  });

  it("複数行は mark 無しの段落で入り、true を返し、例外を出さない", () => {
    fileBackedHost(3);

    let result: boolean | undefined;
    expect(() => {
      result = insert("あ\nい", "ai");
    }).not.toThrow();

    expect(result).toBe(true);
    expect(lines()).toEqual(["前半あ", "い後半"]);
    expect(marksOf()).toBe(false);
    expect(useEditorStore.getState().lastInsertRange).not.toBeNull();
    expect(h.increment).toHaveBeenCalledTimes(1);
  });

  it("1 行も mark 無しで、その場の文字として入る", () => {
    fileBackedHost(3);

    expect(insert("あ")).toBe(true);

    expect(lines()).toEqual(["前半あ後半"]);
    expect(marksOf()).toBe(false);
  });
});

describe("insertFromSnippet: dropPos", () => {
  const TWO = "<p>一</p><p>二</p>";

  for (const [form, content] of forms(["あ", "い"])) {
    it(`${form}・段落の途中（二の前）に入る`, () => {
      host(TWO, 1);

      expect(insert(content, "human", { dropPos: 4 })).toBe(true);

      expect(lines()).toEqual(["一", "あ", "い二"]);
      expect(
        pieces()
          .flat()
          .filter((p) => p.source)
          .map((p) => p.text),
      ).toEqual(["あ", "い"]);
    });
  }

  // posAtCoords は段落の間（深さ 0）や文書の先頭も返しうる。そこでは host の段落を
  // 壊さず、入れた行が新しい段落として入る。
  for (const [form, one] of forms(["あ"])) {
    it(`${form}・1 行を段落の境界（深さ 0）に落とすと、host の段落の間に入る`, () => {
      host(TWO, 1);

      expect(insert(one, "human", { dropPos: 3 })).toBe(true);

      expect(lines()).toEqual(["一", "あ", "二"]);
    });

    it(`${form}・1 行を文書の先頭（位置 0）に落とすと、先頭の段落になる`, () => {
      host(TWO, 1);

      expect(insert(one, "human", { dropPos: 0 })).toBe(true);

      expect(lines()).toEqual(["あ", "一", "二"]);
    });
  }

  for (const [form, two] of forms(["あ", "い"])) {
    it(`${form}・2 行を段落の境界（深さ 0）に落とすと、host の段落の間に 2 段落が入り、全文字が human`, () => {
      host(TWO, 1);

      expect(insert(two, "human", { dropPos: 3 })).toBe(true);

      expect(lines()).toEqual(["一", "あ", "い", "二"]);
      expect(
        pieces()
          .flat()
          .filter((p) => ["あ", "い"].includes(p.text))
          .map((p) => p.source),
      ).toEqual(["human", "human"]);
    });

    it(`${form}・2 行を文書の先頭（位置 0）に落とすと、先頭に 2 段落が入る`, () => {
      host(TWO, 1);

      expect(insert(two, "human", { dropPos: 0 })).toBe(true);

      expect(lines()).toEqual(["あ", "い", "一", "二"]);
    });
  }

  it("文書の末尾より後ろの dropPos は、末尾に寄せる", () => {
    host(TWO, 1);

    expect(insert("あ", "human", { dropPos: 999 })).toBe(true);

    expect(lines()).toEqual(["一", "二あ"]);
  });

  it("dropPos があれば選択ではなくそこへ入り、range もそこから", () => {
    host(TWO, 2);

    insert(JSON.stringify(docOf(["あ"])), "human", { dropPos: 5 });

    expect(lines()).toEqual(["一", "二あ"]);
    const range = useEditorStore.getState().lastInsertRange!;
    expect(range.from).toBe(5);
    expect(editor.state.doc.textBetween(range.from, range.to, "\n")).toBe("あ");
  });
});

describe("insertFromSnippet: AI 断片の差分は文字で比べる", () => {
  const original = (form: number) =>
    forms(["今日は晴れ", "明日は曇り"])[form][1];
  const current = (form: number) => forms(["今日は晴れ", "明日は雨"])[form][1];

  it("JSON の原本と HTML の現在で、本文が同じなら変更なし（全文字 ai、人の編集なし）", () => {
    host("<p></p>", 1);
    const same = forms(["今日は晴れ", "明日は曇り"]);

    insert(same[2][1], "ai", {
      originalContent: same[0][1],
      chatMessageId: "msg-1",
    });

    expect(pieces()).toEqual([
      [
        {
          text: "今日は晴れ",
          source: "ai",
          originalLength: 10,
          chatMessageId: "msg-1",
        },
      ],
      [
        {
          text: "明日は曇り",
          source: "ai",
          originalLength: 10,
          chatMessageId: "msg-1",
        },
      ],
    ]);
  });

  it("平文の原本と JSON の現在でも、本文が同じなら変更なし", () => {
    host("<p></p>", 1);
    const same = forms(["一行目", "二行目"]);

    insert(same[0][1], "ai", { originalContent: same[1][1] });

    expect(
      pieces()
        .flat()
        .every((p) => p.source === "ai"),
    ).toBe(true);
  });

  it("編集した所だけ human、変えない所は ai（段落をまたいで segment ごとの帰属を保つ）", () => {
    host("<p></p>", 1);

    insert(current(2), "ai", {
      originalContent: original(0),
      chatMessageId: "msg-1",
    });

    expect(lines()).toEqual(["今日は晴れ", "明日は雨"]);
    const flat = pieces().flat();
    expect(flat.filter((p) => p.source === "human").map((p) => p.text)).toEqual(
      ["雨"],
    );
    expect(flat.filter((p) => p.source === "ai").map((p) => p.text)).toEqual([
      "今日は晴れ",
      "明日は",
    ]);
    const human = flat.find((p) => p.source === "human")!;
    expect(human.chatMessageId).toBeNull();
    const aiNode = flat.find((p) => p.text === "明日は")!;
    expect(aiNode.chatMessageId).toBe("msg-1");
    // segment ごとの originalLength（段落の区切りを除く）
    expect(flat.find((p) => p.text === "今日は晴れ")!.originalLength).toBe(8);
    expect(human.originalLength).toBe(1);
  });

  it("human の断片は原本があっても差分にしない", () => {
    host("<p></p>", 1);

    insert(current(2), "human", { originalContent: original(0) });

    expect(
      pieces()
        .flat()
        .every((p) => p.source === "human"),
    ).toBe(true);
  });
});

describe("insertFromSnippet: 本番で載る plugin（帰属の表示・AI 編集の検出）の下でも崩れない", () => {
  // useAttribution.ts と同じ順序で、後から登録する。
  function productionHost(html: string, cursor: number) {
    host(html, cursor);
    editor.registerPlugin(createAttributionPlugin());
    editor.registerPlugin(createAiEditedPlugin());
    useAttributionStore.setState({ showAttribution: true, filterSource: null });
  }

  for (const [form, content] of forms(["あい", "うえお"])) {
    it(`${form}: ai の複数段落を段落の途中に入れても、入れた全 text node が ai のまま`, () => {
      productionHost(HOST, 3);

      insert(content, "ai", { chatMessageId: "msg-1" });

      expect(pieces()).toEqual([
        [
          { text: "前半" },
          {
            text: "あい",
            source: "ai",
            originalLength: 5,
            chatMessageId: "msg-1",
          },
        ],
        [
          {
            text: "うえお",
            source: "ai",
            originalLength: 5,
            chatMessageId: "msg-1",
          },
          { text: "後半" },
        ],
      ]);
    });
  }

  it("差分の経路でも、human と ai の区切りが保たれる", () => {
    productionHost("<p></p>", 1);
    const [, , html] = forms(["今日は晴れ", "明日は雨"]);
    const [, , originalHtml] = forms(["今日は晴れ", "明日は曇り"]);

    insert(html[1], "ai", {
      originalContent: originalHtml[1],
      chatMessageId: "msg-1",
    });

    expect(
      pieces().map((block) => block.map((p) => [p.text, p.source])),
    ).toEqual([
      [["今日は晴れ", "ai"]],
      [
        ["明日は", "ai"],
        ["雨", "human"],
      ],
    ]);
  });

  it("入れた後に続けて打つと、打った文字だけが human で、入れた ai の文字は ai のまま", () => {
    productionHost("<p></p>", 1);
    insert(JSON.stringify(docOf(["あい", "うえお"])), "ai", {
      chatMessageId: "msg-1",
    });

    editor.commands.insertContent("打");

    const flat = pieces().flat();
    expect(flat.filter((p) => p.source === "ai").map((p) => p.text)).toEqual([
      "あい",
      "うえお",
    ]);
    expect(lines().join("|")).toBe("あい|うえお打");
  });
});
