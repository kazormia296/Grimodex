// @vitest-environment happy-dom
/**
 * 断片の詳細欄（実物の部品と実物の TipTap）が、中央のエディタの記法を落とさないことと、
 * 読めない本文を上書きしないことを固定する。
 */
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Editor, type JSONContent } from "@tiptap/core";
import { SnippetDetailContent } from "./SnippetDetailContent";
import type { Snippet } from "./api";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useSceneContentStore } from "@/features/editor/sceneContentStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { serializeSnippet } from "@/features/editor/document/saveEditorDocument";
import { getEditorExtensions } from "@/features/editor/extensions";
import { copyWithAttribution } from "@/lib/clipboardAttribution";
import { exportPlainText } from "@/features/export/exportPlainText";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import {
  NOTATION_DOC,
  RUBY_NODE,
  STRING_BODIES,
  TYPED,
  UNREADABLE_DOC,
  centralSchema,
  pressHistoryKey,
  typeText,
  withoutTyped,
} from "@/test-utils/detailNotationFixture";

const h = vi.hoisted(() => ({
  editors: [] as unknown[],
  openHistory: vi.fn(),
  insertFromSnippet: vi.fn(() => true),
  getSnippet: vi.fn(),
}));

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
  openOwnSaveCapture: vi.fn(() => ({ release: vi.fn() })),
  breakTimelapseDocumentCapture: vi.fn(),
  isTimelapseReplacementFenceActiveForDocument: vi.fn(() => false),
  subscribeTimelapseReplacementFence: vi.fn(() => () => {}),
}));
vi.mock("@/features/editor/useCodexHighlight", () => ({
  useCodexHighlight: vi.fn(),
}));
vi.mock("@/features/editor/useTrashBinCapture", () => ({
  useTrashBinCapture: vi.fn(),
}));
vi.mock("@/features/editor/CodexPopover", () => ({
  CodexPopover: () => null,
}));
vi.mock("@/features/editor/ExternalEditConflictBanner", () => ({
  ExternalEditConflictBanner: () => null,
}));
vi.mock("@/features/editor/editorStore", () => ({
  useEditorStore: (selector: (value: unknown) => unknown) =>
    selector({ insertFromSnippet: h.insertFromSnippet }),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (selector: (value: unknown) => unknown) =>
    selector({ setActiveScene: vi.fn() }),
}));
vi.mock("./snippetStore", () => {
  const value = { entries: [], incrementUsageCount: vi.fn() };
  return {
    useSnippetStore: Object.assign(
      (selector: (state: typeof value) => unknown) => selector(value),
      { getState: () => value },
    ),
  };
});
vi.mock("./api", () => ({ getSnippet: h.getSnippet }));
vi.mock("@/features/revision/revisionStore", () => ({
  useRevisionStore: Object.assign(
    () => ({
      shouldAutoRevision: () => false,
      recordAutoRevision: vi.fn(),
    }),
    { getState: () => ({ openHistory: h.openHistory }) },
  ),
}));
vi.mock("@/features/revision/api", () => ({
  createRevision: vi.fn(),
  pruneRevisions: vi.fn(),
}));
vi.mock("@/features/codex/tagApi", () => ({
  listSnippetEntryTags: vi.fn(() => Promise.resolve([])),
  setSnippetEntryTags: vi.fn(),
}));
vi.mock("@/features/codex/components/TagSelector", () => ({
  TagSelector: () => null,
}));
vi.mock("@/features/codex/components/TagsChip", () => ({
  TagsChip: () => null,
}));
vi.mock("@/lib/clipboardAttribution", () => ({
  copyWithAttribution: vi.fn(() => Promise.resolve()),
  handleCopyWithAttribution: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/hooks/useFitsInline", () => ({
  useFitsInline: () => ({
    containerRef: { current: null },
    measureRef: { current: null },
    fits: true,
  }),
}));

const UNREADABLE_MESSAGE =
  /この本文は詳細欄で表示できないため、ここでは編集できません/;
const KEY = { kind: "snippet", id: "snippet-1" } as const;
const MINI_SOURCE = 98;

const snippet = (content: string): Snippet => ({
  id: "snippet-1",
  projectId: "default-project",
  title: "元のタイトル",
  content,
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 0,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
});

