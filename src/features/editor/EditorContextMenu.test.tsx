// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { useRef } from "react";
import type { Editor } from "@tiptap/react";
import type { DocumentKey } from "@/features/editor/document/documentKey";
import { useCursorSettingsStore } from "@/features/editor/cursorSettingsStore";
import { recordLoadedPhaseBodySource } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  markEntryUnverified,
} from "@/features/codex/entryExclusion";
import {
  beginPhaseExclusion,
  clearPhaseUnverified,
  markPhaseUnverified,
} from "@/features/codex/phaseExclusion";

// vi.hoisted ensures these are available when vi.mock factories run
const {
  mockCodexCreate,
  mockCodexUpdate,
  mockRequestSelectEntry,
  mockShowPanel,
  mockSnippetCreate,
  mockToastSuccess,
  mockToastInfo,
  codexEntriesHolder,
} = vi.hoisted(() => ({
  mockCodexCreate: vi.fn(),
  mockCodexUpdate: vi.fn(),
  mockRequestSelectEntry: vi.fn(),
  mockShowPanel: vi.fn(),
  mockSnippetCreate: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastInfo: vi.fn(),
  codexEntriesHolder: { entries: [] as Array<Record<string, unknown>> },
}));

// useCodexStore must work as both a hook (selector fn) and have getState()
const { mockUseCodexStore } = vi.hoisted(() => {
  const codexState = {
    get entries() {
      return codexEntriesHolder.entries;
    },
    get create() {
      return mockCodexCreate;
    },
    get update() {
      return mockCodexUpdate;
    },
    get requestSelectEntry() {
      return mockRequestSelectEntry;
    },
  };
  const store = Object.assign(
    (sel: (s: typeof codexState) => unknown) => sel(codexState),
    { getState: () => codexState },
  );
  return { mockUseCodexStore: store };
});

vi.mock("sonner", () => ({
  toast: {
    success: mockToastSuccess,
    info: mockToastInfo,
  },
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: mockUseCodexStore,
}));

vi.mock("@/features/layout/layoutStore", () => ({
  useLayoutStore: {
    getState: () => ({ showPanel: mockShowPanel }),
  },
}));

vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: (
    sel: (s: {
      create: typeof mockSnippetCreate;
      entries: never[];
      loadEntries: () => Promise<void>;
      incrementUsageCount: () => Promise<void>;
    }) => unknown,
  ) =>
    sel({
      create: mockSnippetCreate,
      entries: [],
      loadEntries: async () => {},
      incrementUsageCount: async () => {},
    }),
}));

const getNode = vi.hoisted(() => vi.fn());
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("@/features/tree/store", () => ({
  useSceneStore: (sel: (s: { activeSceneId: string }) => unknown) =>
    sel({ activeSceneId: "scene-1" }),
}));

const { mockGetCodexEntry, mockGetPhase } = vi.hoisted(() => ({
  mockGetCodexEntry: vi.fn(),
  mockGetPhase: vi.fn(),
}));

vi.mock("@/features/codex/api", () => ({
  BUILTIN_CODEX_TYPES: ["character"],
  getCodexEntry: mockGetCodexEntry,
}));

vi.mock("@/features/codex/phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/codex/phaseApi")>()),
  getPhase: mockGetPhase,
}));

import { EditorContextMenu } from "./EditorContextMenu";

// 既定では一覧の行を返す。個別の試験は上書きする。
beforeEach(() => {
  mockGetCodexEntry.mockImplementation(async (_projectId: string, id: string) =>
    codexEntriesHolder.entries.find((entry) => entry.id === id),
  );
});

function makeEditor(text: string): Editor {
  // Minimal stub: enough for the menu to render and the disable-detector
  // to early-out as "no marks / no block attrs". The detector calls
  // `nodesBetween`, `resolve`, and `isActive`; making them no-ops keeps
  // the test focused on the codex-add behaviour without pulling in a
  // full ProseMirror state.
  return {
    state: {
      selection: { empty: false, from: 0, to: text.length },
      doc: {
        textBetween: () => text,
        nodesBetween: () => undefined,
        resolve: () => ({ marks: () => [] }),
        content: { size: text.length },
      },
    },
    isActive: () => false,
  } as unknown as Editor;
}

