// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { resetHistory } from "../document/historyReset";
import { getEditorExtensions } from "../extensions";
import { useReorderModifierStore } from "./reorderModifierStore";

vi.mock("@/features/project/projectStore", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/project/projectStore")>();
  return {
    ...actual,
    getCurrentProjectLanguage: () => "en",
  };
});

function pressKey(
  ed: Editor,
  key: string,
  opts: KeyboardEventInit = {},
): boolean {
  const event = new KeyboardEvent("keydown", { key, ...opts });
  return (
    ed.view.someProp("handleKeyDown", (handler) => handler(ed.view, event)) ??
    false
  );
}

describe("ReorderInteractionExtension altShift undo batch", () => {
  let editor: Editor;

  afterEach(() => {
    editor?.destroy();
    useReorderModifierStore.setState({ mode: "none", granularity: "sentence" });
  });

  it("groups swaps during Alt+Shift into a single undo step", () => {
    const original = "She stood at the gate.";
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: `<p>${original}</p>`,
    });
    editor.commands.setReorderGranularity("phrase");
    editor.commands.setTextSelection(5);
    // happy-dom の focus() では view.hasFocus() が true にならないため、実アプリ
    // のバッチ経路（セッション生成→swap 除外→commit）を強制的に通す。
    editor.view.hasFocus = () => true;

    useReorderModifierStore.getState().setMode("altShift");
    expect(
      pressKey(editor, "ArrowRight", { altKey: true, shiftKey: true }),
    ).toBe(true);
    expect(editor.state.doc.textContent).toBe("She at the gate. stood");

    useReorderModifierStore.getState().setMode("none");

    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.textContent).toBe(original);
    expect(editor.commands.undo()).toBe(false);
  });

  it("requires only one undo after multiple swaps in one Alt+Shift hold", () => {
    const original = "AAA. BBB. CCC.";
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: `<p>${original}</p>`,
    });
    editor.commands.setReorderGranularity("sentence");
    editor.commands.setTextSelection(1);
    editor.view.hasFocus = () => true;

    useReorderModifierStore.getState().setMode("altShift");
    expect(
      pressKey(editor, "ArrowRight", { altKey: true, shiftKey: true }),
    ).toBe(true);
    expect(editor.state.doc.textContent).toBe("BBB. AAA. CCC.");
    expect(
      pressKey(editor, "ArrowRight", { altKey: true, shiftKey: true }),
    ).toBe(true);
    expect(editor.state.doc.textContent).toBe("BBB. CCC. AAA.");

    useReorderModifierStore.getState().setMode("none");

    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.textContent).toBe(original);
    expect(editor.commands.undo()).toBe(false);
  });

  it("undo only reverts the reordered range, not unrelated content", () => {
    // 段落2「Keep me.」は入替えと無関係。commit イベントが全文 replace だと、
    // 後続の（履歴外）変更を巻き込んで undo が全体を巻き戻す＝データ消失。
    // 差分範囲に限定した commit なら段落2の変更は保持される。
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content: `<p>AAA. BBB. CCC.</p><p>Keep me.</p>`,
    });
    editor.commands.setReorderGranularity("sentence");
    editor.commands.setTextSelection(1);
    editor.view.hasFocus = () => true;

    useReorderModifierStore.getState().setMode("altShift");
    expect(
      pressKey(editor, "ArrowRight", { altKey: true, shiftKey: true }),
    ).toBe(true);
    useReorderModifierStore.getState().setMode("none");
    expect(editor.state.doc.textContent).toBe("BBB. AAA. CCC.Keep me.");

    // 履歴外の別段落変更（live sync / 外部更新を模擬）。
    const endPos = editor.state.doc.content.size - 1;
    editor.view.dispatch(
      editor.state.tr.insertText("!", endPos).setMeta("addToHistory", false),
    );
    expect(editor.state.doc.textContent).toBe("BBB. AAA. CCC.Keep me.!");

    // reorder の undo は段落1だけを戻し、段落2の「!」は保持する。
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.textContent).toBe("AAA. BBB. CCC.Keep me.!");
  });
});

