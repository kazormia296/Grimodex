// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { getEditorExtensions } from "@/features/editor/extensions";
import { createAiEditedPlugin } from "@/features/attribution/AiEditedPlugin";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { convertBeatToText, moveBeatToPosition } from "../beat/beatOperations";
import { buildCodexCompletionIndex } from "../codexCompletion/codexCompletionIndex";
import {
  codexCompletionKey,
  createCodexCompletionPlugin,
} from "../codexCompletion/CodexCompletionPlugin";
import { resolveParagraphAtPos } from "../reorder/paragraphFlat";
import { buildParagraphReorderTransaction } from "../reorder/reorderTransaction";
import * as flatten from "../codexDocFlatten";
import { swapBlockAt } from "../ParagraphMoveExtension";
import { removeRubyAt, rubyTargetAt } from "../rubyRange";
import { autoRubyKey, createAutoRubyPlugin } from "./AutoRubyPlugin";
import type { AutoRubyEntry } from "./autoRubyMatch";

const entry = (
  id: string,
  name: string,
  reading: string | null,
  aliases: [string, string?][] = [],
): AutoRubyEntry => ({
  id,
  name,
  type: "character",
  aliases: JSON.stringify(aliases.map(([alias]) => alias)),
  excludedAliases: null,
  readings: JSON.stringify(
    Object.fromEntries(
      [[name, reading] as const, ...aliases]
        .filter(([, r]) => r)
        .map(([surface, r]) => [surface, [r]]),
    ),
  ),
});

const MIO = entry("k", "霧島澪", "きりしまみお", [
  ["霧島", "きりしま"],
  ["澪", "みお"],
]);
const SHRINE = entry("j", "霧島神宮", "きりしまじんぐう");
const AKIRA = entry("a", "明", "あきら");
const AI = { type: "authorship", attrs: { source: "ai", model: "m1" } };

