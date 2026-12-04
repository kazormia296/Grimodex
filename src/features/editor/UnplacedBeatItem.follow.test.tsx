// @vitest-environment happy-dom
/**
 * 未配置ビートの欄は、置き場が欄の外で変わったら追いつく。追いつかないと、欄は古い文の
 * ままになり、次の打鍵が古い文で置き場を上書きして、外の編集が通知なく消える。
 * 欄は本物の TipTap を使う。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { Editor } from "@tiptap/core";
import { useUnplacedBeatsStore } from "@/features/editor/beat/unplacedBeatsStore";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { blockUnplacedBeatEditing } from "./inlineAi/inlineAiPeerGuard";
import { UnplacedBeatItem } from "./UnplacedBeatItem";

vi.mock("./inlineAi/inlineAiPeerGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inlineAi/inlineAiPeerGuard")>()),
  blockUnplacedBeatEditing: vi.fn(() => false),
}));

const SCENE = "s1";
const EMPTY: UnplacedBeat[] = [];

const beat = (text: string): UnplacedBeat => ({
  id: "u1",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [{ type: "text", text }],
});

const store = () => useUnplacedBeatsStore.getState();
const storedText = () =>
  store()
    .getBeats(SCENE)[0]
    ?.content.map((node) => node.text)
    .join("");

function Fields({ onPopup }: { onPopup: (popup: unknown) => void }) {
  const beats = useUnplacedBeatsStore((s) => s.sceneBeats[SCENE] ?? EMPTY);
  return (
    <DndContext>
      {beats.map((item) => (
        <UnplacedBeatItem
          key={item.id}
          sceneId={SCENE}
          beat={item}
          mainEditor={null}
          setMentionPopup={onPopup}
        />
      ))}
    </DndContext>
  );
}

/** 同じ場面の欄を、面ごとの候補の受け口を付けて描く（2 枚なら分割表示の左右）。 */
async function renderFields(
  count = 1,
  popups: ((popup: unknown) => void)[] = [],
): Promise<Editor[]> {
  const view = render(
    <>
      {Array.from({ length: count }, (_, index) => (
        <Fields key={index} onPopup={popups[index] ?? (() => {})} />
      ))}
    </>,
  );
  await act(async () => {});
  return [...view.container.querySelectorAll(".ProseMirror")].map(
    (element) => (element as unknown as { editor: Editor }).editor,
  );
}

async function type(editor: Editor, text: string) {
  await act(async () => {
    editor.commands.focus("end");
    editor.commands.insertContent(text);
  });
}

beforeEach(() => {
  vi.mocked(blockUnplacedBeatEditing).mockReturnValue(false);
  store().resetForProject();
  store().setBeats(SCENE, [beat("古い文")], "load");
});