function setSemanticLinkPickerOpen(open: boolean) {
  useCursorSettingsStore.setState({ semanticLinkPickerOpen: open } as never);
}

function isSemanticLinkPickerOpen(): boolean {
  return (
    (
      useCursorSettingsStore.getState() as unknown as {
        semanticLinkPickerOpen?: boolean;
      }
    ).semanticLinkPickerOpen === true
  );
}

function Wrapper({
  editor,
  treeNodeId,
  documentKey,
  canEditCodexSemanticLink,
  onAddSticky,
}: {
  editor: Editor | null;
  treeNodeId?: string | null | false;
  documentKey?: DocumentKey | null;
  canEditCodexSemanticLink?: boolean;
  onAddSticky?: (
    clientX: number,
    clientY: number,
    target: EventTarget | null,
  ) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const semanticLinkProps =
    canEditCodexSemanticLink === undefined ? {} : { canEditCodexSemanticLink };
  return (
    <div ref={ref} data-testid="container">
      <EditorContextMenu
        editor={editor}
        treeNodeId={treeNodeId}
        documentKey={documentKey}
        containerRef={ref}
        onAddSticky={onAddSticky}
        {...semanticLinkProps}
      />
    </div>
  );
}

describe("EditorContextMenu - Codexに追加", () => {
  beforeEach(() => {
    mockCodexCreate.mockClear();
    mockCodexUpdate.mockClear();
    mockRequestSelectEntry.mockClear();
    mockShowPanel.mockClear();
    mockToastSuccess.mockClear();
    mockToastInfo.mockClear();
    codexEntriesHolder.entries = [];
    setSemanticLinkPickerOpen(false);
  });

  it.each(["許可", "失敗"])(
    "最新のメニューの設定を待ってクリック時に同期で処理する: %s",
    async (mode) => {
      const { useChatStore } = await import("@/features/chat/chatStore");
      useChatStore.setState({ pendingLookupText: "下書き" });
      let earlier!: () => void;
      let current!: () => void;
      getNode
        .mockReturnValueOnce(
          new Promise<void>((resolve) => {
            earlier = resolve;
          }),
        )
        .mockReturnValueOnce(
          new Promise<void>((resolve, reject) => {
            current = mode === "許可" ? resolve : () => reject(new Error());
          }),
        );
      render(<Wrapper editor={makeEditor("選択")} />);
      const open = () => fireEvent.contextMenu(screen.getByTestId("container"));
      const button = () => screen.getByText("チャットで調べる");
      open();
      expect(button()).toBeDisabled();
      expect(screen.getByText("コデックスに追加")).toBeEnabled();
      open();
      await act(async () => earlier());
      expect(button()).toBeDisabled();
      await act(async () => current());
      expect(button()).toBeEnabled();
      expect(mockToastInfo).not.toHaveBeenCalled();
      fireEvent.click(button());
      expect(useChatStore.getState().pendingLookupText).toBe(
        mode === "許可" ? "選択" : "下書き",
      );
      if (mode === "失敗")
        expect(mockToastInfo).toHaveBeenCalledWith(expect.any(String), {
          id: "inlineAi.noteHidden",
        });
    },
  );

  it("読込中に開いたメニューでは読込完了後も前の選択を渡せない", () => {
    const editor = makeEditor("選択");
    const view = render(<Wrapper editor={editor} treeNodeId={false} />);
    fireEvent.contextMenu(screen.getByTestId("container"));
    expect(screen.queryByText("チャットで調べる")).toBeNull();
    view.rerender(<Wrapper editor={editor} treeNodeId="new" />);
    expect(screen.queryByText("チャットで調べる")).toBeNull();
  });

  it("除外ノートの選択はチャットの入力に入れない", async () => {
    const { useChatStore } = await import("@/features/chat/chatStore");
    getNode.mockResolvedValueOnce({ nodeType: "note", contextMode: "hidden" });
    const before = useChatStore.getState().pendingLookupText;
    render(<Wrapper editor={makeEditor("選択")} />);
    fireEvent.contextMenu(screen.getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });
    const lookup = await screen.findByText("チャットで調べる");
    await waitFor(() => expect(lookup).toBeEnabled());
    fireEvent.click(lookup);
    await waitFor(() =>
      expect(mockToastInfo).toHaveBeenCalledWith(
        "「AI から除外」のノートは AI に送れません。AI を使う時は、ノートの「AI コンテキスト設定」を変えてください。",
        { id: "inlineAi.noteHidden" },
      ),
    );
    expect(mockShowPanel).not.toHaveBeenCalled();
    expect(useChatStore.getState().pendingLookupText).toBe(before);
  });

  it("Codex追加後にshowPanel('codex')とrequestSelectEntryを呼ぶ", async () => {
    const newEntry = { id: "entry-new-1" };
    mockCodexCreate.mockResolvedValue(newEntry);

    const editor = makeEditor("テスト選択テキスト");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 100,
      clientY: 100,
    });

    const btn = await screen.findByText("コデックスに追加");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(mockCodexCreate).toHaveBeenCalledWith({
        type: "character",
        name: "テスト選択テキスト",
        summary: "",
      });
      expect(mockShowPanel).toHaveBeenCalledWith("codex");
      expect(mockRequestSelectEntry).toHaveBeenCalledWith("entry-new-1");
    });
  });

  it("Codex追加が失敗（undefined返却）した場合はshowPanel/requestSelectEntryを呼ばない", async () => {
    mockCodexCreate.mockResolvedValue(undefined);

    const editor = makeEditor("テスト");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 100,
      clientY: 100,
    });

    const btn = await screen.findByText("コデックスに追加");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(mockCodexCreate).toHaveBeenCalled();
    });

    expect(mockShowPanel).not.toHaveBeenCalled();
    expect(mockRequestSelectEntry).not.toHaveBeenCalled();
  });

  it("DB-backed scene では選択範囲から semantic-link picker を開く", async () => {
    const editor = makeEditor("既存Codexへ結び付ける範囲");
    const { getByTestId } = render(
      <Wrapper editor={editor} canEditCodexSemanticLink />,
    );

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 100,
      clientY: 100,
    });
    fireEvent.click(await screen.findByTestId("context-semantic-link"));

    expect(isSemanticLinkPickerOpen()).toBe(true);
  });

  it.each([
    ["omitted", undefined],
    ["false", false],
  ] as const)(
    "semantic-link action is hidden when the capability is %s",
    async (_label, canEditCodexSemanticLink) => {
      const editor = makeEditor("選択範囲");
      const { getByTestId } = render(
        <Wrapper
          editor={editor}
          canEditCodexSemanticLink={canEditCodexSemanticLink}
        />,
      );

      fireEvent.contextMenu(getByTestId("container"), {
        clientX: 100,
        clientY: 100,
      });

      await screen.findByText("コデックスに追加");
      expect(
        screen.queryByTestId("context-semantic-link"),
      ).not.toBeInTheDocument();
      expect(isSemanticLinkPickerOpen()).toBe(false);
    },
  );
});

