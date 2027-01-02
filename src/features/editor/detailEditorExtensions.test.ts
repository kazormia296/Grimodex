// @vitest-environment happy-dom
/**
 * 詳細欄の schema が中央のエディタと一致することと、全記法の往復を固定する。
 * 一致しないと、中央の本文を詳細欄で開いて保存したときに記法が落ちる。
 */
import { afterEach, describe, expect, it } from "vitest";
import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import {
  NOTATION_DOC,
  PLAIN_BODIES,
  STRING_BODIES,
  UNREADABLE_DOC,
  centralSchema,
  expectedShape,
  lineShape,
  normalizeDoc,
  typeText,
} from "@/test-utils/detailNotationFixture";
import {
  DETAIL_REMOVED_EXTENSIONS,
  checkDetailDocument,
  getDetailEditorExtensions,
  readDetailContent,
} from "./detailEditorExtensions";

/** 中央の拡張のうち詳細欄にも載せるもの。中央に拡張を足したら、どちらかに分類する。 */
const DETAIL_KEPT_EXTENSIONS = [
  "starterKit",
  "codeBlock",
  "paragraph",
  "markdown",
  "typography",
  "typographySettings",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell",
  "verticalCaretNav",
  "authorship",
  "emphasisDots",
  "codexSemanticLink",
  "tcy",
  "ruby",
  "aozoraInputRules",
  "autoPairBrackets",
  "sceneBreak",
  "sceneBeat",
  "generatedProseBlock",
  "inlineAtomNavigation",
  "lintDisable",
  "lintDisableBlockAttrs",
  "comment",
  "foreshadowSetup",
  "foreshadowPayoff",
  "foreshadowPasteRule",
  "peAnnotation",
  "consumeUndoKeys",
  "mention",
];

/** EditorPane と同じ組み立て（mention の候補の popup つき）。 */
const centralExtensions = () =>
  getEditorExtensions({ scene: false, setMentionPopup: () => {} });

function schemaShape(schema: Schema) {
  const attrs = (spec: { attrs?: Record<string, { default?: unknown }> }) =>
    Object.entries(spec.attrs ?? {}).map(([name, attr]) => [
      name,
      "default" in attr ? attr.default : "required",
    ]);
  const rules = (spec: { parseDOM?: readonly unknown[] }) =>
    (spec.parseDOM ?? []).map((rule) => {
      const { tag, style } = rule as { tag?: string; style?: string };
      return tag ?? style;
    });
  return {
    nodes: Object.values(schema.nodes).map(({ name, spec }) => ({
      name,
      attrs: attrs(spec),
      parse: rules(spec),
      content: spec.content,
      group: spec.group,
      inline: spec.inline,
      atom: spec.atom,
      marks: spec.marks,
    })),
    marks: Object.values(schema.marks).map(({ name, spec }) => ({
      name,
      attrs: attrs(spec),
      parse: rules(spec),
      excludes: spec.excludes,
      inclusive: spec.inclusive,
    })),
  };
}

const detailEditor = (content: string | object) =>
  new Editor({ extensions: getDetailEditorExtensions(), content });

