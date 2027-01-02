// @vitest-environment happy-dom
import { Editor, type JSONContent } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import { getEditorExtensions } from "./extensions";
import { getDocText } from "./RubyNode";
import {
  createTrashBinCapturePlugin,
  META_ORIGIN,
} from "./TrashBinCapturePlugin";

const tokyo = {
  type: "ruby",
  attrs: { base: "東京", annotation: "とうきょう", baseAuthorship: null },
};
const text = (text: string) => ({ type: "text", text });
const dotted = (value: string) => ({
  ...text(value),
  marks: [{ type: "emphasisDots" }],
});

let editor: Editor;
function open(...content: JSONContent[]) {
  editor = new Editor({
    extensions: getEditorExtensions(),
    content: { type: "doc", content: [{ type: "paragraph", content }] },
  });
}

function openWithTrash(...content: JSONContent[]) {
  vi.useFakeTimers();
  useTrashBinStore.getState().resetForProject("default-project");
  open(...content);
  editor.registerPlugin(createTrashBinCapturePlugin());
  editor.commands.setMeta(META_ORIGIN, { kind: "scene", id: "s1" });
}

function inlineJSON() {
  return editor.getJSON().content?.[0].content;
}

function searchRegex(query: string) {
  editor.commands.setFindOptions({ useRegex: true });
  editor.commands.setFindQuery(query);
}

afterEach(() => {
  editor?.destroy();
  vi.useRealTimers();
});

it.each([
  ["replaceOne", "東京駅", "東京駅と東京北港駅", 0],
  ["replaceAll", "東京駅", "東京駅と東京駅", 0],
  ["replaceOne", "", "と東京北港駅", 1],
  ["replaceAll", "", "と", 2],
] as const)(
  "%s で東京北港駅を「%s」に置換した時の本文・ゴミ箱と1回の取り消し",
  (command, replacement, expected, count) => {
    openWithTrash(text("東京北港駅と東京北港駅"));
    const before = editor.getJSON();
    editor.commands.setFindQuery("東京北港駅");
    editor.commands[command](replacement);
    // 削除のバッファが確定し、まだ保存待ちの間に調べる。
    vi.advanceTimersByTime(600);
    expect(getDocText(editor.state.doc)).toBe(expected);
    expect(useTrashBinStore.getState().pendingQueue).toHaveLength(count);

    expect(editor.commands.undo()).toBe(true);
    vi.advanceTimersByTime(600);
    expect(editor.getJSON()).toEqual(before);
    expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
  },
);

it.each(["選択削除", "切り取り", "replaceOne", "replaceAll"] as const)(
  "%s で消した東京駅は読みを含めず出典ごとゴミ箱に入り、1回の取り消しで戻る",
  (command) => {
    const attrs = {
      source: "ai",
      model: "test/model",
      chatMessageId: "m1",
      traceId: "t1",
      timestamp: "2026-01-01T00:00:00Z",
    };
    openWithTrash(
      text("旧"),
      { ...tokyo, marks: [{ type: "authorship", attrs }] },
      text("駅前"),
    );
    const before = editor.getJSON();
    const range = { from: 2, to: 4 };
    if (command === "選択削除") {
      editor.commands.setTextSelection(range);
      editor.commands.deleteSelection();
    } else if (command === "切り取り") {
      editor.commands.setTextSelection(range);
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("cut", {
          clipboardData: new DataTransfer(),
          bubbles: true,
          cancelable: true,
        }),
      );
    } else {
      editor.commands.setFindQuery("東京駅");
      editor.commands[command]("");
    }
    vi.advanceTimersByTime(600);
    expect(getDocText(editor.state.doc)).toBe("旧前");
    const { pendingQueue } = useTrashBinStore.getState();
    expect(pendingQueue).toHaveLength(1);
    expect(pendingQueue[0].data).toMatchObject({
      previewText: "東京駅",
      payload: {
        text: "東京駅",
        spans: [
          { text: "東京", ...attrs },
          { text: "駅", source: "human" },
        ],
      },
    });

    expect(editor.commands.undo()).toBe(true);
    vi.advanceTimersByTime(600);
    expect(editor.getJSON()).toEqual(before);
    expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
  },
);