describe("EditorContextMenu - 付箋", () => {
  it("passes the right-click point and target to the sticky surface", async () => {
    const onAddSticky = vi.fn();
    const editor = makeEditor("");
    const { getByTestId } = render(
      <Wrapper editor={editor} onAddSticky={onAddSticky} />,
    );
    const container = getByTestId("container");

    fireEvent.contextMenu(container, { clientX: 140, clientY: 220 });
    fireEvent.click(await screen.findByText("付箋を追加"));

    expect(onAddSticky).toHaveBeenCalledWith(140, 220, container);
  });
});

describe("EditorContextMenu - 除外エイリアスとして登録", () => {
  beforeEach(() => {
    mockCodexCreate.mockClear();
    mockCodexUpdate.mockClear();
    mockRequestSelectEntry.mockClear();
    mockShowPanel.mockClear();
    mockToastSuccess.mockClear();
    mockToastInfo.mockClear();
    codexEntriesHolder.entries = [];
  });

  it("単一のCodexにマッチする選択時に登録項目が表示される", async () => {
    codexEntriesHolder.entries = [
      {
        id: "e-1",
        name: "リン",
        type: "character",
        aliases: "[]",
        excludedAliases: "[]",
      },
    ];

    const editor = makeEditor("リン");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });

    expect(
      await screen.findByText("「リン」の除外エイリアスに登録"),
    ).toBeTruthy();
  });

  it("複数のCodexにマッチする選択時は登録項目が表示されない", async () => {
    codexEntriesHolder.entries = [
      {
        id: "e-1",
        name: "リン",
        type: "character",
        aliases: "[]",
        excludedAliases: "[]",
      },
      {
        id: "e-2",
        name: "サト",
        type: "character",
        aliases: "[]",
        excludedAliases: "[]",
      },
    ];

    const editor = makeEditor("リンとサトが");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });

    // Add-to-codex always shows (canSetDisable), but our new item shouldn't.
    await screen.findByText("コデックスに追加");
    expect(screen.queryByText(/除外エイリアスに登録$/)).toBeNull();
  });

  it("クリックで update が選択テキストを追加した配列で呼ばれる", async () => {
    codexEntriesHolder.entries = [
      {
        id: "e-1",
        name: "リン",
        type: "character",
        aliases: "[]",
        excludedAliases: "[]",
        version: 1,
      },
    ];
    mockCodexUpdate.mockResolvedValue({ persisted: true, version: 2 });

    const editor = makeEditor("リン");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });

    const btn = await screen.findByText("「リン」の除外エイリアスに登録");
    fireEvent.click(btn);

    await waitFor(() => {
      expect(mockCodexUpdate).toHaveBeenCalledWith(
        "e-1",
        { excludedAliases: JSON.stringify(["リン"]) },
        { baseVersion: 1, baseRow: expect.objectContaining({ id: "e-1" }) },
      );
      expect(mockToastSuccess).toHaveBeenCalled();
    });
  });

  it("既に excludedAliases に含まれていれば matcher 側で除外され項目が出ない", async () => {
    codexEntriesHolder.entries = [
      {
        id: "e-1",
        name: "リン",
        type: "character",
        aliases: "[]",
        excludedAliases: JSON.stringify(["リン"]),
      },
    ];

    const editor = makeEditor("リン");
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });

    await screen.findByText("コデックスに追加");
    expect(screen.queryByText(/除外エイリアスに登録$/)).toBeNull();
  });

  it("200文字超の選択では項目が表示されない", async () => {
    codexEntriesHolder.entries = [
      {
        id: "e-1",
        name: "リン",
        type: "character",
        aliases: "[]",
        excludedAliases: "[]",
      },
    ];

    const longText = "リン" + "あ".repeat(250);
    const editor = makeEditor(longText);
    const { getByTestId } = render(<Wrapper editor={editor} />);

    fireEvent.contextMenu(getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });

    await screen.findByText("コデックスに追加");
    expect(screen.queryByText(/除外エイリアスに登録$/)).toBeNull();
  });
});