describe("詳細欄の schema", () => {
  it("中央と node／mark の名前の順序、属性の名前と既定値が一致する", () => {
    expect(schemaShape(getSchema(getDetailEditorExtensions()))).toEqual(
      schemaShape(getSchema(centralExtensions())),
    );
  });

  it("中央の拡張はすべて「詳細欄で残す／除く」に分類されている", () => {
    const central = centralExtensions().map((extension) => extension.name);
    const classified = [
      ...DETAIL_KEPT_EXTENSIONS,
      ...DETAIL_REMOVED_EXTENSIONS,
    ];

    expect(central.filter((name) => !classified.includes(name))).toEqual([]);
    expect(classified.filter((name) => !central.includes(name))).toEqual([]);
    expect(
      getDetailEditorExtensions().map((extension) => extension.name),
    ).toEqual(central.filter((name) => DETAIL_KEPT_EXTENSIONS.includes(name)));
  });

  it("打鍵の自動変換（Typography と約物の補完）は詳細欄にも残す", () => {
    const detail = getDetailEditorExtensions().map(
      (extension) => extension.name,
    );
    for (const name of [
      "typography",
      "typographySettings",
      "autoPairBrackets",
    ]) {
      expect(DETAIL_REMOVED_EXTENSIONS.has(name)).toBe(false);
      expect(DETAIL_KEPT_EXTENSIONS).toContain(name);
      expect(detail).toContain(name);
    }
  });

  it("リンクは詳細欄だけクリックで開き、rel は中央と同じ", () => {
    const linkOptions = (extensions: ReturnType<typeof centralExtensions>) => {
      const editor = new Editor({ extensions });
      const options = editor.extensionManager.extensions.find(
        (extension) => extension.name === "link",
      )!.options as { openOnClick: boolean; HTMLAttributes: object };
      editor.destroy();
      return options;
    };
    const central = linkOptions(centralExtensions());
    const detail = linkOptions(getDetailEditorExtensions());

    expect(central.openOnClick).toBe(false);
    expect(detail.openOnClick).toBe(true);
    expect(detail.HTMLAttributes).toEqual(central.HTMLAttributes);
  });

  it("除くのは schema を持たない振る舞いだけ", () => {
    for (const extension of centralExtensions()) {
      if (DETAIL_REMOVED_EXTENSIONS.has(extension.name)) {
        expect([extension.name, extension.type]).toEqual([
          extension.name,
          "extension",
        ]);
      }
    }
  });

  it("配列は 1 度だけ作る", () => {
    expect(getDetailEditorExtensions()).toBe(getDetailEditorExtensions());
  });

  it("同じ配列の editor を並べても、本文の読み書きは混ざらない", () => {
    const first = detailEditor("**一つ目**");
    const second = detailEditor(NOTATION_DOC);
    first.commands.setContent("<p>差し替え</p>", { emitUpdate: false });

    expect(first.getText()).toBe("差し替え");
    expect(second.getJSON()).toEqual(normalizeDoc(NOTATION_DOC));
    second.destroy();
    first.commands.insertContent("追");
    expect(first.getText()).toContain("追");
    first.destroy();
  });

  it("ビートは NodeView を外した素の表示で、mention は候補を持たない", () => {
    const editor = detailEditor(NOTATION_DOC);
    const beat = editor.view.dom.querySelector('[data-type="scene-beat"]')!;

    expect(beat.textContent).toBe("ビートの指示");
    expect(beat.querySelector("button")).toBeNull();
    expect(Object.keys(editor.extensionManager.nodeViews)).not.toContain(
      "sceneBeat",
    );
    expect(
      editor.state.plugins.some((plugin) =>
        (plugin as unknown as { key: string }).key.startsWith("suggestion"),
      ),
    ).toBe(false);
    editor.destroy();
  });
});

/** 詳細欄の部品と同じく、読み方を通してから editor に渡す。 */
function openRaw(raw: string): Editor {
  const read = readDetailContent(raw);
  if (!read.readable) throw new Error("読めない本文");
  return detailEditor(read.content);
}

