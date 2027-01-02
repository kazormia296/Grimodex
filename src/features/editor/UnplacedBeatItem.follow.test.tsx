// @vitest-environment happy-dom
/**
 * 未配置ビートの欄は、欄の外の編集（Grid、分割表示の相手の欄）に追いつく。追いつかないと、
 * 欄は古い文のままになり、次の打鍵が古い文で置き場を上書きして、その編集が通知なく消える。
 * 巻き戻しで置き場が古い内容に戻った時と、未保存の編集がある時の読込みには追いつかない。追いつくと
 * 欄に打った文が消える。
 * 欄は本物の TipTap を使う。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, act } from "@testing-library/react";
import { DndContext } from "@dnd-kit/core";
import type { Editor } from "@tiptap/core";
import { loadUnplacedBeatDoc } from "@/features/editor/beat/unplacedBeatLoad";
import {
  allowBeatDiscard,
  useUnplacedBeatsStore,
} from "@/features/editor/beat/unplacedBeatsStore";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { blockUnplacedBeatEditing } from "./inlineAi/inlineAiPeerGuard";
import { UnplacedBeatItem } from "./UnplacedBeatItem";

vi.mock("./inlineAi/inlineAiPeerGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inlineAi/inlineAiPeerGuard")>()),
  blockUnplacedBeatEditing: vi.fn(() => false),
}));

const SCENE = "s1";
const EMPTY: UnplacedBeat[] = [];

const text = (value: string) => [{ type: "text", text: value }];
const beat = (value: string): UnplacedBeat => ({
  id: "u1",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: text(value),
});

const store = () => useUnplacedBeatsStore.getState();
const storedText = () =>
  store()
    .getBeats(SCENE)[0]
    ?.content.map((node) => node.text)
    .join("");

/** 欄の外の編集（Grid の保存、分割表示の相手の欄の打鍵と同じ経路）。 */
const editOutside = (content: UnplacedBeat["content"] | string) =>
  act(async () => {
    store().updateBeat(SCENE, "u1", {
      content: typeof content === "string" ? text(content) : content,
    });
  });
/** 読込み（DB の列が置き場に入る）。 */
const reload = (value: string) =>
  act(async () => {
    store().setBeats(SCENE, [beat(value)], "load");
  });
/** DB の列を読み、この窓の基点も進める（画面の読込みと同じ経路）。 */
const read = (value: string, version: number) =>
  act(async () => {
    loadUnplacedBeatDoc(SCENE, version, JSON.stringify([beat(value)]));
  });
const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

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

async function type(editor: Editor, value: string) {
  await act(async () => {
    editor.commands.focus("end");
    editor.commands.insertContent(value);
  });
}

const run = (editor: Editor, command: (editor: Editor) => void) =>
  act(async () => command(editor));
const compose = (editor: Editor, event: "start" | "end") =>
  act(async () => {
    editor.view.dom.dispatchEvent(new Event(`composition${event}`));
  });

beforeEach(() => {
  vi.mocked(blockUnplacedBeatEditing).mockReset();
  vi.mocked(blockUnplacedBeatEditing).mockReturnValue(false);
  store().resetForProject();
  store().setBeats(SCENE, [beat("古い文")], "load");
});

