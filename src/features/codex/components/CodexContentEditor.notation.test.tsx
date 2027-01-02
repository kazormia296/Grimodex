// @vitest-environment happy-dom
/**
 * Codex の詳細欄（実物の部品と実物の TipTap）が、中央のエディタの記法を落とさないことと、
 * 読めない本文を上書きしないことを固定する。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { Editor, type JSONContent } from "@tiptap/core";
import { CodexContentEditor } from "./CodexContentEditor";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import StarterKit from "@tiptap/starter-kit";
import { getEditorExtensions } from "@/features/editor/extensions";
import { AuthorshipCodeBlock } from "@/features/attribution/AuthorshipCodeBlock";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import {
  FIRST_TEXT,
  NOTATION_DOC,
  RUBY_NODE,
  SINGLE_NOTATION_DOCS,
  PLAIN_BODIES,
  STRING_BODIES,
  expectedShape,
  lineShape,
  TYPED,
  UNREADABLE_DOC,
  normalizeDoc,
  pressHistoryKey,
  savedDoc,
  typeText,
} from "@/test-utils/detailNotationFixture";

const h = vi.hoisted(() => ({ editors: [] as unknown[] }));

vi.mock("@tiptap/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...actual,
    useEditor: (config: never, deps?: never) => {
      const editor = actual.useEditor(config, deps);
      if (editor && !h.editors.includes(editor)) h.editors.push(editor);
      return editor;
    },
  };
});

vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  breakTimelapseDocumentCapture: vi.fn(),
  isTimelapseReplacementFenceActiveForDocument: vi.fn(() => false),
  subscribeTimelapseReplacementFence: vi.fn(() => () => {}),
}));

const UNREADABLE_MESSAGE =
  /この本文は詳細欄で表示できないため、ここでは編集できません/;
const KEY: DocumentKey = { kind: "codex", id: "e1", phaseId: null };
const MINI_SOURCE = 99;

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

const currentEditor = () => h.editors.at(-1) as Editor;

const typeAtStart = () =>
  act(() => {
    currentEditor().commands.insertContentAt(1, TYPED);
  });

const send = async (content: JSONContent) => {
  act(() => {
    useSceneContentStore.getState().setLiveContent(KEY, content, "peer-pane");
  });
  await settle();
};

const docOf = (...content: JSONContent[]): JSONContent => ({
  type: "doc",
  content,
});
const para = (value: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text: value }],
});
const rubyDoc = (value: string): JSONContent =>
  docOf(para(value), { type: "paragraph", content: [RUBY_NODE] });

/** DetailsTab の preview の欄の渡し方（entryId なし、写しなし）。 */
const PREVIEW_PROPS = { entryId: undefined, liveDocumentKey: null } as const;

/** この欄が sceneContentStore に出した写し。 */
const broadcasts: object[] = [];
let unsubscribe: () => void = () => {};

function blockModified(editor: Editor): unknown {
  let modified: unknown = "block-missing";
  editor.state.doc.descendants((node) => {
    if (node.type.name === "generatedProseBlock") {
      modified = node.attrs.modified;
    }
  });
  return modified;
}

async function open(
  content: string,
  props: Partial<Parameters<typeof CodexContentEditor>[0]> = {},
) {
  const saved: string[] = [];
  const synced: string[] = [];
  const element = (next: Partial<Parameters<typeof CodexContentEditor>[0]>) => (
    <CodexContentEditor
      content={content}
      onContentChange={(value) => saved.push(value)}
      onExternalSync={(value) => synced.push(value)}
      entryId="e1"
      projectId="p1"
      {...next}
    />
  );
  const view = render(element(props));
  await settle();
  return {
    saved,
    synced,
    update: async (next: Partial<Parameters<typeof CodexContentEditor>[0]>) => {
      view.rerender(element(next));
      await settle();
    },
  };
}