it.each([
  ["東京", "とうきょう", ["東京"]],
  ["𠮷", "よし", []],
] as const)(
  "ルビだけを空に置換した時は親文字「%s」の字数で残す",
  (base, annotation, expected) => {
    openWithTrash({ type: "ruby", attrs: { base, annotation } });
    editor.commands.setFindQuery(base);
    editor.commands.replaceOne("");
    vi.advanceTimersByTime(600);
    expect(getDocText(editor.state.doc)).toBe("");
    const { pendingQueue } = useTrashBinStore.getState();
    expect(pendingQueue.map((p) => p.data.previewText)).toEqual(expected);
  },
);

it("ルビの読みだけの変更は削除として扱わない", () => {
  openWithTrash(tokyo);
  editor.commands.setNodeSelection(1);
  editor.commands.setRuby("東京", "とうけい");
  vi.advanceTimersByTime(600);
  expect(inlineJSON()).toEqual([
    {
      type: "ruby",
      attrs: { base: "東京", annotation: "とうけい", baseAuthorship: null },
    },
  ]);
  expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
});

it("置換で変わらない先頭と末尾にそれぞれの出典を残す", () => {
  const sourced = (value: string, source: "ai" | "unknown") => ({
    ...text(value),
    marks: [{ type: "authorship", attrs: { source } }],
  });
  open(sourced("東京北", "ai"), sourced("港駅", "unknown"));
  editor.commands.setFindQuery("東京北港駅");
  editor.commands.replaceOne("東京南駅");
  expect(inlineJSON()).toMatchObject([
    sourced("東京", "ai"),
    text("南"),
    sourced("駅", "unknown"),
  ]);
});

it("同じ段落のルビと通常の文字を長く全部置換しても位置がずれない", () => {
  open(tokyo, text("駅と東京駅前"));
  editor.commands.setFindQuery("東京駅");
  editor.commands.replaceAll("東京北港駅");
  expect(inlineJSON()).toEqual([tokyo, text("北港駅と東京北港駅前")]);
  editor.commands.setFindQuery("北港駅");
  expect(editor.storage.findReplace.matches).toEqual([
    { from: 2, to: 5 },
    { from: 8, to: 11 },
  ]);
});

it("正規表現の先頭1字置換で𠮷の片割れを残さない", () => {
  open(text("𠮷田"));
  searchRegex("^.");
  editor.commands.replaceOne("吉");
  expect(getDocText(editor.state.doc)).toBe("吉田");
  expect(inlineJSON()).toEqual([text("吉田")]);
});

it("語の一部だけに傍点があっても語全体を検索できる", () => {
  open(text("目"), dotted("印"), text("と目印"));
  editor.commands.setFindQuery("目印");
  expect(inlineJSON()).toEqual([text("目"), dotted("印"), text("と目印")]);
  editor.commands.replaceAll("標識");
  expect(getDocText(editor.state.doc)).toBe("標識と標識");
  expect(inlineJSON()).toEqual([text("標識と標識")]);
});

it("親文字そのものの完全一致が検索結果に出る", () => {
  open(tokyo, text("と東京"));
  editor.commands.setFindQuery("東京");
  expect(editor.storage.findReplace.matches).toEqual([
    { from: 1, to: 2 },
    { from: 3, to: 5 },
  ]);
  expect(inlineJSON()).toEqual([tokyo, text("と東京")]);
});

it("同じ文字列への置換で傍点を消さない", () => {
  open(dotted("重要"));
  const before = editor.getJSON();
  editor.commands.setFindQuery("重要");
  editor.commands.replaceOne("重要");
  expect(editor.getJSON()).toEqual(before);
});

it("行頭だけを置換しても行の途中の傍点語を巻き込まない", () => {
  editor = new Editor({
    extensions: getEditorExtensions(),
    content: '<p>猫と<span class="emphasis-dots">猫</span></p>',
  });
  searchRegex("^猫");
  editor.commands.replaceAll("犬");
  expect(editor.state.doc.textContent).toBe("犬と猫");
  expect(inlineJSON()).toEqual([text("犬と"), dotted("猫")]);
});

it("東京タワーを東京駅に置換しても東京の読みを残す", () => {
  open(tokyo, text("タワーへ"));
  editor.commands.setFindQuery("東京タワー");
  editor.commands.replaceOne("東京駅");
  expect(inlineJSON()).toEqual([tokyo, text("駅へ")]);
});