/** 中央のエディタが同じ本文を保存するときの HTML。 */
function centralHtml(content: JSONContent): string {
  return serializeSnippet(centralSchema().nodeFromJSON(content));
}

/** 中央のエディタが HTML を読み直した本文。 */
function centralRead(html: string): JSONContent {
  const editor = new Editor({
    extensions: getEditorExtensions(),
    content: html,
  });
  const json = editor.getJSON();
  editor.destroy();
  return json;
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
const currentEditor = () => h.editors.at(-1) as Editor;
const typeAtStart = () =>
  act(() => {
    currentEditor().commands.insertContentAt(1, TYPED);
  });
const flush = () =>
  act(async () => {
    await flushAllAutoSaves();
  });

const broadcasts: object[] = [];
let unsubscribe: () => void = () => {};

async function open(content: string) {
  const onSave = vi.fn(
    async (_id: string, _data: object, _options: object) => ({
      persisted: true as const,
      version: 1,
    }),
  );
  const onDelete = vi.fn();
  const view = render(
    <SnippetDetailContent
      snippet={snippet(content)}
      onSave={onSave}
      onDelete={onDelete}
    />,
  );
  await settle();
  const savedContents = () =>
    onSave.mock.calls
      .map((call) => (call[1] as { content?: string }).content)
      .filter((value): value is string => value !== undefined);
  /** 保存の後に store が詳細欄へ渡す保存済みの行と同じ prop を渡し直す。 */
  const rerender = (next: Snippet) =>
    view.rerender(
      <SnippetDetailContent
        snippet={next}
        onSave={onSave}
        onDelete={onDelete}
      />,
    );
  return { onSave, savedContents, rerender };
}

const send = async (content: JSONContent) => {
  act(() => {
    useSceneContentStore.getState().setLiveContent(KEY, content, "peer-pane");
  });
  await settle();
};

const rubyDoc = (value: string): JSONContent => ({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: value }] },
    { type: "paragraph", content: [RUBY_NODE] },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  h.editors.length = 0;
  broadcasts.length = 0;
  useSceneContentStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  unsubscribe = useSceneContentStore
    .getState()
    .subscribe(KEY, (content, source) => {
      if (source === MINI_SOURCE) broadcasts.push(content);
    });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  unsubscribe();
  discardAllAutoSaves();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  vi.restoreAllMocks();
});