describe("打鍵（中央と同じ結果）", () => {
  const originalCache = useSettingsStore.getState().cache;
  const setSettings = (values: Record<string, string>) =>
    useSettingsStore.setState((s) => ({ cache: { ...s.cache, ...values } }));
  /** 設定の既定（約物の補完だけ ON。smartQuotes／smartDashes は OFF）。 */
  const defaultSettings = () =>
    setSettings({
      "editor.autoPairBrackets": "true",
      "editor.smartQuotes": "false",
      "editor.smartDashes": "false",
    });
  const pressBackspace = (editor: Editor) => {
    const view = editor.view;
    const event = new KeyboardEvent("keydown", { key: "Backspace" });
    return view.someProp("handleKeyDown", (f) => f(view, event)) === true;
  };
  const typed = (
    extensions: ReturnType<typeof centralExtensions>,
    input: string,
  ) => {
    const editor = new Editor({ extensions, content: "" });
    typeText(editor, input);
    const html = editor.getHTML();
    editor.destroy();
    return html;
  };

  afterEach(() => {
    useSettingsStore.setState({ cache: originalCache });
  });

  const INPUTS = [
    "...",
    "--",
    "->",
    "<-",
    "(c)",
    "(r)",
    "(tm)",
    "(sm)",
    "1/2 ",
    "1/4 ",
    "3/4 ",
    "!=",
    "+/-",
    "<<",
    ">>",
    "2x3",
    "2*3",
    "^2",
    "^3",
    "「",
    "（",
    "【",
    "『",
    "「」",
    "《",
    "［",
    '"a"',
    "'a'",
    "**a**",
    "# ",
    "$100",
  ];

  it.each([
    ["既定の設定", {}],
    [
      "全設定 ON",
      {
        "editor.autoPairBrackets": "true",
        "editor.smartQuotes": "true",
        "editor.smartDashes": "true",
      },
    ],
    [
      "約物の補完 OFF",
      {
        "editor.autoPairBrackets": "false",
        "editor.smartQuotes": "false",
        "editor.smartDashes": "false",
      },
    ],
  ])("%s: 同じ文字を打つと、詳細欄は中央と同じ本文になる", (_name, values) => {
    defaultSettings();
    setSettings(values);

    for (const input of INPUTS) {
      expect([input, typed(getDetailEditorExtensions(), input)]).toEqual([
        input,
        typed(centralExtensions(), input),
      ]);
    }
  });

  it("常時 ON の Typography の規則（上流の 17 種）が詳細欄で効く", () => {
    defaultSettings();
    const detail = (input: string) => typed(getDetailEditorExtensions(), input);

    expect(detail("...")).toBe("<p>…</p>");
    expect(detail("->")).toBe("<p>→</p>");
    expect(detail("<-")).toBe("<p>←</p>");
    expect(detail("(c)")).toBe("<p>©</p>");
    expect(detail("(tm)")).toBe("<p>™</p>");
    expect(detail("(sm)")).toBe("<p>℠</p>");
    expect(detail("(r)")).toBe("<p>®</p>");
    expect(detail("1/2 ")).toBe("<p>½ </p>");
    expect(detail("1/4 ")).toBe("<p>¼ </p>");
    expect(detail("3/4 ")).toBe("<p>¾ </p>");
    expect(detail("+/-")).toBe("<p>±</p>");
    expect(detail("!=")).toBe("<p>≠</p>");
    expect(detail("<<")).toBe("<p>«</p>");
    expect(detail(">>")).toBe("<p>»</p>");
    expect(detail("2x3")).toBe("<p>2×3</p>");
    expect(detail("2*3")).toBe("<p>2×3</p>");
    expect(detail("^2")).toBe("<p>²</p>");
    expect(detail("^3")).toBe("<p>³</p>");
  });

  it("smartQuotes／smartDashes は既定 OFF で変わらず、設定で ON にすると変わる", () => {
    defaultSettings();
    const detail = (input: string) => typed(getDetailEditorExtensions(), input);

    expect(detail('"a"')).toBe('<p>"a"</p>');
    expect(detail("'a'")).toBe("<p>'a'</p>");
    expect(detail("--")).toBe("<p>--</p>");

    setSettings({ "editor.smartQuotes": "true", "editor.smartDashes": "true" });
    expect(detail('"a"')).toBe("<p>“a”</p>");
    expect(detail("--")).toBe("<p>—</p>");
  });

  it("設定のキーが無い時の既定は、約物の補完 ON、smartQuotes／smartDashes OFF", () => {
    useSettingsStore.setState((s) => {
      const cache = { ...s.cache };
      for (const key of [
        "editor.autoPairBrackets",
        "editor.smartQuotes",
        "editor.smartDashes",
      ]) {
        delete cache[key];
      }
      return { cache };
    });

    expect(typed(getDetailEditorExtensions(), "「")).toBe("<p>「」</p>");
    expect(typed(getDetailEditorExtensions(), '"a"--')).toBe('<p>"a"--</p>');
  });

  it("Typography は直後の Backspace で打った文字に戻る", () => {
    defaultSettings();
    const detail = detailEditor("");

    typeText(detail, "...");
    expect(detail.getText()).toBe("…");
    expect(pressBackspace(detail)).toBe(true);
    expect(detail.getText()).toBe("...");
    detail.destroy();
  });

  it.each([
    ["「", "」"],
    ["『", "』"],
    ["（", "）"],
    ["【", "】"],
    ["〔", "〕"],
    ["〈", "〉"],
    ["｛", "｝"],
    ["〝", "〟"],
  ])(
    "約物の補完: %s を打つと %s も入り、キャレットは間に置く",
    (open, close) => {
      defaultSettings();
      const detail = detailEditor("");

      typeText(detail, open);

      expect(detail.getText()).toBe(open + close);
      expect(detail.state.selection.from).toBe(2);
      typeText(detail, "あ");
      expect(detail.getText()).toBe(`${open}あ${close}`);
      detail.destroy();
    },
  );

  it("約物の補完: 閉じを打つと通過し、空ペアの Backspace は両方消す", () => {
    defaultSettings();
    const detail = detailEditor("");

    typeText(detail, "「あ」");
    expect(detail.getText()).toBe("「あ」");
    expect(detail.state.selection.from).toBe(4);

    typeText(detail, "「");
    expect(detail.getText()).toBe("「あ」「」");
    expect(pressBackspace(detail)).toBe(true);
    expect(detail.getText()).toBe("「あ」");
    detail.destroy();
  });

  it("約物の補完: 直後が内容文字なら閉じない。《 と ［ は対象外", () => {
    defaultSettings();
    const detail = detailEditor("<p>あ</p>");
    detail.commands.setTextSelection(1);

    typeText(detail, "「");
    expect(detail.getText()).toBe("「あ");
    detail.commands.clearContent();
    typeText(detail, "《［");
    expect(detail.getText()).toBe("《［");
    detail.destroy();
  });

  it("editor.autoPairBrackets を OFF にすると、詳細欄でも補完しない", () => {
    defaultSettings();
    setSettings({ "editor.autoPairBrackets": "false" });
    const detail = detailEditor("");

    typeText(detail, "「");

    expect(detail.getText()).toBe("「");
    typeText(detail, "」");
    expect(detail.getText()).toBe("「」");
    detail.destroy();
  });

  it("青空記法の入力（ルビ）は、約物の補完と Typography を入れても効く", () => {
    defaultSettings();
    const detail = detailEditor("");

    typeText(detail, "｜漢字《かん》");

    expect(JSON.stringify(detail.getJSON())).toContain(
      '"attrs":{"base":"漢字","annotation":"かん","baseAuthorship":null}',
    );
    detail.destroy();
  });
});