describe("UnplacedBeatItem — 欄の外の編集に追いつく", () => {
  it("追いついた後の打鍵は、新しい文の続きになる", async () => {
    const [editor] = await renderFields();

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("Grid の文");
    await type(editor, "続き");
    expect(storedText()).toBe("Grid の文続き");
  });

  it("追いつく時に置き場へ書き戻さない（保存を予約しない）", async () => {
    const [editor] = await renderFields();
    const saves = vi.fn();
    store().subscribe(SCENE, saves);

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("Grid の文");
    expect(saves).toHaveBeenCalledTimes(1);
  });

  it("打っていない欄は、読込みの後の編集に追いつく", async () => {
    const [editor] = await renderFields();
    await reload("読み直した文");

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("Grid の文");
  });

  it("追いついた後の undo で、前の文は戻らない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await editOutside("Grid の文");

    await run(editor, (e) => e.commands.undo());

    expect(editor.getText()).toBe("Grid の文");
    expect(storedText()).toBe("Grid の文");
  });

  it("文字を消した後に追いついた欄の undo で、消した文字が新しい文に混ざらない", async () => {
    const [editor] = await renderFields();
    await run(editor, (e) => {
      e.commands.focus("end");
      const end = e.state.selection.from;
      e.commands.deleteRange({ from: end - 1, to: end });
    });
    await editOutside("Grid の文");

    await run(editor, (e) => e.commands.undo());

    expect(editor.getText()).toBe("Grid の文");
    expect(storedText()).toBe("Grid の文");
  });

  it("省いた属性があるだけの同じ中身では欄を差し替えない", async () => {
    const mention = { type: "mention", attrs: { id: "e1", label: "名前" } };
    const content = [mention, { type: "text", text: "の話" }];
    store().setBeats(SCENE, [{ ...beat(""), content }], "load");
    const [editor] = await renderFields();
    await run(editor, (e) => e.commands.setTextSelection(3));

    await editOutside(structuredClone(content));

    expect(editor.state.selection.from).toBe(3);
  });

  it("欄が止まる前に書かれた編集には、止まった後でも追いつく", async () => {
    const [editor] = await renderFields();
    vi.mocked(blockUnplacedBeatEditing)
      .mockReturnValue(true)
      .mockReturnValueOnce(false);

    await editOutside("止まる前の編集");

    expect(editor.getText()).toBe("止まる前の編集");
  });

  it("打っている欄で @ の候補が開いたまま追いついたら、候補は閉じる", async () => {
    const popup = vi.fn();
    const [editor] = await renderFields(1, [popup]);
    await type(editor, " @");
    await wait(20);
    expect(popup).toHaveBeenLastCalledWith(
      expect.objectContaining({ items: expect.any(Array) }),
    );

    await editOutside("Grid の文");
    await wait(20);

    expect(popup).toHaveBeenLastCalledWith(null);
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
    await wait(20);

    expect(left).toHaveBeenCalledWith(
      expect.objectContaining({ items: expect.any(Array) }),
    );
    expect(right.mock.calls.filter(([popup]) => popup !== null)).toEqual([]);
  });
});

describe("UnplacedBeatItem — 読み直した列に追いつく", () => {
  beforeEach(() => read("古い文", 1));

  it("未保存の編集が無い欄は追いつき、打つと読み直した文の続きになる", async () => {
    const [editor] = await renderFields();

    await read("外で書き換えた文", 2);

    expect(editor.getText()).toBe("外で書き換えた文");
    await type(editor, "と打鍵");
    expect(storedText()).toBe("外で書き換えた文と打鍵");
  });

  it("追いついた後の undo で、読み直す前の文は戻らない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await read("古い文と打鍵", 2);
    await read("外で書き換えた文", 3);

    await run(editor, (e) => e.commands.undo());

    expect(editor.getText()).toBe("外で書き換えた文");
    expect(storedText()).toBe("外で書き換えた文");
  });

  it("未保存の編集がある欄は追いつかない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");

    await read("外で書き換えた文", 2);

    expect(editor.getText()).toBe("古い文と打鍵");
  });

  it.each([
    ["そのまま", "", "外で書き換えた文"],
    ["また打った", "続き", "古い文と打鍵続き"],
  ])(
    "再読み込みを選んだ後に%s欄は、選んだ時の文だけを置き換える",
    async (_, later, expected) => {
      const [editor] = await renderFields();
      await type(editor, "と打鍵");
      allowBeatDiscard(SCENE);
      if (later) await type(editor, later);

      await read("外で書き換えた文", 2);

      expect(editor.getText()).toBe(expected);
    },
  );

  it("再読み込みを選んだ効き目は、次の読込みの 1 回だけ", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    allowBeatDiscard(SCENE);
    await read("外で書き換えた文", 2);
    await type(editor, "と打鍵");

    await read("もう一度の文", 3);

    expect(editor.getText()).toBe("外で書き換えた文と打鍵");
  });

  it.each([
    ["前に足された", "前の古い文", 3, 5],
    ["後ろに足された", "古い文の後", 2, 2],
    ["前が削られた", "い文", 3, 2],
    ["居る所が変わった", "古新しい文", 3, 5],
    ["全部変わった", "別", 2, 2],
  ])("居る欄の caret を保つ：%s", async (_, next, caret, expected) => {
    const [editor] = await renderFields();
    await run(editor, (e) => e.commands.focus(caret));

    await read(next, 2);

    expect(editor.getText()).toBe(next);
    expect(editor.state.selection.head).toBe(expected);
    expect(editor.state.selection.empty).toBe(true);
  });

  it("変換中は差し替えず、打たずに終わったら追いつく", async () => {
    const [editor] = await renderFields();
    await compose(editor, "start");
    await read("外で書き換えた文", 2);
    expect(editor.getText()).toBe("古い文");

    await compose(editor, "end");
    await wait(50);

    expect(editor.getText()).toBe("外で書き換えた文");
  });
});