describe("Alt+Shift 押下中に分割の相手の本文が届く（記録を空にする差し替え）", () => {
  let editor: Editor;

  afterEach(() => {
    editor?.destroy();
    useReorderModifierStore.setState({ mode: "none", granularity: "sentence" });
  });

  const text = () => editor.state.doc.textContent;
  const swapDown = () =>
    pressKey(editor, "ArrowRight", { altKey: true, shiftKey: true });
  const release = () => useReorderModifierStore.getState().setMode("none");

  function hold(content: string): void {
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content,
    });
    editor.commands.setReorderGranularity("sentence");
    editor.commands.setTextSelection(1);
    editor.view.hasFocus = () => true;
    useReorderModifierStore.getState().setMode("altShift");
  }

  // EditorPane の 2 つの経路と同じ組み方（写しは本文の後、保存の通知は本文の前に空にする）。
  const receivers = {
    写し: (next: string) =>
      editor
        .chain()
        .setContent(next, { emitUpdate: false })
        .command(({ tr }) => resetHistory(tr))
        .run(),
    保存の通知: (next: string) =>
      editor
        .chain()
        .command(({ tr }) => resetHistory(tr))
        .setContent(next, { emitUpdate: false })
        .run(),
  };

  it.each(["写し", "保存の通知"] as const)(
    "%sを受けた後、何も動かさず離すと undo の記録は増えない",
    (route) => {
      hold("<p>AAA. BBB.</p>");
      receivers[route]("<p>AAA. BBB. PEER.</p>");

      release();

      expect(undoDepth(editor.state)).toBe(0);
      expect(editor.commands.undo()).toBe(false);
      expect(text()).toBe("AAA. BBB. PEER.");
    },
  );

  it.each(["写し", "保存の通知"] as const)(
    "%sを受けた後に入れ替えて離すと、undo は入れ替えた分だけを戻す",
    (route) => {
      hold("<p>AAA. BBB.</p>");
      receivers[route]("<p>AAA. BBB. PEER.</p>");
      editor.commands.setTextSelection(1);
      expect(swapDown()).toBe(true);
      expect(text()).toBe("BBB. AAA. PEER.");

      release();

      expect(undoDepth(editor.state)).toBe(1);
      expect(editor.commands.undo()).toBe(true);
      expect(text()).toBe("AAA. BBB. PEER.");
      expect(editor.commands.undo()).toBe(false);
    },
  );

  it("押した時の caret より短い本文を受けても、入れ替えた分を undo できる", () => {
    hold("<p>AAA. BBB. CCC. DDD.</p>");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    // 起点の caret は長い本文の末尾。差し替え後の本文には無い位置になる。
    release();
    useReorderModifierStore.getState().setMode("altShift");
    receivers["写し"]("<p>EE. FF.</p>");
    editor.commands.setTextSelection(1);
    expect(swapDown()).toBe(true);

    release();

    expect(editor.commands.undo()).toBe(true);
    expect(text()).toBe("EE. FF.");
    expect(editor.commands.undo()).toBe(false);
  });

  // 実際の EditorPane は未保存の画面に相手の本文を当てないので、この順は起きない見込み。
  // 起きた場合の振る舞いを固定する: 受ける前に入れ替えた分は元に戻せなくなる。
  it("入れ替えた後に受けた場合は、受けた本文が起点になり、前の入れ替えは戻せない", () => {
    hold("<p>AAA. BBB.</p>");
    expect(swapDown()).toBe(true);
    receivers["写し"]("<p>BBB. AAA. PEER.</p>");

    release();

    expect(undoDepth(editor.state)).toBe(0);
    expect(editor.commands.undo()).toBe(false);
    expect(text()).toBe("BBB. AAA. PEER.");
  });
});