describe("断片の詳細欄の記法", () => {
  it("中央が保存した HTML を開いて打っても、記法が残る", async () => {
    const html = centralHtml(NOTATION_DOC);
    const { savedContents } = await open(html);

    typeAtStart();
    await flush();

    expect(savedContents()).toHaveLength(1);
    expect(withoutTyped(centralRead(savedContents()[0]))).toEqual(
      centralRead(html),
    );
    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
  });

  it.each([
    ["<ul><li><p>一</p></li><li><p>二</p></li></ul>", "一\n二"],
    [
      "<table><tbody><tr><td><p>左</p></td><td><p>右</p></td></tr></tbody></table>",
      "左\n右",
    ],
    ["<p>前</p><blockquote><p>引用</p></blockquote><p>後</p>", "前\n引用\n後"],
    ["<p></p><p>中</p><p></p><p>末尾</p><p></p>", "中\n\n末尾"],
  ])("編集中のコピーで入れ物と前後に改行を足さない: %s", async (html, text) => {
    await open("<p>保存済み</p>");
    act(() => {
      currentEditor().commands.setContent(html);
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("snippet-copy-button"));
    });
    expect(copyWithAttribution).toHaveBeenCalledWith(text, "human");
  });

  it.each([
    ["　平文\r\n", "　平文\r\n"],
    [
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
      '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
    ],
  ])("未編集の平文と壊れた段落は原文をコピーする: %s", async (raw, text) => {
    await open(raw);
    await act(async () => {
      fireEvent.click(screen.getByTestId("snippet-copy-button"));
    });
    expect(copyWithAttribution).toHaveBeenCalledWith(text, "human");
  });

  it.each([
    ["平文", "　平文\r\n", TYPED + "　平文"],
    [
      "JSON doc",
      '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"残す"}]}]}',
      TYPED + "残す",
    ],
  ])(
    "編集した%s の断片のコピーは、編集後の文になる",
    async (_name, raw, text) => {
      await open(raw);
      typeAtStart();
      await act(async () => {
        fireEvent.click(screen.getByTestId("snippet-copy-button"));
      });
      expect(copyWithAttribution).toHaveBeenCalledWith(text, "human");
    },
  );

  it("再読込の平文を打って消して保存した後のコピーは、一覧のコピーと同じ", async () => {
    const { savedContents, rerender } = await open("<p>元の内容</p>");
    h.getSnippet.mockResolvedValue(snippet("a\n"));
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(KEY);
    });
    await settle();
    expect(currentEditor().state.doc.textContent).toBe("a");
    const editor = currentEditor();

    typeAtStart();
    // 保存前に消すと元の平文のままなので、いったん保存してから消す。
    await flush();
    act(() => {
      currentEditor().commands.deleteRange({ from: 1, to: 1 + TYPED.length });
    });
    await flush();
    const saved = savedContents().at(-1) ?? "";
    // 保存された本文は、今の editor の内容と同じ（この欄の保存の条件）。
    expect(saved).toBe(currentEditor().getHTML());

    rerender({ ...snippet(saved), version: 1 });
    expect(currentEditor()).toBe(editor);
    await act(async () => {
      fireEvent.click(screen.getByTestId("snippet-copy-button"));
    });
    // 一覧のコピーは、保存された行の本文を exportPlainText で写したもの。
    const listCopy = exportPlainText(saved);
    expect(listCopy).toBe("a");
    expect(copyWithAttribution).toHaveBeenLastCalledWith(listCopy, "human");
  });

  it("編集中のコピーにもルビの親文字と言及の表示名だけを残す", async () => {
    await open(
      centralHtml({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "mention", attrs: { id: "cx-1", label: "花" } },
              { type: "mention", attrs: { id: "cx-2" } },
              { type: "hardBreak" },
              RUBY_NODE,
            ],
          },
        ],
      }),
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("snippet-copy-button"));
    });
    expect(copyWithAttribution).toHaveBeenCalledWith("@花\n漢字", "human");
  });

  it("相手の写し（ルビ入り）を受けても残る", async () => {
    const { savedContents } = await open("<p>元の内容</p>");

    await send(rubyDoc("相手の本文"));
    typeAtStart();
    await flush();

    expect(savedContents().at(-1)).toContain('data-base="漢字"');
    expect(savedContents().at(-1)).toContain("相手の本文");
  });

  it("平文の本文は空にならず、打っても消えない", async () => {
    const { savedContents } = await open("一行目の平文\n\n二行目の平文");

    typeAtStart();
    await flush();

    expect(savedContents().at(-1)).toContain("一行目の平文");
    expect(savedContents().at(-1)).toContain("二行目の平文");
  });
});

