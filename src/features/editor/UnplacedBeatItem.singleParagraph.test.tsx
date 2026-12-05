// @vitest-environment happy-dom
/**
 * 未配置ビートの欄は段落 1 つだけ。置き場が持つのは先頭の段落の中身だけなので、欄が 2 つ目の
 * 段落や箇条書きを作れると、打った文が通知なく保存されない。欄は本物の TipTap を使う。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { Editor } from "@tiptap/core";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { UnplacedBeatItem } from "./UnplacedBeatItem";

const SCENE = "s1";
const EMPTY: UnplacedBeat[] = [];
const popup = vi.fn();

const store = () => useUnplacedBeatsStore.getState();
const storedContent = () => store().getBeats(SCENE)[0]!.content;
const load = (content: UnplacedBeat["content"]) =>
  store().setBeats(
    SCENE,
    [{ id: "u1", beatType: "free", pov: null, collapsed: false, content }],
    "load",
  );

function Fields() {
  const beats = useUnplacedBeatsStore(
    (state) => state.sceneBeats[SCENE] ?? EMPTY,
  );
  return (
    <DndContext>
      {beats.map((item) => (
        <UnplacedBeatItem
          key={item.id}
          sceneId={SCENE}
          beat={item}
          mainEditor={null}
          setMentionPopup={popup}
        />
      ))}
    </DndContext>
  );
}

async function openField() {
  const view = render(<Fields />);
  await act(async () => {});
  const element = view.container.querySelector(".ProseMirror");
  return {
    view,
    editor: (element as unknown as { editor: Editor }).editor,
  };
}

/** 実際の打鍵と同じく、入力規則を通して 1 文字ずつ入れる。 */
const typeChars = (editor: Editor, value: string) =>
  act(async () => {
    editor.commands.focus("end");
    for (const char of value) {
      const { from, to } = editor.state.selection;
      const insert = () => editor.state.tr.insertText(char, from, to);
      const handled = editor.view.someProp("handleTextInput", (handler) =>
        handler(editor.view, from, to, char, insert),
      );
      if (!handled) editor.view.dispatch(insert());
    }
  });

const press = (editor: Editor, key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", { key, ...init });
    editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, event),
    );
  });

const plain = (content: UnplacedBeat["content"]) =>
  content
    .map((node) => (node.type === "hardBreak" ? "\n" : (node.text ?? "")))
    .join("");

describe("UnplacedBeatItem — 段落は 1 つだけ", () => {
  beforeEach(() => {
    store().resetForProject();
    popup.mockClear();
    load([{ type: "text", text: "一行目" }]);
  });

  it.each([
    ["Enter", {}],
    ["Enter（Shift）", { shiftKey: true }],
  ] as const)(
    "%s は欄の中の改行になり、後の文も保存される",
    async (_, init) => {
      const { view, editor } = await openField();
      await act(async () => void editor.commands.focus("end"));

      await press(editor, "Enter", init);
      await typeChars(editor, "二行目");

      expect(editor.state.doc.childCount).toBe(1);
      expect(plain(storedContent())).toBe("一行目\n二行目");

      // 開き直しても残る。
      const saved = structuredClone(storedContent());
      view.unmount();
      load(saved);
      const reopened = await openField();
      expect(reopened.editor.getText()).toBe("一行目\n二行目");
    },
  );

  it.each([
    "- 項目",
    "1. 項目",
    "> 引用",
    "# 見出し",
    "--- 後の文",
    "``` コード",
  ])("行頭の「%s」は文字のまま残る", async (typed) => {
    load([]);
    const { editor } = await openField();

    await typeChars(editor, typed);

    expect(editor.state.doc.firstChild?.type.name).toBe("paragraph");
    expect(plain(storedContent())).toBe(typed);
  });

  it("複数の段落を貼ると、改行でつながった 1 段落になる", async () => {
    const { editor } = await openField();
    await act(async () => void editor.commands.focus("end"));

    await act(async () => {
      editor.view.pasteText("と二\n三行目\n四行目");
    });

    expect(editor.state.doc.childCount).toBe(1);
    expect(plain(storedContent())).toBe("一行目と二\n三行目\n四行目");
  });

  it("箇条書きの HTML を貼っても、文がすべて残る", async () => {
    load([]);
    const { editor } = await openField();

    await act(async () => {
      editor.view.pasteHTML("<ul><li>甲</li><li>乙</li></ul>");
    });

    expect(editor.state.doc.childCount).toBe(1);
    expect(plain(storedContent())).toBe("甲\n乙");
  });

  it("@ の候補が開いている間の Enter は、改行を入れない", async () => {
    load([]);
    const { editor } = await openField();
    await typeChars(editor, "@");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(popup).toHaveBeenLastCalledWith(expect.anything());
    expect(popup.mock.lastCall?.[0]).not.toBeNull();

    await press(editor, "Enter");

    expect(plain(storedContent())).toBe("@");
  });

  const text = (value: string) => ({ type: "text", text: value });
  const paragraph = (value: string) => ({
    type: "paragraph",
    content: [text(value)],
  });
  const item = (value: string) => ({
    type: "listItem",
    content: [paragraph(value)],
  });

  it.each([
    ["箇条書き", [item("甲"), item("乙")], "甲\n乙"],
    ["引用", [paragraph("甲"), paragraph("乙")], "甲\n乙"],
  ])(
    "保存済みの%sの中身は文字に直して読み、続けて打てる",
    async (_, content, expected) => {
      load(content);
      const { editor } = await openField();
      expect(editor.getText()).toBe(expected);

      await typeChars(editor, "と続き");

      expect(plain(storedContent())).toBe(`${expected}と続き`);
    },
  );

  it("直す所が無い中身は、読み込んだ配列のまま持つ", () => {
    const content = [
      text("甲"),
      { type: "hardBreak" },
      { type: "mention", attrs: { id: "e1", label: "名前" } },
    ];
    load(content);

    expect(storedContent()).toBe(content);
  });
});