describe("UnplacedBeatItem — 欄の外の書換えへの追従", () => {
  it("置き場が欄の外で変わったら欄が追いつき、次の打鍵は新しい文の続きになる", async () => {
    const [editor] = await renderFields();

    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "Grid の文" }],
      });
    });

    expect(editor.getText()).toBe("Grid の文");
    await type(editor, "続き");
    expect(storedText()).toBe("Grid の文続き");
  });

  it("追いつく時に置き場へ書き戻さない（保存を予約しない）", async () => {
    const [editor] = await renderFields();
    const saves = vi.fn();
    store().subscribe(SCENE, saves);

    await act(async () => {
      store().setBeats(SCENE, [beat("読み直した文")], "load");
    });

    expect(editor.getText()).toBe("読み直した文");
    expect(saves).not.toHaveBeenCalled();
    expect(storedText()).toBe("読み直した文");
  });

  it("保存の失敗で置き場が戻った時も、欄は置き場に合わせる", async () => {
    const [editor] = await renderFields();
    const previous = store().getBeats(SCENE);
    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "保存できない文" }],
      });
    });
    expect(editor.getText()).toBe("保存できない文");

    await act(async () => {
      store().setBeats(SCENE, previous);
    });

    expect(editor.getText()).toBe("古い文");
  });

  it("打った後の巻き戻しでも、欄は置き場に合わせる", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    const previous = store().getBeats(SCENE);
    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "別の文" }],
      });
    });

    await act(async () => {
      store().setBeats(SCENE, previous);
    });

    expect(editor.getText()).toBe("古い文と打鍵");
  });

  it("追いついた後の undo で、前の文は戻らない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "Grid の文" }],
      });
    });

    await act(async () => {
      editor.commands.undo();
    });

    expect(editor.getText()).toBe("Grid の文");
    expect(storedText()).toBe("Grid の文");
  });

  it("同じ中身の読み直しでは欄を差し替えず、undo とカーソルが残る", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await act(async () => {
      editor.commands.setTextSelection(2);
    });

    await act(async () => {
      store().setBeats(SCENE, structuredClone(store().getBeats(SCENE)), "load");
    });

    expect(editor.state.selection.from).toBe(2);
    await act(async () => {
      editor.commands.undo();
    });
    expect(editor.getText()).toBe("古い文");
  });

  it("文字を消した後に追いついた欄の undo で、消した文字が新しい文に混ざらない", async () => {
    const [editor] = await renderFields();
    await act(async () => {
      editor.commands.focus("end");
      const end = editor.state.selection.from;
      editor.commands.deleteRange({ from: end - 1, to: end });
    });
    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "Grid の文" }],
      });
    });

    await act(async () => {
      editor.commands.undo();
    });

    expect(editor.getText()).toBe("Grid の文");
    expect(storedText()).toBe("Grid の文");
  });

  it("省いた属性があるだけの読み直しでは欄を差し替えない", async () => {
    const mention = { type: "mention", attrs: { id: "e1", label: "名前" } };
    store().setBeats(
      SCENE,
      [{ ...beat(""), content: [mention, { type: "text", text: "の話" }] }],
      "load",
    );
    const [editor] = await renderFields();
    await act(async () => {
      editor.commands.setTextSelection(3);
    });

    await act(async () => {
      store().setBeats(SCENE, structuredClone(store().getBeats(SCENE)), "load");
    });

    expect(editor.state.selection.from).toBe(3);
  });

  it("打っている欄で @ の候補が開いたまま欄の外で変わったら、候補は閉じる", async () => {
    const popup = vi.fn();
    const [editor] = await renderFields(1, [popup]);
    await type(editor, " @");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(popup).toHaveBeenLastCalledWith(
      expect.objectContaining({ items: expect.any(Array) }),
    );

    await act(async () => {
      store().setBeats(SCENE, [beat("読み直した文")], "load");
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(popup).toHaveBeenLastCalledWith(null);
  });

  it("変換中に打った後で欄の外の変更が来て、そのまま確定しても、欄の文が残り置き場に戻る", async () => {
    const [editor] = await renderFields();
    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionstart"));
    });
    await type(editor, "と変換");
    await act(async () => {
      store().setBeats(SCENE, [beat("変換中に来た文")], "load");
    });

    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionend"));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(editor.getText()).toBe("古い文と変換");
    expect(storedText()).toBe("古い文と変換");
  });

  it("追いつく時に差し替えるのは先頭の段落だけで、欄の 2 段落目は消さない", async () => {
    const [editor] = await renderFields();
    await act(async () => {
      editor.commands.focus("end");
      editor.commands.splitBlock();
      editor.commands.insertContent("二段落目");
    });

    await act(async () => {
      store().updateBeat(SCENE, "u1", {
        content: [{ type: "text", text: "Grid の文" }],
      });
    });

    expect(editor.getText()).toBe("Grid の文\n\n二段落目");
  });

  it("同じ場面の欄が 2 枚ある時、片方で打った後にもう片方で打っても両方の文が残る", async () => {
    const [left, right] = await renderFields(2);

    await type(left, "と左");
    await type(right, "と右");

    expect(storedText()).toBe("古い文と左と右");
    expect(left.getText()).toBe("古い文と左と右");
  });

  it("相手の欄で打った @ の候補は、追いついた側の欄には開かない", async () => {
    const left = vi.fn();
    const right = vi.fn();
    const [editor] = await renderFields(2, [left, right]);

    await type(editor, " @");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(left).toHaveBeenCalledWith(
      expect.objectContaining({ items: expect.any(Array) }),
    );
    expect(right.mock.calls.filter(([popup]) => popup !== null)).toEqual([]);
  });

  it("AI の差分で欄が止まっている間の読み直しにも追いつく", async () => {
    const [editor] = await renderFields();
    vi.mocked(blockUnplacedBeatEditing).mockReturnValue(true);

    await act(async () => {
      store().setBeats(SCENE, [beat("止まっている間の文")], "load");
    });

    expect(editor.getText()).toBe("止まっている間の文");
  });

  it("残る制限：変換中に打つと、変換中に来た欄の外の変更は欄の文で上書きされる", async () => {
    const [editor] = await renderFields();
    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionstart"));
      store().setBeats(SCENE, [beat("変換中に来た文")], "load");
    });

    await type(editor, "と変換");

    expect(storedText()).toBe("古い文と変換");
  });

  it("日本語の変換中は欄を差し替えず、変換が終わってから比べ直す", async () => {
    const [editor] = await renderFields();
    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionstart"));
    });
    expect(editor.view.composing).toBe(true);

    await act(async () => {
      store().setBeats(SCENE, [beat("変換中に来た文")], "load");
    });
    expect(editor.getText()).toBe("古い文");

    await act(async () => {
      editor.view.dom.dispatchEvent(new Event("compositionend"));
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(editor.getText()).toBe("変換中に来た文");
  });
});