describe("UnplacedBeatItem — 読込みと巻き戻しには追いつかない", () => {
  it("打った欄は、読込みが置き場を古い内容に戻しても打った文を失わない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");

    await reload("古い文");

    expect(editor.getText()).toBe("古い文と打鍵");
    await type(editor, "続き");
    expect(storedText()).toBe("古い文と打鍵続き");
  });

  it("分割で保存前に相手の面が読み込んでも、相手の欄で打つと両方の文が残る", async () => {
    const [left, right] = await renderFields(2);
    await type(left, "と左");

    await reload("古い文");
    await type(right, "と右");

    expect(storedText()).toBe("古い文と左と右");
    expect(left.getText()).toBe("古い文と左と右");
  });

  it("打った文が読込みで置き場から消えた欄は、後の編集にも追いつかず文を残す", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await reload("古い文");

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("古い文と打鍵");
  });

  it("文を残した欄も、打って置き場に戻した後の編集には追いつく", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await reload("古い文");
    await type(editor, "続き");

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("Grid の文");
  });

  it("打った後の保存の失敗の巻き戻しでは、欄の文は残る", async () => {
    const [editor] = await renderFields();
    const previous = store().getBeats(SCENE);
    await type(editor, "と打鍵");

    await act(async () => store().setBeats(SCENE, previous));

    expect(editor.getText()).toBe("古い文と打鍵");
  });

  it("基点が無い場面の読込みには追いつかない", async () => {
    const [editor] = await renderFields();

    await reload("外で書き換えた文");

    expect(editor.getText()).toBe("古い文");
    await type(editor, "と打鍵");
    expect(storedText()).toBe("古い文と打鍵");
  });

  it("残る制限：編集の保存が失敗して巻き戻っても、欄には失敗した編集が残る", async () => {
    const [editor] = await renderFields();
    const previous = store().getBeats(SCENE);
    await editOutside("保存できない編集");

    await act(async () => store().setBeats(SCENE, previous));

    expect(editor.getText()).toBe("保存できない編集");
    expect(storedText()).toBe("古い文");
  });
});

describe("UnplacedBeatItem — 欄の状態と置き場の変化の組", () => {
  it("追いついた編集の保存が失敗して巻き戻っても、次の編集には追いつく", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    const previous = store().getBeats(SCENE);
    await editOutside("保存できない編集");
    await act(async () => store().setBeats(SCENE, previous));

    await editOutside("次の編集");

    expect(editor.getText()).toBe("次の編集");
  });

  it.each([
    ["！！", "古い文！"],
    ["ああ", "古い文あ"],
  ])(
    "残した欄は、同じ字が続く所を消す編集にも追いつかない（%s → %s）",
    async (typed, external) => {
      const [editor] = await renderFields();
      await type(editor, typed);
      await reload("古い文");

      await editOutside(external);

      expect(editor.getText()).toBe(`古い文${typed}`);
    },
  );

  it("打った文を含んで追いついた欄は、その後の読込みと消す編集で打った文を失わない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await editOutside("古い文と打鍵と相手");
    await reload("古い文");

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("古い文と打鍵と相手");
  });

  it("差し替えられない編集の後も、打った文を読込みと消す編集で失わない", async () => {
    const [editor] = await renderFields();
    await type(editor, "と打鍵");
    await editOutside([
      { type: "listItem", content: [{ type: "paragraph" }] },
    ] as UnplacedBeat["content"]);
    await reload("古い文");

    await editOutside("Grid の文");

    expect(editor.getText()).toBe("古い文と打鍵");
  });

  const states: Record<string, (editor: Editor) => Promise<unknown>> = {
    打っていない: async () => {},
    打って置き場と同じ: (editor) => type(editor, "と打鍵"),
    打った文が置き場に無い: async (editor) => {
      await type(editor, "と打鍵");
      await reload("古い文");
    },
    追いついた後は打っていない: async (editor) => {
      await type(editor, "と打鍵");
      await editOutside("Grid の文");
    },
  };
  const changes: Record<
    string,
    (shown: string, initial: UnplacedBeat[]) => Promise<unknown>
  > = {
    欄の文に足した編集: (shown) => editOutside(`${shown}と相手`),
    別の文への編集: () => editOutside("別の文"),
    同じ中身の読込み: () =>
      act(async () => {
        const same = structuredClone(store().getBeats(SCENE));
        store().setBeats(SCENE, same, "load");
      }),
    違う中身の読込み: () => reload("読み直した文"),
    巻き戻し: (_shown, initial) =>
      act(async () => store().setBeats(SCENE, initial)),
  };
  const follows = (state: string, change: string) =>
    change.endsWith("編集") &&
    !(state === "打った文が置き場に無い" && change === "別の文への編集");
  const cases = Object.keys(states).flatMap((state) =>
    Object.keys(changes).map((change) => ({
      state,
      change,
      outcome: follows(state, change) ? "追いつく" : "欄はそのまま",
    })),
  );

  it.each(cases)(
    "$state × $change → $outcome",
    async ({ state, change, outcome }) => {
      const initial = store().getBeats(SCENE);
      const [editor] = await renderFields();
      await states[state](editor);
      const shown = () => editor.state.doc.firstChild?.textContent ?? "";
      const before = shown();

      await changes[change](before, initial);

      expect(shown()).toBe(outcome === "追いつく" ? storedText() : before);
      expect(() => editor.state.doc.check()).not.toThrow();
    },
  );
});