it("彼女はを彼女がに置換しても女の傍点を残す", () => {
  open(text("彼"), dotted("女"), text("は来た"));
  editor.commands.setFindQuery("彼女は");
  editor.commands.replaceAll("彼女が");
  expect(inlineJSON()).toEqual([text("彼"), dotted("女"), text("が来た")]);
});

it("共通の先頭と末尾の間だけを削除・挿入しても両端の装飾と読みを残す", () => {
  open(dotted("旧"), text("都"), tokyo);
  editor.commands.setFindQuery("旧都東京");
  editor.commands.replaceOne("旧東京");
  expect(inlineJSON()).toEqual([dotted("旧"), tokyo]);
  editor.commands.setFindQuery("旧東京");
  editor.commands.replaceOne("旧・東京");
  expect(inlineJSON()).toEqual([dotted("旧"), text("・"), tokyo]);
});

it("親文字の一部だけが同じなら読みを新しい語に移さない", () => {
  open(tokyo, text("へ"));
  editor.commands.setFindQuery("東京");
  editor.commands.replaceOne("東山");
  expect(inlineJSON()).toEqual([text("東山へ")]);
});

it.each(["𠮶", "𠞷"])(
  "𠮷と%sの共通部分をサロゲート対の途中で切らない",
  (next) => {
    open({ ...text("𠮷"), marks: [{ type: "authorship" }] });
    editor.commands.setFindQuery("𠮷");
    editor.commands.replaceOne(next);
    expect(inlineJSON()).toEqual([text(next)]);
  },
);

it("置換後には共通の装飾だけを引き継ぎ、出典や注釈は移さない", () => {
  const common = [
    { type: "bold" },
    { type: "authorship", attrs: { source: "ai" } },
    { type: "peAnnotation", attrs: { annotationId: "a1" } },
  ];
  open(
    { ...text("目"), marks: [...common, { type: "emphasisDots" }] },
    { ...text("印"), marks: common },
  );
  editor.commands.setFindQuery("目印");
  editor.commands.replaceOne("標識");
  expect(inlineJSON()).toEqual([
    { ...text("標識"), marks: [{ type: "bold" }] },
  ]);
});

it.each([
  { type: "hardBreak" },
  { type: "mention", attrs: { id: "1", label: "猫" } },
])("$type を挟む文字をつなげて置換しない", (separator) => {
  open(text("東"), separator, text("京"));
  const before = editor.getJSON();
  editor.commands.setFindQuery("東京");
  expect(editor.storage.findReplace.matches).toEqual([]);
  editor.commands.replaceAll("大阪");
  expect(editor.getJSON()).toEqual(before);
});

it.each(["東", "京"])("親文字の部分一致「%s」を置換しない", (part) => {
  open(tokyo, text("へ"));
  editor.commands.setFindQuery(part);
  expect(editor.storage.findReplace.matches).toEqual([]);
  editor.commands.replaceAll("別");
  expect(inlineJSON()).toEqual([tokyo, text("へ")]);
});

it("空一致を飛ばして後続の一致だけを置換する", () => {
  open(dotted("𠮷"), text("田"));
  searchRegex("(?=𠮷)|田|$");
  expect(editor.storage.findReplace.matches).toEqual([{ from: 3, to: 4 }]);
  editor.commands.replaceAll("野");
  expect(inlineJSON()).toEqual([dotted("𠮷"), text("野")]);
});

it.each([
  ["a-b「c」", "\\-", 2, 3],
  ["a-b「c」", "\\「", 4, 5],
  ["a{b}", "{b}", 2, 5],
] as const)(
  "%s で従来の正規表現 %s が1件一致する",
  (value, query, from, to) => {
    open(text(value));
    searchRegex(query);
    expect(editor.storage.findReplace).toMatchObject({
      regexError: false,
      matches: [{ from, to }],
    });
  },
);

it.each(["^.", "[\\uDC00-\\uDFFF]"])(
  "u なしでも %s で𠮷の片側を置換しない",
  (part) => {
    open(text("𠮷-田"));
    searchRegex(`\\-|${part}`);
    expect(editor.storage.findReplace.matches).toEqual([{ from: 3, to: 4 }]);
    editor.commands.replaceAll("・");
    expect(inlineJSON()).toEqual([text("𠮷・田")]);
  },
);

it("u の有無によらず不正な式は構文エラーにする", () => {
  open(text("a[b"));
  searchRegex("[");
  expect(editor.storage.findReplace).toMatchObject({
    regexError: true,
    matches: [],
  });
});