beforeEach(() => {
  h.editors.length = 0;
  broadcasts.length = 0;
  useSceneContentStore.getState().resetForProject();
  unsubscribe = useSceneContentStore
    .getState()
    .subscribe(KEY, (content, source) => {
      if (source === MINI_SOURCE) broadcasts.push(content);
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  unsubscribe();
  vi.restoreAllMocks();
});

describe("詳細欄の記法", () => {
  it.each([
    ...SINGLE_NOTATION_DOCS,
    ["全記法", NOTATION_DOC] as [string, JSONContent],
  ])("%s を含む本文を開いて打っても元の内容が残る", async (_name, content) => {
    const { saved } = await open(JSON.stringify(content));

    typeAtStart();

    expect(saved.length).toBeGreaterThan(0);
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(content));
    expect(broadcasts.length).toBeGreaterThan(0);
    // 記法入りの本文には守りが掛からない。
    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
  });

  it("相手の写し（ルビ入り）を受けても残り、生成ブロックの手直しの印は立たない", async () => {
    const mirrored = structuredClone(NOTATION_DOC);
    const block = mirrored.content!.find(
      (node) => node.type === "generatedProseBlock",
    )!;
    block.content = [para("相手の画面で作り直した本文")];
    const { saved, synced } = await open(JSON.stringify(NOTATION_DOC));

    await send(mirrored);

    expect(synced.at(-1)).toBe(JSON.stringify(mirrored));
    expect(saved).toEqual([]);
    const modified = blockModified(currentEditor());
    typeAtStart();
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(mirrored));
    expect(modified).toBe(false);
  });

  it("利用者が生成ブロックの中を打てば、手直しの印は立つ", async () => {
    const { saved } = await open(JSON.stringify(NOTATION_DOC));
    let inside = 0;
    currentEditor().state.doc.descendants((node, pos) => {
      if (node.type.name === "generatedProseBlock") inside = pos + 2;
    });

    act(() => {
      currentEditor().commands.insertContentAt(inside, TYPED);
    });

    expect(blockModified(currentEditor())).toBe(true);
    expect(saved.length).toBeGreaterThan(0);
  });

  it("Phase の preview に記法を出し、戻すと元の本文が残る", async () => {
    const base = rubyDoc("元の本文");
    const preview = docOf(para("開示後の本文"), {
      type: "paragraph",
      content: [
        { type: "text", text: "傍点", marks: [{ type: "emphasisDots" }] },
      ],
    });
    const { saved, update } = await open(JSON.stringify(base), {
      ...PREVIEW_PROPS,
      externalContent: JSON.stringify(preview),
    });

    expect(currentEditor().state.doc.textContent).toContain("開示後の本文");
    await update(PREVIEW_PROPS);

    typeAtStart();
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(base));
  });

  it("青空記法の入力（ルビ・傍点・縦中横）が効く", async () => {
    const { saved } = await open("");

    act(() => {
      typeText(
        currentEditor(),
        "｜親《おや》と《《傍点》》と［＃縦中横］12［＃縦中横終わり］",
      );
    });

    const json = JSON.parse(saved.at(-1)!) as JSONContent;
    const inline = json.content![0].content!;
    expect(inline).toContainEqual(
      expect.objectContaining({
        type: "ruby",
        attrs: { base: "親", annotation: "おや", baseAuthorship: null },
      }),
    );
    const marked = (name: string) =>
      inline.find((node) => node.marks?.some((mark) => mark.type === name))
        ?.text;
    expect(marked("emphasisDots")).toBe("傍点");
    expect(marked("tcy")).toBe("12");
  });
});