describe("自動ルビ", () => {
  let editor: Editor;
  let entries: AutoRubyEntry[];
  let composing: boolean;
  const onAsk = vi.fn();
  const asked = new Set<string>();

  const start = (content: object | string = "<p></p>") => {
    editor?.destroy();
    editor = new Editor({
      extensions: getEditorExtensions({ setMentionPopup: vi.fn() }),
      content,
    });
    editor.registerPlugin(createAiEditedPlugin());
    editor.registerPlugin(
      createAutoRubyPlugin({
        getEntries: () => entries,
        isComposing: () => composing,
        shouldAsk: (id, surface) => !asked.has(`${id}${surface}`),
        onAsk: (ask) => {
          asked.add(`${ask.entryId}${ask.surface}`);
          onAsk(ask);
        },
      }),
    );
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  };
  /** 1 回の確定（または打鍵）。静まるのを待つ。 */
  const type = (text: string) => {
    editor.view.dispatch(editor.state.tr.insertText(text));
    vi.advanceTimersByTime(100);
  };
  const inputRule = (text: string) => {
    const { view } = editor;
    const { from, to } = view.state.selection;
    expect(
      view.someProp("handleTextInput", (handle) =>
        handle(view, from, to, text, () => view.state.tr.insertText(text)),
      ),
    ).toBe(true);
  };
  const commit = (text: string) => {
    const { view } = editor;
    view.dom.dispatchEvent(new Event("compositionstart"));
    view.dispatch(view.state.tr.insertText(text).setMeta("composition", 1));
    view.dom.dispatchEvent(new Event("compositionend"));
    vi.advanceTimersByTime(10);
  };
  const show = () => {
    const blocks: string[] = [];
    editor.state.doc.forEach((block) => {
      let out = "";
      block.descendants((node) => {
        if (node.type.name === "ruby") {
          out += `[${node.attrs.base}|${node.attrs.annotation}]`;
        } else if (node.isText) out += node.text;
      });
      blocks.push(out);
    });
    return blocks.join("/");
  };

  beforeEach(() => {
    vi.useFakeTimers();
    entries = [MIO, SHRINE, AKIRA];
    composing = false;
    asked.clear();
    onAsk.mockClear();
    start();
  });
  afterEach(() => {
    editor.destroy();
    vi.useRealTimers();
  });

  it("次の字を打った時に、場面で最初の名前にだけ付ける", () => {
    type("霧島");
    expect(show()).toBe("霧島");
    type("は笑った。");
    expect(show()).toBe("[霧島|きりしま]は笑った。");
    type("霧島は帰った。");
    expect(show()).toBe("[霧島|きりしま]は笑った。霧島は帰った。");
  });

  it("自動で入った閉じ括弧を打って通過した時も、直前の名前に付ける", () => {
    inputRule("「");
    type("霧島");
    inputRule("」");
    vi.advanceTimersByTime(100);
    expect(show()).toBe("「[霧島|きりしま]」");
  });

  it("閉じ括弧までまとめて確定して重複を消した時も付ける", () => {
    inputRule("「");
    commit("霧島」");
    vi.advanceTimersByTime(300);
    expect(show()).toBe("「[霧島|きりしま]」");
  });

  it("開き括弧まで確定して対を補った時も付ける", () => {
    commit("霧島「");
    vi.advanceTimersByTime(300);
    expect(show()).toBe("[霧島|きりしま]「」");
  });

  it("末尾を一字消して打ち直すまで、残った字を覚えている", () => {
    type("霧島");
    editor.view.dispatch(editor.state.tr.delete(2, 3));
    expect(autoRubyKey.getState(editor.state)?.typed).toEqual({
      from: 1,
      to: 2,
    });
    type("島は");
    expect(show()).toBe("[霧島|きりしま]は");
  });

  it("確定直後に一字消しても、残った名前に静まってから付ける", () => {
    commit("霧島は。");
    editor.view.dispatch(editor.state.tr.delete(4, 5));
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島は");
    vi.advanceTimersByTime(200);
    expect(show()).toBe("[霧島|きりしま]は");
  });

  it("Tab で確定した Codex の補完にも次の字で付ける", () => {
    const index = buildCodexCompletionIndex([
      { id: "k", name: "霧島", type: "character" },
    ]);
    const plugin = createCodexCompletionPlugin(() => index);
    editor.registerPlugin(plugin);
    editor.view.dispatch(
      editor.state.tr.setMeta(codexCompletionKey, { type: "focus" }),
    );
    type("霧");
    const tab = new KeyboardEvent("keydown", { key: "Tab" });
    expect(plugin.props.handleKeyDown?.call(plugin, editor.view, tab)).toBe(
      true,
    );
    expect(show()).toBe("霧島");
    type("は");
    expect(show()).toBe("[霧島|きりしま]は");
  });

  it("Shift+Enter の改行の直前にも付ける", () => {
    type("霧島");
    expect(editor.commands.setHardBreak()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]");
    expect(editor.state.doc.firstChild?.lastChild?.type.name).toBe("hardBreak");
  });

  it("引用符の入力変換でも待っていた名前に付ける", () => {
    const { cache } = useSettingsStore.getState();
    useSettingsStore.setState({
      cache: { ...cache, "editor.smartQuotes": "true" },
    });
    try {
      type("霧島");
      inputRule('"');
      vi.advanceTimersByTime(100);
      expect(show()).toBe("[霧島|きりしま]“");
    } finally {
      useSettingsStore.setState({ cache });
    }
  });

  it("青空記法の変換より前の名前も残し、指定の読みを保つ", () => {
    editor.view.dispatch(editor.state.tr.insertText("霧島は｜月《つき"));
    inputRule("》");
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]は[月|つき]");
  });

  it("名前の末尾から一字を選んで打ち直せる", () => {
    type("霧島");
    editor.commands.setTextSelection({ from: 3, to: 2 });
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島");
    type("山");
    expect(show()).toBe("霧山");
  });

  it("段落を移しても、外したルビを付け直さない", () => {
    start("<p>朝。</p><p></p>");
    type("霧島は");
    expect(
      removeRubyAt(editor.view, rubyTargetAt(editor.state.doc, 5, [])!),
    ).toBe(true);
    expect(swapBlockAt(editor.view, 1, -1)).toBe(true);
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島は/朝。");
  });

  it("変換の確定で読みの範囲を置き換えた時は付ける", () => {
    start("<p>きりしま</p>");
    editor.view.dispatch(
      editor.state.tr.insertText("霧島は", 1, 5).setMeta("composition", 1),
    );
    vi.advanceTimersByTime(300);
    expect(show()).toBe("[霧島|きりしま]は");
  });

  it("段落を移しても待っていた名前だけが移動先に残る", () => {
    start("<p>明は</p><p></p>");
    type("霧島");
    editor.commands.moveLineUp();
    type("は");
    expect(show()).toBe("[霧島|きりしま]は/明は");
  });

  it("並べ替えでは打った部分だけを移動先に写す", () => {
    start("<p>明は</p>");
    type("霧島");
    const result = buildParagraphReorderTransaction(
      editor.state,
      resolveParagraphAtPos(editor.state, 0)!,
      [
        { from: 0, to: 2, surface: "明は" },
        { from: 2, to: 4, surface: "霧島" },
      ],
      [1, 0],
    );
    editor.view.dispatch(result!.tr);
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]明は");
  });

  it("一括置換の挿入は対象にせず、置換されなかった名前だけに付ける", () => {
    editor.view.dispatch(editor.state.tr.insertText("霧島は榛名は澪は"));
    editor.commands.setFindQuery("榛名");
    editor.commands.replaceAll("明");
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]は明は[澪|みお]は");
  });

  it("Lint の修正で待っていた文字がすべて置き換わったら範囲を捨てる", () => {
    type("霧島");
    editor.view.dispatch(
      editor.state.tr.insertText("明は", 1, 3).setMeta("lintFix", true),
    );
    expect(autoRubyKey.getState(editor.state)?.typed).toBeNull();
    vi.advanceTimersByTime(100);
    expect(show()).toBe("明は");
  });

  it.each([
    ["別の段落", 5, "[霧島|きりしま]は/明は/"],
    ["ビート内", 3, "/明は[霧島|きりしま]は/"],
  ] as const)(
    "ビートの移動と文字化をまたいで%sで打った所だけを追う",
    (_, pos, expected) => {
      start({
        type: "doc",
        content: [
          {
            type: "sceneBeat",
            attrs: { id: "b" },
            content: [{ type: "text", text: "明は" }],
          },
          { type: "paragraph" },
        ],
      });
      editor.commands.setTextSelection(pos);
      editor.view.dispatch(editor.state.tr.insertText("霧島は"));
      expect(
        moveBeatToPosition(editor, "b", editor.state.doc.content.size),
      ).toBe(true);
      expect(convertBeatToText(editor, "b")).toBe(true);
      vi.advanceTimersByTime(100);
      expect(show()).toBe(expected);
    },
  );

  it("ビートを段落に変えても付けない", () => {
    start({
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          attrs: { id: "b" },
          content: [{ type: "text", text: "霧島は" }],
        },
      ],
    });
    expect(convertBeatToText(editor, "b")).toBe(true);
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島は/");
  });

  it("一括置換した名前には付けない", () => {
    start("<p>榛名は榛名を</p>");
    editor.commands.setFindQuery("榛名");
    editor.commands.replaceAll("霧島");
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島は霧島を");
  });

  it("別名ごとに初出を数える", () => {
    type("霧島澪は笑った。");
    type("澪は帰った。");
    expect(show()).toBe("[霧島澪|きりしまみお]は笑った。[澪|みお]は帰った。");
  });

  it("もっと長い登録名に育つ間は待ち、長い方に付ける", () => {
    type("霧島");
    type("神");
    expect(show()).toBe("霧島神");
    type("宮");
    type("へ");
    expect(show()).toBe("[霧島神宮|きりしまじんぐう]へ");
  });

  it("改行と、キャレットが離れた時は、次の字を待たない", () => {
    type("霧島");
    editor.commands.splitBlock();
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]/");
    type("澪");
    editor.commands.setTextSelection(1);
    vi.advanceTimersByTime(100);
    expect(show()).toBe("[霧島|きりしま]/[澪|みお]");
  });

  it("1 字の名前は助詞・約物の前だけ。普通の語は初出にも数えない", () => {
    type("明るい朝、");
    expect(show()).toBe("明るい朝、");
    type("明は");
    expect(show()).toBe("明るい朝、[明|あきら]は");
  });

  it("まとめて確定した文の、複数の名前に付ける", () => {
    type("朝、霧島は澪を見た。");
    expect(show()).toBe("朝、[霧島|きりしま]は[澪|みお]を見た。");
  });

  it("複数の候補と既出の名前があっても、確定ごとに全文を一度だけ調べる", () => {
    start("<p>明は来た。</p><p></p>");
    const spy = vi.spyOn(flatten, "flattenDocForCodex");
    try {
      type("明は霧島と澪を見た。霧島は");
      expect(show()).toBe(
        "明は来た。/明は[霧島|きりしま]と[澪|みお]を見た。霧島は",
      );
      expect(
        spy.mock.calls.filter(([node]) => node.type.name === "doc"),
      ).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("長く打ち続けても、見直す範囲はキャレットの近くだけ", () => {
    type("朝が来て、昼になり、夜が更けていった。");
    const typed = autoRubyKey.getState(editor.state)?.typed;
    expect(typed!.to - typed!.from).toBe("霧島神宮".length);
    type("霧島は");
    expect(show()).toContain("[霧島|きりしま]は");
  });

  it("変換中は付けず、確定して静まってから付ける", () => {
    composing = true;
    editor.view.dom.dispatchEvent(new Event("compositionstart"));
    type("霧島は");
    expect(show()).toBe("霧島は");
    composing = false;
    editor.view.dom.dispatchEvent(new Event("compositionend"));
    vi.advanceTimersByTime(100);
    expect(show()).toBe("霧島は");
    vi.advanceTimersByTime(300);
    expect(show()).toBe("[霧島|きりしま]は");
  });

  it("1 回の取り消しでルビだけが外れ、打ち続けても付け直さない", () => {
    type("霧島は");
    type("笑った。");
    editor.commands.undo();
    editor.commands.undo();
    expect(show()).toBe("霧島は");
    type("笑った。");
    type("霧島は帰った。");
    expect(show()).toBe("霧島は笑った。霧島は帰った。");
  });

  it("手で外した後は、その場面で付け直さない", () => {
    type("霧島は");
    removeRubyAt(editor.view, rubyTargetAt(editor.state.doc, 1, [])!);
    vi.advanceTimersByTime(100);
    type("笑った。霧島は");
    expect(show()).toBe("霧島は笑った。霧島は");
  });

  it("前からある名前には付けず、初出に数える", () => {
    start("<p>霧島が来た。</p>");
    type("霧島は");
    expect(show()).toBe("霧島が来た。霧島は");
  });

  it("ルビのある所より前に打った名前は、新しい初出として付ける", () => {
    type("霧島は来た。");
    editor.commands.setTextSelection(1);
    type("霧島が、");
    expect(show()).toBe("[霧島|きりしま]が、[霧島|きりしま]は来た。");
  });

  it("AI の文の中に打った名前に付けても、AI の印は変わらない", () => {
    start({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "夜。", marks: [AI] }],
        },
      ],
    });
    type("霧島は");
    expect(show()).toBe("夜。[霧島|きりしま]は");
    const sources: unknown[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline) {
        sources.push(
          node.marks.find((m) => m.type.name === "authorship")?.attrs.source ??
            null,
        );
      }
    });
    expect(sources).toEqual(["ai", null, null]);
  });

  it("AI の字と打った字が混ざる名前、貼り付け、プログラムの挿入には付けない", () => {
    start({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "霧", marks: [AI] }],
        },
      ],
    });
    type("島");
    type("は");
    expect(show()).toBe("霧島は");

    for (const meta of ["paste", "programmaticInsert"]) {
      start();
      editor.view.dispatch(
        editor.state.tr.insertText("霧島は").setMeta(meta, true),
      );
      type("笑った。");
      expect(show()).toBe("霧島は笑った。");
    }
  });

  it("同じ読みでも、表記の一致する別名が一つでも hidden なら付けない", () => {
    entries = [
      entry("x", "霧島", "きりしま"),
      { ...MIO, contextMode: "hidden" },
    ];
    type("霧島は");
    expect(show()).toBe("霧島は");
  });

  it("hidden の長い名前まで待ち、その読みを聞かない", () => {
    entries = [
      MIO,
      {
        ...entry("j", "霧島神宮", null, [["じんぐう"]]),
        contextMode: "hidden",
      },
    ];
    type("霧島神");
    expect(show()).toBe("霧島神");
    type("宮へ");
    expect(show()).toBe("霧島神宮へ");
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("同じ表記で読みの違う項目があれば、付けも聞きもしない", () => {
    entries = [MIO, entry("x", "霧島", "むとう", [["むとう"]])];
    type("霧島は");
    expect(show()).toBe("霧島は");
    expect(onAsk).not.toHaveBeenCalled();
  });

  it("読みが無く、かなの別名があれば、場面で一度だけ聞く", () => {
    entries = [entry("y", "霧島", null, [["きりしま"], ["キリ"], ["島"]])];
    type("霧島は");
    type("笑った。霧島は");
    expect(show()).toBe("霧島は笑った。霧島は");
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onAsk).toHaveBeenCalledWith(
      expect.objectContaining({
        entryId: "y",
        surface: "霧島",
        aliases: ["きりしま", "キリ"],
      }),
    );
  });

  it("かなだけの名前には付けない", () => {
    entries = [entry("z", "ミオ", "みお"), entry("w", "さくら", "サクラ")];
    type("ミオはさくらを見た。");
    expect(show()).toBe("ミオはさくらを見た。");
  });
});
