// @vitest-environment happy-dom
/**
 * 詳細欄の schema が中央のエディタと一致することと、全記法の往復を固定する。
 * 一致しないと、中央の本文を詳細欄で開いて保存したときに記法が落ちる。
 */
import { describe, expect, it } from "vitest";
import { Editor, getSchema, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { Schema } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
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
  "paragraph",
  "markdown",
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
  getEditorExtensions({ setMentionPopup: () => {} });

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

  it("打鍵の自動変換（Typography と約物の補完）は除く側", () => {
    for (const name of [
      "typography",
      "typographySettings",
      "autoPairBrackets",
    ]) {
      expect(DETAIL_REMOVED_EXTENSIONS.has(name)).toBe(true);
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

describe("打鍵", () => {
  const masterEditor = () =>
    new Editor({ extensions: [StarterKit.configure(), AuthorshipMark] });

  it.each([
    "...",
    "--",
    "->",
    "<-",
    "(c)",
    "(r)",
    "(tm)",
    "1/2 ",
    "!=",
    "+/-",
    "<<",
    ">>",
    "2x3",
    "2*3",
    "「",
    "（",
    "【",
    "『",
    "「」",
    '"a"',
    "'a'",
    "**a**",
    "# ",
    "$100",
  ])("%j は master の詳細欄と同じになる", (input) => {
    // 中央の設定を入れていても、詳細欄には効かない。
    const settings = useSettingsStore.getState();
    const getBoolean = settings.getBoolean;
    useSettingsStore.setState({ getBoolean: () => true });
    const master = masterEditor();
    const detail = detailEditor("");

    typeText(master, input);
    typeText(detail, input);

    expect(detail.getHTML()).toBe(master.getHTML());
    master.destroy();
    detail.destroy();
    useSettingsStore.setState({ getBoolean });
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