describe("断片の詳細欄の打鍵の自動変換（中央と同じ設定）", () => {
  const originalCache = useSettingsStore.getState().cache;
  const setSettings = (values: Record<string, string>) =>
    useSettingsStore.setState((s) => ({ cache: { ...s.cache, ...values } }));
  const plain = (html: string) => html.replace(/<[^>]*>/g, "");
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
  const savedText = async (savedContents: () => string[]) => {
    await flush();
    return plain(savedContents().at(-1)!);
  };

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

  it("「 を打つと「」が HTML で保存され、キャレットは間に置かれる", async () => {
    const { savedContents } = await open("");

    type("「");

    expect(await savedText(savedContents)).toBe("「」");
    expect(savedContents().at(-1)).toContain("<p>");
    expect(currentEditor().state.selection.from).toBe(2);
    type("あ");
    expect(await savedText(savedContents)).toBe("「あ」");
  });

  it("閉じを打つと通過して重ならず、空ペアの Backspace は両方消える", async () => {
    const { savedContents } = await open("");

    type("「あ」");
    expect(await savedText(savedContents)).toBe("「あ」");
    expect(currentEditor().state.selection.from).toBe(4);

    type("『");
    expect(await savedText(savedContents)).toBe("「あ」『』");
    pressBackspace();
    expect(await savedText(savedContents)).toBe("「あ」");
  });

  it.each([
    ["...", "…"],
    ["->", "→"],
    ["(c)", "©"],
  ])("%s は %s になり、保存にも入る", async (input, converted) => {
    const { savedContents } = await open("");

    type(input);

    expect(await savedText(savedContents)).toBe(converted);
    expect(savedContents().at(-1)).toContain(converted);
  });

  it("Typography は直後の Backspace で打った文字に戻る", async () => {
    const { savedContents } = await open("");

    type("...");
    expect(await savedText(savedContents)).toBe("…");
    pressBackspace();

    expect(await savedText(savedContents)).toBe("...");
  });

  it("editor.autoPairBrackets が false なら補完しない（設定が詳細欄に効く）", async () => {
    setSettings({ "editor.autoPairBrackets": "false" });
    const { savedContents } = await open("");

    type("「");

    expect(await savedText(savedContents)).toBe("「");
  });

  it("smartQuotes／smartDashes は既定 OFF で引用符もダッシュも変わらず、ON にすると変わる", async () => {
    const { savedContents } = await open("");

    type('"a"--');
    expect(await savedText(savedContents)).toBe('"a"--');

    cleanup();
    discardAllAutoSaves();
    setSettings({ "editor.smartQuotes": "true", "editor.smartDashes": "true" });
    const turnedOn = await open("");
    type('"b"--');
    expect(await savedText(turnedOn.savedContents)).toBe("“b”—");
  });

  it("青空記法のルビは、約物の補完の中でも効き、閉じは重ならない", async () => {
    const { savedContents } = await open("");

    type("「｜漢字《かん》」");

    await flush();
    const html = savedContents().at(-1)!;
    expect(html).toContain('data-base="漢字"');
    expect(html).toContain('data-annotation="かん"');
    expect(html.match(/」/g)).toHaveLength(1);
    expect(html.match(/「/g)).toHaveLength(1);
  });

  it("読めない本文の欄は、打鍵の変換を保存しない", async () => {
    const { onSave } = await open(JSON.stringify(UNREADABLE_DOC));

    type("「...");
    await flush();

    expect(currentEditor().isEditable).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
  });
});

describe("断片の読めない本文の守り", () => {
  beforeAll(installSnippetBodyReader);

  const raw = JSON.stringify(UNREADABLE_DOC);
  const stored = "<p>元の内容</p>";

  const expectReadOnly = () => {
    expect(currentEditor().isEditable).toBe(false);
    expect(screen.getByText(UNREADABLE_MESSAGE)).toBeInTheDocument();
  };

  /** 履歴は原文、コピーは原文から読んだ文字を使い、本文への挿入は止める。 */
  async function expectOriginalOnly(original: string, text: string) {
    fireEvent.click(screen.getByTestId("snippet-detail-history"));
    expect(h.openHistory).toHaveBeenLastCalledWith(
      "snippet",
      "snippet-1",
      original,
    );
    expect(screen.getByTestId("snippet-insert-at-cursor")).toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByTestId("snippet-insert-at-cursor"));
      fireEvent.click(screen.getByTestId("snippet-copy-button"));
    });
    expect(h.insertFromSnippet).not.toHaveBeenCalled();
    expect(copyWithAttribution).toHaveBeenLastCalledWith(text, "human");
  }

  it("初期の本文が読めなければ、保存も写しも出さず、原文だけを使う", async () => {
    const { onSave } = await open(raw);

    typeAtStart();
    await flush();

    expect(onSave).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
    expectReadOnly();
    await expectOriginalOnly(raw, "未来の版で書いた大事な本文");
  });

  it("打った直後に読めない写しが来ても、待ちの自動保存で本文を書かない", async () => {
    const { onSave } = await open(stored);
    typeAtStart();

    await send(UNREADABLE_DOC);
    await flush();

    expect(onSave).not.toHaveBeenCalled();
    expectReadOnly();
    expect(currentEditor().view.dom.closest("[hidden]")).not.toBeNull();
    // 落とした本文の下書きが、未保存の印として残らない。
    expect(useEditorSessionStore.getState().isDocumentDirty(KEY)).toBe(false);
    await expectOriginalOnly(stored, "元の内容");
  });

  it("読めない本文でも題名は保存でき、本文は書かない", async () => {
    const { onSave } = await open(raw);

    fireEvent.change(screen.getByTestId("snippet-detail-title"), {
      target: { value: "新しい題名" },
    });
    await flush();

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][1]).toEqual({ title: "新しい題名" });
  });

  it("再読込の本文が読めなければ読むだけにし、読める再読込で戻る", async () => {
    const { onSave } = await open("<p>元の内容</p>");
    const reload = async (content: string) => {
      h.getSnippet.mockClear();
      h.getSnippet.mockResolvedValue(snippet(content));
      act(() => {
        useExternalWriteStore.getState().bumpReloadNonce(KEY);
      });
      await settle();
      expect(h.getSnippet).toHaveBeenCalledTimes(1);
    };

    await reload(raw);
    typeAtStart();
    await flush();
    expect(onSave).not.toHaveBeenCalled();
    expectReadOnly();

    await reload("<p>読める本文</p>");
    expect(currentEditor().isEditable).toBe(true);
    expect(screen.queryByText(UNREADABLE_MESSAGE)).toBeNull();
    typeAtStart();
    await flush();
    expect(
      (onSave.mock.calls.at(-1)?.[1] as { content: string }).content,
    ).toContain("読める本文");
  });
});