describe("読めない本文の守り", () => {
  const raw = JSON.stringify(UNREADABLE_DOC);

  const expectReadOnly = () => {
    expect(currentEditor().isEditable).toBe(false);
    expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();
  };

  it("初期の本文が読めなければ、保存も写しも出さない", async () => {
    const { saved } = await open(raw);

    typeAtStart();

    expect(saved).toEqual([]);
    expect(broadcasts).toEqual([]);
    expectReadOnly();
  });

  it("相手の写しが読めなければ、古い本文で編集させず、親には受けた生の本文を渡す", async () => {
    const { saved, synced } = await open(JSON.stringify(rubyDoc("元の本文")));

    await send(UNREADABLE_DOC);

    typeAtStart();
    expect(saved).toEqual([]);
    expect(broadcasts).toEqual([]);
    expect(synced.at(-1)).toBe(raw);
    expectReadOnly();
    // 読めない間は、当てていない古い本文を見せない。
    expect(currentEditor().view.dom.closest("[hidden]")).not.toBeNull();

    // 次の写しが読めれば、編集に戻る。
    const readable = rubyDoc("読める本文に戻った");
    await send(readable);
    expect(currentEditor().view.dom.closest("[hidden]")).toBeNull();
    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
    typeAtStart();
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(readable));
  });

  it("Phase の preview が読めなければ保存せず、戻すと編集できる", async () => {
    const base = rubyDoc("元の本文");
    const { saved, update } = await open(JSON.stringify(base), {
      ...PREVIEW_PROPS,
      externalContent: raw,
    });

    typeAtStart();
    expect(saved).toEqual([]);
    expectReadOnly();

    await update(PREVIEW_PROPS);
    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
    typeAtStart();
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(base));
  });

  it.each(PLAIN_BODIES)(
    "平文: $name は行ごとの段落で開き、打っても行と文字が残る",
    async ({ raw, lines }) => {
      const { saved } = await open(raw);
      expect(lineShape(currentEditor().getJSON())).toEqual(
        expectedShape(lines),
      );

      typeAtStart();

      expect(
        lineShape(savedDoc(saved.at(-1)!)).map((line) =>
          typeof line === "string" ? line : line.join(""),
        ),
      ).toEqual(lines);
      expect(currentEditor().isEditable).toBe(true);
    },
  );

  it.each(STRING_BODIES)(
    "初期の本文: $name は開いて打っても落ちない",
    async ({ raw, kept }) => {
      const { saved } = await open(raw);

      typeAtStart();

      expect(saved.at(-1)).toContain(TYPED);
      expect(saved.at(-1)).toContain(kept);
      expect(currentEditor().isEditable).toBe(true);
    },
  );

  it.each(STRING_BODIES)(
    "Phase の preview: $name は落ちず、戻した元の文字列も落ちない",
    async ({ raw, kept }) => {
      const { saved, update } = await open(raw, {
        ...PREVIEW_PROPS,
        externalContent: raw,
      });
      expect(JSON.stringify(currentEditor().getJSON())).toContain(kept);

      await update(PREVIEW_PROPS);
      typeAtStart();

      expect(saved.at(-1)).toContain(kept);
    },
  );

  it("空の doc は読めない本文にしない", async () => {
    const { saved } = await open('{"type":"doc","content":[]}');

    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
    act(() => {
      currentEditor().commands.insertContent(FIRST_TEXT);
    });
    expect(saved.at(-1)).toContain(FIRST_TEXT);
  });
});

describe("元に戻す", () => {
  it("打って Mod-z で戻り、Mod-y でやり直せて、別の中央の editor は動かない", async () => {
    const central = new Editor({
      extensions: getEditorExtensions(),
      content: rubyDoc("中央の本文"),
    });
    act(() => {
      central.commands.insertContentAt(1, "中");
    });
    const centralText = central.state.doc.textContent;
    const { saved } = await open(JSON.stringify(rubyDoc("元の本文")));
    act(() => {
      typeText(currentEditor(), TYPED);
    });
    expect(currentEditor().state.doc.textContent).toContain(TYPED);

    act(() => pressHistoryKey(currentEditor(), "z"));
    expect(savedDoc(saved.at(-1)!)).toEqual(normalizeDoc(rubyDoc("元の本文")));
    expect(saved.at(-1)).not.toContain(TYPED);

    act(() => pressHistoryKey(currentEditor(), "y"));
    expect(saved.at(-1)).toContain(TYPED);
    expect(central.state.doc.textContent).toBe(centralText);
    central.destroy();
  });

  it.each([
    ["打ってから受ける", true],
    ["打たずに受ける", false],
  ])(
    "相手の写しを受けた後の Mod-z は、相手の本文を戻さない（%s）",
    async (_name, typed) => {
      const { saved } = await open(JSON.stringify(rubyDoc("元の本文")));
      if (typed) {
        act(() => {
          typeText(currentEditor(), TYPED);
        });
      }
      await send(rubyDoc("相手の本文"));
      const savedBefore = saved.length;
      const broadcastsBefore = broadcasts.length;

      act(() => pressHistoryKey(currentEditor(), "z"));

      expect(currentEditor().state.doc.textContent).toContain("相手の本文");
      expect(saved).toHaveLength(savedBefore);
      expect(broadcasts).toHaveLength(broadcastsBefore);
    },
  );
});