describe("UnplacedBeatItem — 日本語の変換中", () => {
  it("変換中は差し替えず、打たずに変換が終わったら追いつく", async () => {
    const [editor] = await renderFields();
    await compose(editor, "start");
    expect(editor.view.composing).toBe(true);

    await editOutside("変換中の編集");
    expect(editor.getText()).toBe("古い文");

    await compose(editor, "end");
    await wait(50);
    expect(editor.getText()).toBe("変換中の編集");
  });

  it("残る制限：変換中に打つと、変換中に来た欄の外の編集は欄の文で上書きされる", async () => {
    const [editor] = await renderFields();
    await compose(editor, "start");
    await editOutside("変換中の編集");

    await type(editor, "と変換");

    expect(storedText()).toBe("古い文と変換");
  });

  it("変換中に打った後で欄の外の編集が来て、そのまま確定しても、欄の文が残り置き場に戻る", async () => {
    const [editor] = await renderFields();
    await compose(editor, "start");
    await type(editor, "と変換");
    await editOutside("変換中の編集");

    await compose(editor, "end");
    await wait(50);

    expect(editor.getText()).toBe("古い文と変換");
    expect(storedText()).toBe("古い文と変換");
  });
});

describe("UnplacedBeatItem — 本文から戻した中身（ルビと印）", () => {
  const ai = {
    type: "authorship",
    attrs: { source: "ai", model: "provider/model", manualOverride: false },
  };
  const body: UnplacedBeat["content"] = [
    { type: "text", text: "前の文" },
    { type: "ruby", attrs: { base: "漢字", annotation: "かんじ" } },
    { type: "text", text: "AI の文", marks: [ai] },
  ];
  const stored = () => store().getBeats(SCENE)[0]!.content!;
  const marked = (value: string) =>
    stored()
      .filter((node) =>
        (node.marks as { type: string }[] | undefined)?.some(
          (mark) => mark.type === "authorship",
        ),
      )
      .map((node) => node.text)
      .join("")
      .includes(value);

  it("欄に中身が出て、打ってもルビと印が残り、打った文は AI の印を持たない", async () => {
    store().setBeats(SCENE, [{ ...beat(""), content: body }], "load");
    const [editor] = await renderFields();
    expect(editor.getText()).toContain("前の文");
    expect(editor.view.dom.querySelector("rt")?.textContent).toBe("かんじ");

    await type(editor, "打鍵");

    expect(stored().map((node) => node.type)).toContain("ruby");
    expect(
      stored()
        .map((node) => node.text ?? "")
        .join(""),
    ).toContain("打鍵");
    expect(marked("AI の文")).toBe(true);
    expect(marked("打鍵")).toBe(false);
  });

  it.each([
    ["末尾", "end"],
    ["中", 3],
  ] as const)(
    "AI の文の%sで改行して打った文は AI の印を持たない",
    async (_where, position) => {
      store().setBeats(
        SCENE,
        [
          {
            ...beat(""),
            content: [{ type: "text", text: "AI の文", marks: [ai] }],
          },
        ],
        "load",
      );
      const [editor] = await renderFields();

      await act(async () => {
        editor.commands.focus(position);
        editor.commands.setHardBreak();
        editor.commands.insertContent("打鍵");
      });

      expect(marked("打鍵")).toBe(false);
      expect(marked("AI")).toBe(true);
    },
  );

  it("欄の外の編集に追いつく時は、当てた中身の印を外さない", async () => {
    // 欄の全体が AI の文の時の差し替えは、AI の範囲の中への打ち直しに見える。
    store().setBeats(
      SCENE,
      [
        {
          ...beat(""),
          content: [{ type: "text", text: "AI の文", marks: [ai] }],
        },
      ],
      "load",
    );
    const [editor] = await renderFields();

    await editOutside([{ type: "text", text: "直した AI の文", marks: [ai] }]);
    await type(editor, "打鍵");

    expect(marked("直した AI の文")).toBe(true);
    expect(marked("打鍵")).toBe(false);
  });
});