describe("断片の JSON でない本文", () => {
  const reload = async (content: string) => {
    h.getSnippet.mockResolvedValue(snippet(content));
    act(() => {
      useExternalWriteStore.getState().bumpReloadNonce(KEY);
    });
    await settle();
  };

  const expectKept = async (savedContents: () => string[], html: string) => {
    typeAtStart();
    await flush();
    expect(savedContents().at(-1)).toContain(TYPED);
    expect(savedContents().at(-1)).toContain(html);
  };

  it.each(STRING_BODIES)(
    "初期の本文: $name は開いて打っても落ちない",
    async ({ raw, html }) => {
      const { savedContents } = await open(raw);

      await expectKept(savedContents, html);
    },
  );

  it.each(STRING_BODIES)(
    "再読込: $name は開いて打っても落ちない",
    async ({ raw, html }) => {
      const { savedContents } = await open("<p>元の内容</p>");

      await reload(raw);

      await expectKept(savedContents, html);
    },
  );
});

describe("断片の元に戻す", () => {
  it("打って Mod-z で戻り、Mod-y でやり直せて、別の中央の editor は動かない", async () => {
    const central = new Editor({
      extensions: getEditorExtensions(),
      content: rubyDoc("中央の本文"),
    });
    act(() => {
      central.commands.insertContentAt(1, "中");
    });
    const centralText = central.state.doc.textContent;
    const { savedContents } = await open("<p>元の内容</p>");
    act(() => {
      typeText(currentEditor(), TYPED);
    });
    // 保存した入力を戻した時は、戻した本文も保存される。
    await flush();

    act(() => pressHistoryKey(currentEditor(), "z"));
    await flush();
    expect(savedContents().at(-1)).toBe("<p>元の内容</p>");

    act(() => pressHistoryKey(currentEditor(), "y"));
    await flush();
    expect(savedContents().at(-1)).toContain(TYPED);
    expect(central.state.doc.textContent).toBe(centralText);
    central.destroy();
  });

  it.each([
    ["打ってから受ける", true],
    ["打たずに受ける", false],
  ])(
    "相手の写しを受けた後の Mod-z は、相手の本文を戻さない（%s）",
    async (_name, typed) => {
      const { savedContents } = await open("<p>元の内容</p>");
      if (typed) {
        act(() => {
          typeText(currentEditor(), TYPED);
        });
      }
      await send(rubyDoc("相手の本文"));
      const broadcastsBefore = broadcasts.length;

      act(() => pressHistoryKey(currentEditor(), "z"));
      await flush();

      expect(currentEditor().state.doc.textContent).toContain("相手の本文");
      expect(broadcasts).toHaveLength(broadcastsBefore);
      for (const value of savedContents().slice(-1)) {
        expect(value).toContain("相手の本文");
      }
    },
  );
});