describe("全記法の往復", () => {
  const original = normalizeDoc(NOTATION_DOC);

  it("fixture は中央の全 node／mark を含む", () => {
    const nodes = new Set<string>();
    const marks = new Set<string>();
    centralSchema()
      .nodeFromJSON(NOTATION_DOC)
      .descendants((node) => {
        nodes.add(node.type.name);
        for (const mark of node.marks) marks.add(mark.type.name);
      });
    const schema = centralSchema();

    expect(
      Object.keys(schema.nodes).filter(
        (name) => name !== "doc" && !nodes.has(name),
      ),
    ).toEqual([]);
    // StarterKit の素の装飾は schema の一致で足りる。
    expect(
      Object.keys(schema.marks).filter(
        (name) =>
          !["bold", "code", "italic", "strike", "underline"].includes(name) &&
          !marks.has(name),
      ),
    ).toEqual([]);
  });

  it("JSON の往復で何も落ちない（lintDisabled と list の tight を含む）", () => {
    const checked = checkDetailDocument(NOTATION_DOC);
    expect(checked.readable).toBe(true);
    const editor = detailEditor(NOTATION_DOC);

    expect(editor.getJSON()).toEqual(original);
    const json = JSON.stringify(editor.getJSON());
    expect(json).toContain('"lintDisabled":["ja-no-doubled-joshi"]');
    expect(json).toContain('"tight":false');
    editor.destroy();
  });

  it("断片の HTML の往復で何も落ちない", () => {
    const html = serializeSnippet(centralSchema().nodeFromJSON(NOTATION_DOC));
    const editor = openRaw(html);

    expect(editor.getJSON()).toEqual(original);
    expect(editor.getHTML()).toBe(html);
    editor.destroy();
  });

  it("MCP 本文の AI マークを詳細欄で読み込み、JSON と HTML の保存後も保つ", () => {
    const attrs = {
      source: "ai",
      model: null,
      timestamp: "2026-12-08T00:00:00+00:00",
      chatMessageId: null,
      traceId: null,
    };
    const textNode = {
      type: "text",
      text: "𠮷と🙂",
      marks: [{ type: "authorship", attrs }],
    };
    const editor = openRaw(
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [textNode] }],
      }),
    );
    for (const saved of [JSON.stringify(editor.getJSON()), editor.getHTML()]) {
      const reopened = openRaw(saved);
      expect(reopened.getJSON().content?.[0].content).toMatchObject([textNode]);
      reopened.destroy();
    }
    editor.destroy();
  });
});