describe("EditorContextMenu - 設定資料の本文のチャット検索", () => {
  const entryDoc = { kind: "codex", id: "entry-1", phaseId: null } as const;
  const phaseDoc = {
    kind: "codex",
    id: "entry-1",
    phaseId: "phase-1",
  } as const;
  const visibleEntry = { id: "entry-1", contextMode: "mentioned" };
  const visiblePhase = {
    id: "phase-1",
    entryId: "entry-1",
    contextModeOverride: "always",
  };
  let useChatStore: (typeof import("@/features/chat/chatStore"))["useChatStore"];

  beforeEach(async () => {
    ({ useChatStore } = await import("@/features/chat/chatStore"));
    useChatStore.setState({ pendingLookupText: null });
    mockGetCodexEntry.mockReset();
    mockGetPhase.mockReset();
    mockShowPanel.mockClear();
    mockToastInfo.mockClear();
  });

  async function pressLookUpInChat() {
    fireEvent.contextMenu(screen.getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });
    fireEvent.click(await screen.findByText("チャットで調べる"));
  }

  async function flushAsync() {
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  }

  async function expectBlockedOnce(key: string) {
    await waitFor(() => expect(mockToastInfo).toHaveBeenCalledTimes(1));
    expect(mockToastInfo).toHaveBeenCalledWith(expect.any(String), {
      id: key,
    });
    await flushAsync();
    expect(mockToastInfo).toHaveBeenCalledTimes(1);
    expect(mockShowPanel).not.toHaveBeenCalled();
    expect(useChatStore.getState().pendingLookupText).toBeNull();
  }

  it("項目の本文が AI に見せる設定なら、選んだ文をチャットの入力に入れる", async () => {
    mockGetCodexEntry.mockResolvedValue(visibleEntry);
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={entryDoc}
      />,
    );
    await pressLookUpInChat();
    await waitFor(() =>
      expect(useChatStore.getState().pendingLookupText).toBe("選択"),
    );
    expect(mockShowPanel).toHaveBeenCalledWith("chat");
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  it("段階の本文が AI に見せる設定なら、選んだ文をチャットの入力に入れる", async () => {
    mockGetCodexEntry.mockResolvedValue(visibleEntry);
    mockGetPhase.mockResolvedValue(visiblePhase);
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={phaseDoc}
      />,
    );
    await pressLookUpInChat();
    await waitFor(() =>
      expect(useChatStore.getState().pendingLookupText).toBe("選択"),
    );
    expect(mockShowPanel).toHaveBeenCalledWith("chat");
  });

  it("項目の本文が AI から除外されていれば、入力欄に入れず知らせを 1 回出す", async () => {
    mockGetCodexEntry.mockResolvedValue({
      ...visibleEntry,
      contextMode: "hidden",
    });
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={entryDoc}
      />,
    );
    await pressLookUpInChat();
    await expectBlockedOnce("inlineAi.entryBodyHidden");
  });

  it("段階が hidden なら、入力欄に入れず知らせを 1 回出す", async () => {
    mockGetCodexEntry.mockResolvedValue(visibleEntry);
    mockGetPhase.mockResolvedValue({
      ...visiblePhase,
      contextModeOverride: "hidden",
    });
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={phaseDoc}
      />,
    );
    await pressLookUpInChat();
    await expectBlockedOnce("inlineAi.phaseBodyHidden");
  });

  it("項目と段階が両方 hidden でも、知らせは 1 回だけ出し、段階の行は読まない", async () => {
    mockGetCodexEntry.mockResolvedValue({
      ...visibleEntry,
      contextMode: "hidden",
    });
    mockGetPhase.mockResolvedValue({
      ...visiblePhase,
      contextModeOverride: "hidden",
    });
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={phaseDoc}
      />,
    );
    await pressLookUpInChat();
    await expectBlockedOnce("inlineAi.entryBodyHidden");
    expect(mockGetPhase).not.toHaveBeenCalled();
  });

  it("項目の AI 露出の値が不明なら、入力欄に入れず知らせを 1 回出す", async () => {
    mockGetCodexEntry.mockResolvedValue({
      ...visibleEntry,
      contextMode: "unknown-mode",
    });
    render(
      <Wrapper
        editor={makeEditor("選択")}
        treeNodeId={null}
        documentKey={entryDoc}
      />,
    );
    await pressLookUpInChat();
    await expectBlockedOnce("inlineAi.entryBodyHidden");
  });

  it.each([
    [
      "項目の行を読めない",
      () => mockGetCodexEntry.mockRejectedValue(new Error("read failed")),
      entryDoc,
      "inlineAi.entryVisibilityUnavailable",
    ],
    [
      "項目の行がない",
      () => mockGetCodexEntry.mockResolvedValue(undefined),
      entryDoc,
      "inlineAi.entryVisibilityUnavailable",
    ],
    [
      "段階の行を読めない",
      () => {
        mockGetCodexEntry.mockResolvedValue(visibleEntry);
        mockGetPhase.mockRejectedValue(new Error("read failed"));
      },
      phaseDoc,
      "inlineAi.phaseVisibilityUnavailable",
    ],
  ])(
    "%s なら、入力欄に入れず知らせを 1 回出す",
    async (_name, setup, documentKey, key) => {
      setup();
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={documentKey}
        />,
      );
      await pressLookUpInChat();
      await expectBlockedOnce(key);
    },
  );

  it("読み直しの最中に文書が替わったら、選んだ文は入力欄に入れない", async () => {
    let finishRead!: (entry: unknown) => void;
    mockGetCodexEntry.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      }),
    );
    const editor = makeEditor("選択");
    const view = render(
      <Wrapper editor={editor} treeNodeId={null} documentKey={entryDoc} />,
    );
    await pressLookUpInChat();
    view.rerender(
      <Wrapper
        editor={editor}
        treeNodeId={null}
        documentKey={{ kind: "codex", id: "entry-2", phaseId: null }}
      />,
    );
    await act(async () => finishRead(visibleEntry));
    await flushAsync();
    expect(useChatStore.getState().pendingLookupText).toBeNull();
    expect(mockShowPanel).not.toHaveBeenCalled();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  it("メニューを開いたまま設定資料が替わったら、開いているメニューと前の選択を捨てる", async () => {
    const editor = makeEditor("選択");
    const view = render(
      <Wrapper editor={editor} treeNodeId={null} documentKey={entryDoc} />,
    );
    fireEvent.contextMenu(screen.getByTestId("container"), {
      clientX: 50,
      clientY: 50,
    });
    await screen.findByText("チャットで調べる");
    view.rerender(
      <Wrapper
        editor={editor}
        treeNodeId={null}
        documentKey={{ kind: "codex", id: "entry-2", phaseId: null }}
      />,
    );
    expect(screen.queryByText("チャットで調べる")).toBeNull();
    await flushAsync();
    expect(useChatStore.getState().pendingLookupText).toBeNull();
    expect(mockShowPanel).not.toHaveBeenCalled();
  });

  // 判定は押した時と読み直した後の 2 回にあり、それぞれを単独で固定する。保存の状態は
  // module に持つので、各試験は後始末を必ず行う。
  type Flag = { name: string; on: (id: string) => () => void };
  const entryFlags: Flag[] = [
    { name: "保存中", on: (id) => beginEntryExclusion(id) },
    {
      name: "読み直し未確認",
      on: (id) => {
        markEntryUnverified(id);
        return () => clearEntryUnverified(id);
      },
    },
  ];
  const phaseFlags: Flag[] = [
    { name: "保存中", on: (id) => beginPhaseExclusion(id) },
    {
      name: "読み直し未確認",
      on: (id) => {
        markPhaseUnverified(id);
        return () => clearPhaseUnverified(id);
      },
    },
  ];

  describe("保存の最中や読み直しを確認できていない設定資料は、入力欄に入れない", () => {
    function renderWith(documentKey: DocumentKey) {
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={documentKey}
        />,
      );
    }

    describe("項目", () => {
      it.each(entryFlags)(
        "押した時に$nameで、読み直しの間に外れても入れない",
        async (flag) => {
          const hold: { off?: () => void } = { off: flag.on(entryDoc.id) };
          mockGetCodexEntry.mockImplementation(async () => {
            hold.off?.();
            hold.off = undefined;
            return visibleEntry;
          });
          try {
            renderWith(entryDoc);
            await pressLookUpInChat();
            await expectBlockedOnce("inlineAi.entryVisibilityUnavailable");
          } finally {
            hold.off?.();
          }
        },
      );

      it.each(entryFlags)(
        "押した時に外れていて、読み直しの間に$nameになっても入れない",
        async (flag) => {
          const hold: { off?: () => void } = {};
          mockGetCodexEntry.mockImplementation(async () => {
            hold.off = flag.on(entryDoc.id);
            return visibleEntry;
          });
          try {
            renderWith(entryDoc);
            await pressLookUpInChat();
            await expectBlockedOnce("inlineAi.entryVisibilityUnavailable");
          } finally {
            hold.off?.();
          }
        },
      );

      it("読み直しの間に保存が始まって終わっても、入れない", async () => {
        mockGetCodexEntry.mockImplementation(async () => {
          beginEntryExclusion(entryDoc.id)();
          return visibleEntry;
        });
        renderWith(entryDoc);
        await pressLookUpInChat();
        await expectBlockedOnce("inlineAi.entryVisibilityUnavailable");
      });
    });

    describe("段階", () => {
      it.each(phaseFlags)(
        "押した時に$nameで、読み直しの間に外れても入れない",
        async (flag) => {
          const hold: { off?: () => void } = { off: flag.on(phaseDoc.phaseId) };
          mockGetCodexEntry.mockResolvedValue(visibleEntry);
          mockGetPhase.mockImplementation(async () => {
            hold.off?.();
            hold.off = undefined;
            return visiblePhase;
          });
          try {
            renderWith(phaseDoc);
            await pressLookUpInChat();
            await expectBlockedOnce("inlineAi.phaseVisibilityUnavailable");
          } finally {
            hold.off?.();
          }
        },
      );

      it.each(phaseFlags)(
        "押した時に外れていて、読み直しの間に$nameになっても入れない",
        async (flag) => {
          const hold: { off?: () => void } = {};
          mockGetCodexEntry.mockResolvedValue(visibleEntry);
          mockGetPhase.mockImplementation(async () => {
            hold.off = flag.on(phaseDoc.phaseId);
            return visiblePhase;
          });
          try {
            renderWith(phaseDoc);
            await pressLookUpInChat();
            await expectBlockedOnce("inlineAi.phaseVisibilityUnavailable");
          } finally {
            hold.off?.();
          }
        },
      );

      it("読み直しの間に保存が始まって終わっても、入れない", async () => {
        mockGetCodexEntry.mockResolvedValue(visibleEntry);
        mockGetPhase.mockImplementation(async () => {
          beginPhaseExclusion(phaseDoc.phaseId)();
          return visiblePhase;
        });
        renderWith(phaseDoc);
        await pressLookUpInChat();
        await expectBlockedOnce("inlineAi.phaseVisibilityUnavailable");
      });
    });
  });

  describe("本文を継ぐ段階の継ぎ元", () => {
    let usePhaseStore: (typeof import("@/features/codex/phaseStore"))["usePhaseStore"];
    // 継ぎ元 phase-0 の保存済みの行を、押した時に読み直す。出所の記録は文書の鍵の
    // 同一性で引くので、試験ごとに新しい鍵を作る。
    const inheritingDoc = () =>
      ({ kind: "codex", id: "entry-1", phaseId: "phase-1" }) as const;

    beforeEach(async () => {
      ({ usePhaseStore } = await import("@/features/codex/phaseStore"));
      usePhaseStore.setState({
        phasesByEntry: {
          "entry-1": [
            {
              id: "phase-1",
              entryId: "entry-1",
              anchorNodeId: "b",
              label: "段階",
              contentOverride: null,
              contextModeOverride: "always",
            } as never,
          ],
        },
      });
    });

    afterEach(() => {
      usePhaseStore.setState(usePhaseStore.getInitialState());
    });

    it("継ぎ元の段階が非表示なら、入力欄に入れず知らせを 1 回出す", async () => {
      const doc = inheritingDoc();
      recordLoadedPhaseBodySource(doc, "phase-0");
      mockGetCodexEntry.mockResolvedValue(visibleEntry);
      mockGetPhase.mockImplementation(async (id: string) =>
        id === "phase-0"
          ? { id, entryId: "entry-1", contextModeOverride: "hidden" }
          : { id, entryId: "entry-1", contextModeOverride: "always" },
      );
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={doc}
        />,
      );
      await pressLookUpInChat();
      await expectBlockedOnce("inlineAi.phaseBodyInheritedHidden");
    });

    it("継ぎ元の段階を読めないなら、入力欄に入れず知らせを 1 回出す", async () => {
      const doc = inheritingDoc();
      recordLoadedPhaseBodySource(doc, "phase-0");
      mockGetCodexEntry.mockResolvedValue(visibleEntry);
      mockGetPhase.mockImplementation(async (id: string) => {
        if (id === "phase-0") throw new Error("read failed");
        return { id, entryId: "entry-1", contextModeOverride: "always" };
      });
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={doc}
        />,
      );
      await pressLookUpInChat();
      await expectBlockedOnce("inlineAi.phaseBodyInheritedHidden");
    });

    it("継ぎ元の段階が可視なら、選んだ文をチャットの入力に入れる", async () => {
      const doc = inheritingDoc();
      recordLoadedPhaseBodySource(doc, "phase-0");
      mockGetCodexEntry.mockResolvedValue(visibleEntry);
      mockGetPhase.mockImplementation(async (id: string) => ({
        id,
        entryId: "entry-1",
        contextModeOverride: "always",
      }));
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={doc}
        />,
      );
      await pressLookUpInChat();
      await waitFor(() =>
        expect(useChatStore.getState().pendingLookupText).toBe("選択"),
      );
      expect(mockShowPanel).toHaveBeenCalledWith("chat");
      expect(mockToastInfo).not.toHaveBeenCalled();
    });

    it.each(phaseFlags)(
      "継ぎ元の段階が押した時に$nameで、読み直しの間に外れても入れない",
      async (flag) => {
        const doc = inheritingDoc();
        recordLoadedPhaseBodySource(doc, "phase-0");
        const hold: { off?: () => void } = { off: flag.on("phase-0") };
        mockGetCodexEntry.mockResolvedValue(visibleEntry);
        mockGetPhase.mockImplementation(async (id: string) => {
          if (id === "phase-0") {
            hold.off?.();
            hold.off = undefined;
          }
          return { id, entryId: "entry-1", contextModeOverride: "always" };
        });
        try {
          render(
            <Wrapper
              editor={makeEditor("選択")}
              treeNodeId={null}
              documentKey={doc}
            />,
          );
          await pressLookUpInChat();
          await expectBlockedOnce("inlineAi.phaseBodyInheritedHidden");
        } finally {
          hold.off?.();
        }
      },
    );

    it.each(phaseFlags)(
      "押した時に外れていて、継ぎ元の段階の読み直しの間に$nameになっても入れない",
      async (flag) => {
        const doc = inheritingDoc();
        recordLoadedPhaseBodySource(doc, "phase-0");
        const hold: { off?: () => void } = {};
        mockGetCodexEntry.mockResolvedValue(visibleEntry);
        mockGetPhase.mockImplementation(async (id: string) => {
          if (id === "phase-0") hold.off = flag.on("phase-0");
          return { id, entryId: "entry-1", contextModeOverride: "always" };
        });
        try {
          render(
            <Wrapper
              editor={makeEditor("選択")}
              treeNodeId={null}
              documentKey={doc}
            />,
          );
          await pressLookUpInChat();
          await expectBlockedOnce("inlineAi.phaseBodyInheritedHidden");
        } finally {
          hold.off?.();
        }
      },
    );

    it("継ぎ元の段階の読み直しの間に保存が始まって終わっても、入れない", async () => {
      const doc = inheritingDoc();
      recordLoadedPhaseBodySource(doc, "phase-0");
      mockGetCodexEntry.mockResolvedValue(visibleEntry);
      mockGetPhase.mockImplementation(async (id: string) => {
        if (id === "phase-0") beginPhaseExclusion("phase-0")();
        return { id, entryId: "entry-1", contextModeOverride: "always" };
      });
      render(
        <Wrapper
          editor={makeEditor("選択")}
          treeNodeId={null}
          documentKey={doc}
        />,
      );
      await pressLookUpInChat();
      await expectBlockedOnce("inlineAi.phaseBodyInheritedHidden");
    });
  });
});