describe("リンク", () => {
  it("詳細欄のリンクはクリックで開く", async () => {
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    await open('<p><a href="https://example.invalid/page">参照</a></p>');
    const view = currentEditor().view;
    const anchor = view.dom.querySelector("a")!;

    view.someProp("handleClick", (handler) =>
      handler(view, 2, { button: 0, target: anchor } as unknown as MouseEvent),
    );

    expect(opened).toHaveBeenCalledWith(
      "https://example.invalid/page",
      "_blank",
    );
  });
});

describe("詳細欄の保存済み HTML", () => {
  it("打っても HTML の本文は消えない", async () => {
    const { saved } = await open("<p>HTML の本文</p><p>二段落目</p>");

    typeAtStart();

    expect(saved.at(-1)).toContain("HTML の本文");
    expect(saved.at(-1)).toContain("二段落目");
  });
});

describe("詳細欄の打鍵の自動変換（中央と同じ設定）", () => {
  const originalCache = useSettingsStore.getState().cache;
  const setSettings = (values: Record<string, string>) =>
    useSettingsStore.setState((s) => ({ cache: { ...s.cache, ...values } }));
  const plain = (json: JSONContent): string =>
    json.type === "text"
      ? (json.text ?? "")
      : (json.content ?? []).map(plain).join("");
  const savedJson = (saved: string[]) =>
    JSON.parse(saved.at(-1)!) as JSONContent;
  const type = (value: string) =>
    act(() => {
      typeText(currentEditor(), value);
    });
  const pressBackspace = () =>
    act(() => {
      const view = currentEditor().view;
      const event = new KeyboardEvent("keydown", { key: "Backspace" });
      view.someProp("handleKeyDown", (f) => f(view, event));
    });
  /** PM が文字を直接受ける keypress（選択が段落をまたぐ時）。read-only では届かない。 */
  const keypress = (value: string) =>
    act(() => {
      const event = new KeyboardEvent("keypress", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "charCode", { value: value.charCodeAt(0) });
      currentEditor().view.dom.dispatchEvent(event);
    });
  const twoLines = JSON.stringify(docOf(para("あ"), para("い")));

  beforeEach(() => {
    setSettings({
      "editor.autoPairBrackets": "true",
      "editor.smartQuotes": "false",
      "editor.smartDashes": "false",
    });
  });
  afterEach(() => {
    useSettingsStore.setState({ cache: originalCache });
  });

  it("「 を打つと「」が保存され、キャレットは間に置かれる", async () => {
    const { saved } = await open("");

    type("「");

    expect(plain(savedJson(saved))).toBe("「」");
    expect(currentEditor().state.selection.from).toBe(2);
    type("あ");
    expect(plain(savedJson(saved))).toBe("「あ」");
  });

  it("閉じを打つと通過して重ならず、空ペアの Backspace は両方消える", async () => {
    const { saved } = await open("");

    type("「あ」");
    expect(plain(savedJson(saved))).toBe("「あ」");
    expect(currentEditor().state.selection.from).toBe(4);

    type("『");
    expect(plain(savedJson(saved))).toBe("「あ」『』");
    pressBackspace();
    expect(plain(savedJson(saved))).toBe("「あ」");
  });

  it.each([
    ["...", "…"],
    ["->", "→"],
    ["(c)", "©"],
  ])("%s は %s になり、保存にも入る", async (input, converted) => {
    const { saved } = await open("");

    type(input);

    expect(plain(savedJson(saved))).toBe(converted);
    expect(saved.at(-1)).toContain(converted);
  });

  it("Typography は直後の Backspace で打った文字に戻る", async () => {
    const { saved } = await open("");

    type("...");
    expect(plain(savedJson(saved))).toBe("…");
    pressBackspace();

    expect(plain(savedJson(saved))).toBe("...");
  });

  it("editor.autoPairBrackets が false なら補完しない（設定が詳細欄に効く）", async () => {
    setSettings({ "editor.autoPairBrackets": "false" });
    const { saved } = await open("");

    type("「");

    expect(plain(savedJson(saved))).toBe("「");
  });

  it("smartQuotes／smartDashes は既定 OFF で引用符もダッシュも変わらず、ON にすると変わる", async () => {
    const { saved } = await open("");

    type('"a"--');
    expect(plain(savedJson(saved))).toBe('"a"--');

    cleanup();
    setSettings({ "editor.smartQuotes": "true", "editor.smartDashes": "true" });
    const turnedOn = await open("");
    type('"b"--');
    expect(plain(savedJson(turnedOn.saved))).toBe("“b”—");
  });

  it("青空記法のルビは、約物の補完の中でも効き、閉じは重ならない", async () => {
    const { saved } = await open("");

    type("「｜漢字《かん》」");

    const inline = savedJson(saved).content![0].content!;
    expect(inline).toContainEqual(
      expect.objectContaining({
        type: "ruby",
        attrs: { base: "漢字", annotation: "かん", baseAuthorship: null },
      }),
    );
    expect(plain(savedJson(saved))).toBe("「」");
  });

  it("read-only の欄は、文字を直接受けても本文を変えない（editable なら変わる）", async () => {
    const editable = await open(twoLines);
    currentEditor().commands.setTextSelection({ from: 1, to: 5 });
    keypress("「");
    expect(plain(savedJson(editable.saved))).toBe("「」");
    cleanup();

    const { saved } = await open(twoLines, { readOnly: true });
    expect(currentEditor().isEditable).toBe(false);
    currentEditor().commands.setTextSelection({ from: 1, to: 5 });
    keypress("「");

    expect(currentEditor().state.doc.textContent).toBe("あい");
    expect(saved).toEqual([]);
  });

  it("読めない本文の欄は、打鍵の変換を保存しない", async () => {
    const { saved } = await open(JSON.stringify(UNREADABLE_DOC));

    type("「...");

    expect(currentEditor().isEditable).toBe(false);
    expect(saved).toEqual([]);
    expect(broadcasts).toEqual([]);
  });
});