describe("本文の読み方", () => {
  it.each([
    ["空", ""],
    ["{}", "{}"],
    ["null", null],
  ])("%s は空の本文", (_name, raw) => {
    expect(readDetailContent(raw)).toEqual({ readable: true, content: "" });
  });

  it.each(PLAIN_BODIES)(
    "平文: $name は行ごとの段落にして文字を保つ",
    ({ raw, lines }) => {
      const editor = openRaw(raw);

      expect(lineShape(editor.getJSON())).toEqual(expectedShape(lines));
      editor.destroy();
    },
  );

  it("保存済み HTML は HTML として読む", () => {
    const editor = openRaw("<p>HTML</p><p>二段落目</p>");

    expect(lineShape(editor.getJSON())).toEqual(
      expectedShape(["HTML", "二段落目"]),
    );
    editor.destroy();
  });

  it.each(STRING_BODIES)("$name は落ちない", ({ raw, kept, html }) => {
    const editor = openRaw(raw);

    expect(JSON.stringify(editor.getJSON() as JSONContent)).toContain(kept);
    expect(serializeSnippet(editor.state.doc)).toContain(html);
    editor.destroy();
  });

  it.each([
    ["中身の無い doc", { type: "doc" }],
    ["空の content の doc", { type: "doc", content: [] }],
    ["全記法", NOTATION_DOC],
  ])("%s は読める", (_name, content) => {
    expect(checkDetailDocument(content).readable).toBe(true);
  });

  it.each([
    ["未知の node", UNREADABLE_DOC],
    [
      "未知の mark",
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a", marks: [{ type: "futureMark" }] },
            ],
          },
        ],
      },
    ],
    [
      "置けない場所の node",
      { type: "doc", content: [{ type: "text", text: "a" }] },
    ],
  ])("%s は読めない", (_name, content) => {
    expect(readDetailContent(JSON.stringify(content))).toEqual({
      readable: false,
    });
  });

  it.each([
    ["doc でない node の object", { type: "paragraph" }],
    ["別の形の JSON", { foo: 1 }],
  ])("%s は本文の JSON ではないので、文字のまま読む", (_name, content) => {
    const raw = JSON.stringify(content);
    const editor = openRaw(raw);

    expect(lineShape(editor.getJSON())).toEqual(expectedShape([raw]));
    editor.destroy();
  });
});