describe("素の欄（basic）", () => {
  it("拡張は StarterKit と出典用の差し替えだけで、読み方、打鍵、守りは従来どおり", async () => {
    const { saved } = await open(JSON.stringify(docOf(para("元の本文"))), {
      basic: true,
    });

    expect(
      currentEditor().extensionManager.extensions.map((e) => e.name),
    ).toEqual(
      new Editor({
        extensions: [
          StarterKit.configure({ codeBlock: false }),
          AuthorshipCodeBlock,
          AuthorshipMark,
        ],
      }).extensionManager.extensions.map((e) => e.name),
    );
    act(() => {
      typeText(currentEditor(), "｜親《おや》");
    });
    expect(saved.at(-1)).toContain("｜親《おや》");
  });

  it.each(PLAIN_BODIES)(
    "平文: $name は行ごとの段落で開き、打って開き直しても同じ",
    async ({ raw, lines }) => {
      const { saved } = await open(raw, { basic: true });
      expect(lineShape(currentEditor().getJSON())).toEqual(
        expectedShape(lines),
      );

      typeAtStart();
      const kept = [`${TYPED}${lines[0]}`, ...lines.slice(1)];
      const written = saved.at(-1)!;
      cleanup();
      await open(written, { basic: true });

      expect(
        lineShape(currentEditor().getJSON()).map((line) =>
          typeof line === "string" ? line : line.join(""),
        ),
      ).toEqual(kept);
    },
  );

  it("保存済み HTML は HTML として開く", async () => {
    await open("<p>HTML の本文</p><p>二段落目</p>", { basic: true });

    expect(lineShape(currentEditor().getJSON())).toEqual(
      expectedShape(["HTML の本文", "二段落目"]),
    );
  });

  it("素の欄で持てない記法の HTML は、読めない扱いにして上書きしない", async () => {
    const { saved } = await open(STRING_BODIES[2].raw, { basic: true });

    expect(screen.queryByText(UNREADABLE_MESSAGE)).not.toBeNull();
    expect(currentEditor().isEditable).toBe(false);
    expect(saved).toEqual([]);
  });
});
