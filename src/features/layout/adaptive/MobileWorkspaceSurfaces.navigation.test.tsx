// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { flushSync } from "react-dom";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useChatStore } from "@/features/chat/chatStore";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { awaitPendingAuthoritativeMutations } from "@/features/concurrency/mutationAuthority";
import { useCodexStore } from "@/features/codex/codexStore";
import { CodexVersionConflictError } from "@/features/codex/occ";
import { attachWrittenVersion } from "@/features/codex/writtenVersion";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useTabStore } from "@/features/editor/tabStore";
import { useSemanticNavStore } from "@/features/semantic-search/semanticNavStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import i18n from "@/lib/i18n";
import { installBrowserMock } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { AdaptiveWorkspaceShell } from "./AdaptiveWorkspaceShell";
import { ConnectedMobileWorkspaceSurface } from "./MobileWorkspaceSurfaces";
import { useCompactNavigationStore } from "./compactNavigationStore";
import { CONFIRMED_IN_EXISTING_DIALOG } from "@/features/tree/deleteConfirmGate";

const selectResult = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const getCodexEntry = vi.hoisted(() => vi.fn());
const updateCodexEntry = vi.hoisted(() => vi.fn());
const originalCreateNode = useTreeStore.getState().createNode;
const originalDeleteNodes = useTreeStore.getState().deleteNodes;
const originalMoveNode = useTreeStore.getState().moveNode;
const originalSaveTypeAndSummary = useCodexStore.getState().saveTypeAndSummary;
const searchResult = vi.hoisted(
  (): {
    id: string;
    kind:
      | "lexical-scene"
      | "lexical-codex"
      | "lexical-snippet"
      | "semantic-chunk";
  } => ({
    id: "lexical-scene:scene-1",
    kind: "lexical-scene",
  }),
);

vi.mock("sonner", () => ({
  toast: {
    info: toastInfo,
    error: toastError,
    success: vi.fn(),
  },
}));

vi.mock("@/features/codex/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/codex/api")>();
  return { ...actual, getCodexEntry, updateCodexEntry };
});

vi.mock("@/features/commandCenter/CommandCenterResultsPanel", () => ({
  CommandCenterResultsPanel: ({
    onItemSelect,
  }: {
    onItemSelect?: (item: {
      id: string;
      kind:
        | "lexical-scene"
        | "lexical-codex"
        | "lexical-snippet"
        | "semantic-chunk";
      title: string;
      subtitle: string;
      onSelect: () => void;
    }) => boolean | void;
  }) => {
    const item = {
      ...searchResult,
      title: "Search result",
      subtitle: "Result excerpt",
      onSelect: selectResult,
    };
    return (
      <button
        type="button"
        role="option"
        aria-selected="false"
        onClick={() => {
          if (onItemSelect?.(item) !== true) {
            item.onSelect();
          }
        }}
      >
        Search result
      </button>
    );
  },
}));

// 削除の確認は件数を数えてから開く。1 回目の数え上げは BrowserMock の読込みと DB の
// 作成を含み、混んだ機械では確認を待つ上限を超えるので、先に済ませる。
// IPC の 10 秒の上限にかからないように、mock はここで直接作って差し込む
// （指定は lib/tauri が試験で遅延生成する時と同じ）。
beforeAll(async () => {
  const { createBrowserMock } = await import("@/lib/browser-mock");
  installBrowserMock(
    await createBrowserMock({ allowProtectedWriterTestFixtures: true }),
  );
}, 120_000);

beforeEach(async () => {
  await i18n.changeLanguage("ja");
  getCodexEntry.mockReset();
  getCodexEntry.mockResolvedValue(undefined);
  useCompactNavigationStore.getState().reset();
  useCompactNavigationStore.getState().openSurface("search");
  useTreeStore.setState({
    createNode: originalCreateNode,
    deleteNodes: originalDeleteNodes,
    moveNode: originalMoveNode,
    activeSceneId: "scene-0",
    nodes: [
      { id: "scene-0", nodeType: "scene", title: "Zero" },
      { id: "scene-1", nodeType: "scene", title: "One" },
    ],
  } as never);
  useTabStore.setState({
    tabs: [{ nodeId: "scene-0", contentType: "scene", isPreview: false }],
    activeTabId: "scene-0",
    secondaryTabs: [],
    secondaryActiveTabId: null,
    secondaryGroupOpen: false,
    activeGroupIndex: 0,
  } as never);
  useEditorSessionStore.getState().resetForProject();
  useInlineAiStore.getState().reset();
  useExternalWriteStore.getState().clear();
  useSemanticNavStore.setState({ pendingJump: null });
  useCodexStore.setState({
    entries: [],
    pendingEntryId: null,
    selectedEntry: null,
    filterType: null,
    saveTypeAndSummary: originalSaveTypeAndSummary,
    ensureEntriesLoaded: vi.fn().mockResolvedValue(undefined),
  } as never);
  useProjectStore.setState({ currentProjectId: "project-mobile" } as never);
  useChatStore.setState({
    activeSceneId: "scene-0",
    chatScope: "scene",
    agentMode: false,
    isStreaming: false,
    messages: [],
  } as never);
});

afterEach(() => {
  cleanup();
  selectResult.mockReset();
  toastInfo.mockReset();
  toastError.mockReset();
  getCodexEntry.mockReset();
  searchResult.id = "lexical-scene:scene-1";
  searchResult.kind = "lexical-scene";
  useInlineAiStore.getState().reset();
  useExternalWriteStore.getState().clear();
  useCompactNavigationStore.getState().reset();
});

// 件数を数える部品は最初に使う時に読み込む。その時間を、確認を待つ時間に入れない。
beforeAll(async () => {
  await import("@/features/tree/deleteRevealCount");
}, 60_000);

describe("ConnectedMobileWorkspaceSurface", () => {
  it("keeps the phone projection unchanged when scene creation fails", async () => {
    const createNode = vi.fn().mockRejectedValue(new Error("create failed"));
    useCompactNavigationStore.getState().openSurface("scenes");
    useTreeStore.setState({
      createNode,
      nodes: [
        {
          id: "scene-0",
          nodeType: "scene",
          title: "Zero",
          parentId: null,
          sortOrder: "a0",
        },
      ],
    } as never);
    const tabsBefore = useTabStore.getState().tabs;
    const secondaryTabsBefore = useTabStore.getState().secondaryTabs;

    render(
      <ConnectedMobileWorkspaceSurface
        surface="scenes"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "追加" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "シーンを追加" }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        "操作を完了できませんでした。もう一度お試しください。",
      ),
    );
    expect(useTreeStore.getState().activeSceneId).toBe("scene-0");
    expect(useChatStore.getState().activeSceneId).toBe("scene-0");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("scenes");
    expect(useTabStore.getState().tabs).toBe(tabsBefore);
    expect(useTabStore.getState().secondaryTabs).toBe(secondaryTabsBefore);
  });

  it("reports rejected move and delete actions without unhandled promises", async () => {
    const moveNode = vi.fn().mockRejectedValue(new Error("move failed"));
    const deleteNodes = vi.fn().mockRejectedValue(new Error("delete failed"));
    useCompactNavigationStore.getState().openSurface("scenes");
    useTreeStore.setState({
      moveNode,
      deleteNodes,
      nodes: [
        {
          id: "scene-0",
          nodeType: "scene",
          title: "Zero",
          parentId: null,
          sortOrder: "a0",
        },
        {
          id: "scene-1",
          nodeType: "scene",
          title: "One",
          parentId: null,
          sortOrder: "a1",
        },
      ],
    } as never);

    render(
      <ConnectedMobileWorkspaceSurface
        surface="scenes"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Oneの操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "上へ移動" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(moveNode).toHaveBeenCalledWith("scene-1", null, null);

    fireEvent.click(screen.getByRole("button", { name: "Oneの操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "削除" }));
    // 件数を数えてから確認が開く。
    fireEvent.click(
      await screen.findByRole(
        "button",
        { name: "削除する" },
        { timeout: 10_000 },
      ),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(deleteNodes).toHaveBeenCalledWith(
      ["scene-1"],
      expect.objectContaining({ confirmed: CONFIRMED_IN_EXISTING_DIALOG }),
    );
  }, 60_000);

  it("creates a phone scene with history but without desktop rename/reveal intent", async () => {
    const createNode = vi.fn().mockResolvedValue({
      id: "scene-new",
      nodeType: "scene",
      parentId: null,
    });
    const tabsBefore = useTabStore.getState().tabs;
    useTreeStore.setState({
      createNode,
      nodes: [
        {
          id: "scene-0",
          nodeType: "scene",
          title: "Zero",
          parentId: null,
          sortOrder: "a0",
        },
        {
          id: "scene-1",
          nodeType: "scene",
          title: "One",
          parentId: null,
          sortOrder: "a1",
        },
      ],
    } as never);

    render(
      <ConnectedMobileWorkspaceSurface
        surface="scenes"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "追加" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "シーンを追加" }));

    expect(createNode).toHaveBeenCalledWith({
      nodeType: "scene",
      parentId: null,
      afterId: "scene-0",
      interaction: "mobile",
    });
    await waitFor(() =>
      expect(useTreeStore.getState().activeSceneId).toBe("scene-new"),
    );
    expect(useCompactNavigationStore.getState().activeSurface).toBe("editor");
    expect(useTabStore.getState().tabs).toBe(tabsBefore);
  });

  it("opens a scene directly without adding or replacing desktop tabs", async () => {
    useTabStore.setState({
      secondaryTabs: [
        { nodeId: "scene-1", contentType: "scene", isPreview: false },
      ],
      secondaryActiveTabId: "scene-1",
      secondaryGroupOpen: true,
      activeGroupIndex: 0,
    } as never);
    const tabsBefore = useTabStore.getState().tabs;
    const secondaryTabsBefore = useTabStore.getState().secondaryTabs;
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    expect(selectResult).not.toHaveBeenCalled();
    expect(useTreeStore.getState().activeSceneId).toBe("scene-1");
    expect(useChatStore.getState().activeSceneId).toBe("scene-1");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("editor");
    expect(useEditorSessionStore.getState().focusRequests).toEqual({
      0: false,
      1: true,
    });
    expect(useTabStore.getState().tabs).toBe(tabsBefore);
    expect(useTabStore.getState().secondaryTabs).toBe(secondaryTabsBefore);
    expect(useTabStore.getState().activeGroupIndex).toBe(0);
  });

  it("keeps Tree and Chat authority unchanged when the active editor has an external conflict", async () => {
    useExternalWriteStore.getState().pushConflict({
      documentKey: { kind: "tree", id: "scene-0", storage: "database" },
      sceneId: "scene-0",
      domain: "scene",
      opType: "update",
      entityId: "scene-0",
    });

    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    expect(useTreeStore.getState().activeSceneId).toBe("scene-0");
    expect(useChatStore.getState().activeSceneId).toBe("scene-0");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("search");
    expect(useEditorSessionStore.getState().focusRequests).toEqual({
      0: false,
      1: false,
    });
  });

  it("routes Codex hits to Codex and leaves unsupported snippets in Search", async () => {
    getCodexEntry.mockReturnValue(new Promise(() => undefined));
    const tabsBefore = useTabStore.getState().tabs;
    searchResult.id = "lexical-codex:codex-1";
    searchResult.kind = "lexical-codex";
    const { rerender } = render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );
    expect(useCodexStore.getState().pendingEntryId).toBe("codex-1");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("codex");
    expect(useTabStore.getState().tabs).toBe(tabsBefore);

    useCompactNavigationStore.getState().openSurface("search");
    useCodexStore.setState({ pendingEntryId: null });
    searchResult.id = "lexical-snippet:snippet-1";
    searchResult.kind = "lexical-snippet";
    rerender(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );
    expect(toastInfo).toHaveBeenCalledOnce();
    expect(useCompactNavigationStore.getState().activeSurface).toBe("search");
    expect(useTabStore.getState().tabs).toBe(tabsBefore);
    expect(selectResult).not.toHaveBeenCalled();
  });

  it("does not let a late Codex search fetch replace a newer phone selection", async () => {
    let resolveSearch: ((entry: Record<string, unknown>) => void) | undefined;
    getCodexEntry.mockReturnValue(
      new Promise((resolve) => {
        resolveSearch = resolve;
      }),
    );
    const newerEntry = {
      id: "codex-newer",
      projectId: "project-mobile",
      type: "character",
      name: "新しい選択",
    };
    useCodexStore.setState({ entries: [newerEntry] } as never);
    searchResult.id = "lexical-codex:codex-late";
    searchResult.kind = "lexical-codex";
    const { rerender } = render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );
    rerender(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByText("新しい選択"));
    expect(useCodexStore.getState().pendingEntryId).toBeNull();
    expect(useCodexStore.getState().selectedEntry?.id).toBe("codex-newer");

    await act(async () => {
      resolveSearch?.({
        id: "codex-late",
        projectId: "project-mobile",
        type: "location",
        name: "遅い結果",
      });
      await Promise.resolve();
    });
    expect(useCodexStore.getState().selectedEntry?.id).toBe("codex-newer");
  });

  it("does not clear a newer Codex selection when an older fetch rejects", async () => {
    let rejectSearch: ((error: Error) => void) | undefined;
    getCodexEntry.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectSearch = reject;
      }),
    );
    const newerEntry = {
      id: "codex-newer",
      projectId: "project-mobile",
      type: "character",
      name: "新しい選択",
    };
    useCodexStore.setState({ entries: [newerEntry] } as never);
    searchResult.id = "lexical-codex:codex-late";
    searchResult.kind = "lexical-codex";
    const { rerender } = render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );
    rerender(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByText("新しい選択"));

    await act(async () => {
      rejectSearch?.(new Error("late failure"));
      await Promise.resolve();
    });

    expect(useCodexStore.getState().pendingEntryId).toBeNull();
    expect(useCodexStore.getState().selectedEntry?.id).toBe("codex-newer");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("opens a filtered-out Codex hit by id and renders its phone detail", async () => {
    const filteredEntry = {
      id: "codex-filtered",
      projectId: "project-mobile",
      type: "character",
      name: "葵",
      summary: "主人公",
    };
    getCodexEntry.mockResolvedValue(filteredEntry);
    useCodexStore.setState({
      entries: [],
      filterType: "location",
      ensureEntriesLoaded: vi.fn().mockResolvedValue(undefined),
    } as never);
    searchResult.id = "lexical-codex:codex-filtered";
    searchResult.kind = "lexical-codex";
    const { rerender } = render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );
    await waitFor(() =>
      expect(useCodexStore.getState().selectedEntry?.id).toBe("codex-filtered"),
    );
    expect(useCodexStore.getState().pendingEntryId).toBeNull();

    rerender(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={vi.fn()}
      />,
    );
    expect(
      await screen.findByRole("heading", { name: "葵" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "要約" })).toHaveValue("主人公");
  });

  it("persists phone Codex type and summary edits atomically through the canonical store path", async () => {
    const edits = { type: "location", summary: "新しい要約" };
    const saveTypeAndSummary = vi.fn().mockResolvedValue({
      status: "saved",
      seen: { ...edits, version: 4 },
    });
    const entry = {
      id: "codex-edit",
      version: 3,
      projectId: "project-mobile",
      type: "character",
      name: "葵",
      summary: "主人公",
    };
    useCodexStore.setState({
      entries: [entry],
      selectedEntry: entry,
      types: [
        { slug: "character", label: "キャラクター" },
        { slug: "location", label: "場所" },
      ],
      saveTypeAndSummary,
    } as never);

    render(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={() => {}}
      />,
    );

    fireEvent.change(screen.getByRole("combobox", { name: "種別" }), {
      target: { value: "location" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "要約" }), {
      target: { value: "新しい要約" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(saveTypeAndSummary).toHaveBeenCalledWith(
        "codex-edit",
        edits,
        { version: 3, type: "character", summary: "主人公" },
        false,
      );
    });
    expect(getCodexEntry).not.toHaveBeenCalled();
  });

  it("編集中に概要の null が空文字になれば新版で書き、行が返らなければ欄に失敗を伝える", async () => {
    const seen = { type: "character", summary: null, version: 3 };
    const latest = { ...seen, summary: "", version: 7 };
    const entry = { ...seen, id: "codex-edit", name: "葵" };
    const saveTypeAndSummary = vi.fn(originalSaveTypeAndSummary);
    useCodexStore.setState({
      entries: [entry],
      selectedEntry: entry,
      saveTypeAndSummary,
    } as never);
    render(
      <ConnectedMobileWorkspaceSurface
        surface="codex"
        onOpenSettings={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("textbox", { name: "要約" }), {
      target: { value: " 新しい要約 " },
    });
    act(() => {
      useCodexStore.setState({ entries: [{ ...entry, ...latest }] } as never);
    });
    updateCodexEntry.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    const edits = { summary: " 新しい要約 " };
    expect(updateCodexEntry).toHaveBeenCalledWith(
      "project-mobile",
      entry.id,
      edits,
      { baseVersion: latest.version, preexistingDraft: true },
    );
    expect(saveTypeAndSummary).toHaveBeenCalledWith(
      entry.id,
      edits,
      latest,
      false,
    );
  });

  describe("狭い画面の Codex の版競合", () => {
    const keep = "編集中の内容を保持";
    const reload = "DB から再読み込み";
    const initial = {
      id: "phone-entry",
      projectId: "project-mobile",
      name: "葵",
      version: 1,
      type: "custom",
      summary: "元の要約",
    };
    const other = { ...initial, id: "other", name: "港", summary: "別の要約" };
    let row: typeof initial;
    const button = (name: string) => screen.getByRole("button", { name });
    const summary = () => screen.getByRole("textbox", { name: "要約" });
    const edit = (value: string) =>
      fireEvent.change(summary(), { target: { value } });
    const click = (name: string) =>
      act(async () => {
        fireEvent.click(button(name));
      });
    const writeVersions = () =>
      updateCodexEntry.mock.calls.map((call) => call[3].baseVersion);
    const expectRead = () =>
      expect(getCodexEntry).toHaveBeenCalledExactlyOnceWith(
        initial.projectId,
        initial.id,
      );
    function gate() {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }
    let read: ReturnType<typeof gate>;
    let write: ReturnType<typeof gate>;

    beforeEach(() => {
      useGlobalHistoryStore.getState().clear();
      row = initial;
      read = gate();
      write = gate();
      getCodexEntry.mockImplementation(async () => {
        await read.promise;
        return row;
      });
      updateCodexEntry
        .mockReset()
        .mockImplementation(async (_, id, patch, opts) => {
          await write.promise;
          if (opts.baseVersion !== row.version)
            throw new CodexVersionConflictError(id);
          row = { ...row, ...patch, version: row.version + 1 };
          const __writeReceipt = {
            changeEventUid: `change-${row.version}`,
            maintenanceTransactionId: `transaction-${row.version}`,
            undoJournalId: `undo-${row.version}`,
          };
          return attachWrittenVersion({ ...row, __writeReceipt }, row.version);
        });
      useCodexStore.setState({
        entries: [initial, other],
        selectedEntry: initial,
        types: [{ slug: "location", label: "場所" }],
      } as never);
      vi.stubGlobal("innerWidth", 390);
      useCompactNavigationStore.getState().openSurface("codex");
      const codex = (
        <ConnectedMobileWorkspaceSurface
          surface="codex"
          onOpenSettings={vi.fn()}
        />
      );
      render(
        <AdaptiveWorkspaceShell editor={null} mobileSurfaces={{ codex }} />,
      );
    });

    afterEach(async () => {
      await act(async () => {
        read.release();
        write.release();
        await awaitPendingAuthoritativeMutations();
      });
      vi.unstubAllGlobals();
      setCurrentWorkspaceIdentity(null);
      useGlobalHistoryStore.getState().clear();
      updateCodexEntry.mockReset();
    });

    const changeType = (value: string) =>
      fireEvent.change(screen.getByRole("combobox"), { target: { value } });

    function refreshList(selectedEntry: typeof initial) {
      const entries = [selectedEntry, other];
      act(() => useCodexStore.setState({ entries, selectedEntry } as never));
    }

    const markedSummary = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "甲",
              marks: [{ type: "authorship", attrs: { source: "human" } }],
            },
          ],
        },
      ],
    });

    const summaryCases = [
      [" 甲\r\n乙 ", " 甲\n乙 "],
      [markedSummary, "甲"],
    ];

    it.each(summaryCases)(
      "概要を平文で開き、種別だけの保存では生値を変えない (%#)",
      async (raw, plain) => {
        row = { ...initial, id: "plain", summary: raw };
        refreshList(row);
        expect(summary()).toHaveValue(plain);
        changeType("location");
        write.release();
        await click("保存");
        expect(getCodexEntry).not.toHaveBeenCalled();
        expect(updateCodexEntry).toHaveBeenCalledOnce();
        expect(updateCodexEntry.mock.calls[0][2]).toStrictEqual({
          type: "location",
        });
        expect(row).toMatchObject({
          type: "location",
          summary: raw,
          version: 2,
        });
        expect(summary()).toHaveValue(plain);
      },
    );

    async function saveImmediatelyAfterRefresh(input: () => void) {
      // 一覧だけを同期反映し、act が残りの更新を流す前に入力する。
      act(() => {
        flushSync(() =>
          useCodexStore.setState({ entries: [row, other] } as never),
        );
        input();
      });
      write.release();
      await click("保存");
    }

    it("一覧更新直後の追記は外の概要に加えて保存する", async () => {
      const field = screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: "要約",
      });
      row = { ...initial, version: 2, summary: "外の要約" };
      await saveImmediatelyAfterRefresh(() => {
        fireEvent.input(field, { target: { value: field.value + "＋追記" } });
      });
      expect(writeVersions()).toEqual([2]);
      expect(row.summary).toBe("外の要約＋追記");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("一覧更新直後の種別変更は外の種別を表示してから保存する", async () => {
      const field = screen.getByRole<HTMLSelectElement>("combobox");
      row = { ...initial, version: 2, type: "outside" };
      let displayed = "";
      await saveImmediatelyAfterRefresh(() => {
        displayed = field.value;
        fireEvent.change(field, { target: { value: "location" } });
      });
      expect(writeVersions()).toEqual([2]);
      expect(row.type).toBe("location");
      expect(displayed).toBe("outside");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("編集中に名前だけ変わった行が届けば下書きを新版で一度だけ保存する", async () => {
      edit("下書き");
      row = { ...initial, version: 2, name: "改名" };
      refreshList(row);
      expect(summary()).toHaveValue("下書き");
      read.release();
      write.release();
      await click("保存");
      expect(writeVersions()).toEqual([2]);
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(summary()).toHaveValue("下書き");
      expect(row).toMatchObject({
        name: "改名",
        version: 3,
        summary: "下書き",
      });
      expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(summary()).toHaveValue(initial.summary);
      expect(row.name).toBe("改名");
    });

    it.each([
      ["甲", { type: "outside" }],
      ["甲", { summary: "乙" }],
      ["甲\r\n乙", { summary: "甲\n乙" }],
      [markedSummary, { summary: markedSummary.replace("human", "ai") }],
    ] as const)(
      "編集中に種別か概要の生値が変われば旧版で競合し、外の値を残す (%#)",
      async (before, change) => {
        row = { ...initial, id: "raw", summary: before };
        refreshList(row);
        edit("下書き");
        const outside = { ...row, version: 2, ...change };
        row = outside;
        refreshList(row);
        read.release();
        write.release();
        await click("保存");
        expect(writeVersions()).toEqual([1]);
        expect(button(keep)).toBeEnabled();
        expect(summary()).toHaveValue("下書き");
        expect(row).toEqual(outside);
        expect(getCodexEntry).not.toHaveBeenCalled();
      },
    );

    it("名前だけの変更が一覧に届く前に保存すると帯を一度出し、保持で保存できる", async () => {
      edit("下書き");
      row = { ...initial, version: 2, name: "改名" };
      read.release();
      write.release();
      await click("保存");
      expect(writeVersions()).toEqual([1]);
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent("ほかの操作で変更");
      expect(summary()).toHaveValue("下書き");
      expect(row.summary).toBe(initial.summary);
      await click(keep);
      expectRead();
      expect(writeVersions()).toEqual([1, 2]);
      expect(row).toMatchObject({
        name: "改名",
        version: 3,
        summary: "下書き",
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("種別だけを保持すると外の概要に追従し、Undo でもその生値を保つ", async () => {
      const outside = { ...initial, summary: markedSummary, version: 2 };
      changeType("location");
      row = outside;
      refreshList(row);
      write.release();
      await click("保存");
      expect(row).toEqual(outside);
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent("ほかの操作で変更");
      read.release();
      await click(keep);
      expectRead();
      expect(updateCodexEntry).toHaveBeenCalledTimes(2);
      expect(row).toEqual({ ...outside, type: "location", version: 3 });
      expect(summary()).toHaveValue("甲");
      await click("保存");
      expect(updateCodexEntry).toHaveBeenCalledTimes(2);
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(updateCodexEntry.mock.calls[2][2]).toStrictEqual({
        type: initial.type,
      });
      expect(row).toEqual({ ...outside, version: 4 });
      expect(screen.getByRole("combobox")).toHaveValue(initial.type);
      expect(summary()).toHaveValue("甲");
    });

    it.each(summaryCases)(
      "保持で最新の概要と表示が同じなら書き込まず履歴も作らない (%#)",
      async (raw, plain) => {
        await conflict();
        edit(plain);
        row = { ...row, version: 3, summary: raw };
        read.release();
        write.release();
        await click(keep);
        expectRead();
        expect(updateCodexEntry).not.toHaveBeenCalled();
        expect(useGlobalHistoryStore.getState().past).toHaveLength(0);
        expect(summary()).toHaveValue(plain);
        expect(screen.getByRole("combobox")).toHaveValue(row.type);
        expect(screen.queryByRole("alert")).toBeNull();
      },
    );

    it.each(summaryCases)(
      "保持で最新の概要と表示が同じなら種別だけを書き、履歴にも概要を含めない (%#)",
      async (raw, plain) => {
        await conflict();
        edit(plain);
        changeType("location");
        const outside = { ...row, version: 3, summary: raw };
        row = outside;
        read.release();
        write.release();
        await click(keep);
        expectRead();
        expect(updateCodexEntry).toHaveBeenCalledOnce();
        expect(updateCodexEntry.mock.calls[0][2]).toStrictEqual({
          type: "location",
        });
        expect(row).toEqual({ ...outside, type: "location", version: 4 });
        expect(screen.queryByRole("alert")).toBeNull();
        await act(async () => useGlobalHistoryStore.getState().undo());
        expect(updateCodexEntry.mock.calls[1][2]).toStrictEqual({
          type: outside.type,
        });
        expect(row).toEqual({ ...outside, version: 5 });
      },
    );

    it("競合後に両欄を戻すと submit では帯を残し、保持で最新の行に追従する", async () => {
      await conflict();
      changeType("location");
      edit(initial.summary);
      changeType(initial.type);
      expect(summary()).toHaveValue(initial.summary);
      expect(screen.getByRole("combobox")).toHaveValue(initial.type);
      expect(button("保存")).toBeDisabled();
      fireEvent.submit(button("保存").closest("form")!);
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(button(keep)).toBeEnabled();
      expect(screen.getByRole("alert")).toBeInTheDocument();
      row = { ...row, version: 3, type: "new", summary: markedSummary };
      await click(keep);
      expect(button("保存")).toBeDisabled();
      await act(async () => read.release());
      expectRead();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(summary()).toHaveValue("甲");
      expect(screen.getByRole("combobox")).toHaveValue(row.type);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("競合後に両欄を戻して保持し、読めなければ帯を残す", async () => {
      await conflict();
      changeType("location");
      edit(initial.summary);
      changeType(initial.type);
      getCodexEntry.mockRejectedValueOnce(new Error("load failed"));
      await click(keep);
      expectRead();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(button(keep)).toBeEnabled();
      expect(screen.getByText(/ほかの操作で変更/)).toBeInTheDocument();
      expect(summary()).toHaveValue(initial.summary);
      expect(screen.getByRole("combobox")).toHaveValue(initial.type);
    });

    it("登録済みの種別を選んでも元の未登録の種別に戻せる", () => {
      changeType("location");
      expect(screen.getByRole("combobox")).toHaveValue("location");
      expect(
        screen.getByRole("option", { name: "custom" }),
      ).toBeInTheDocument();
      changeType("custom");
      expect(screen.getByRole("combobox")).toHaveValue("custom");
      expect(screen.getAllByRole("option")).toHaveLength(2);
    });

    async function conflict() {
      edit(" 下書き ");
      row = { ...row, version: 2, summary: "外の変更", type: "outside" };
      refreshList(row);
      await click("保存");
      const drain = awaitPendingAuthoritativeMutations();
      await act(async () => write.release());
      await drain;
      expect(row.summary).toBe("外の変更");
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(updateCodexEntry).toHaveBeenCalledExactlyOnceWith(
        initial.projectId,
        initial.id,
        { summary: " 下書き " },
        { baseVersion: initial.version, preexistingDraft: true },
      );
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ほかの操作で変更されました",
      );
      expect(summary()).toHaveValue(" 下書き ");
      expect(screen.getByRole("combobox")).toHaveValue("custom");
      updateCodexEntry.mockClear();
      write = gate();
    }

    it("一覧が更新されても開いた版で保存し、上書きせず帯を出す", conflict);

    it("静止が書込みを待ち、直後の古い一覧で次の保存の版を戻さない", async () => {
      edit(" 下書き ");
      fireEvent.click(button("保存"));
      const drained = vi.fn();
      const drain = awaitPendingAuthoritativeMutations().then(drained);
      await Promise.resolve();
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(updateCodexEntry).toHaveBeenCalledOnce();
      expect(drained).not.toHaveBeenCalled();
      expect(button("保存中…")).toBeDisabled();
      await act(async () => write.release());
      await drain;
      expect(row.summary).toBe(" 下書き ");
      expect(drained).toHaveBeenCalledOnce();
      expect(row.version).toBe(2);
      refreshList(initial);
      edit(initial.summary);
      await click("保存");
      expect(row).toEqual({ ...initial, version: 3 });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each(["project", "workspace"])(
      "保持の読込中に %s が変われば書き込まない",
      async (scope) => {
        await conflict();
        await click(keep);
        expectRead();
        act(() => {
          if (scope === "project") {
            useProjectStore.setState({ currentProjectId: "other-project" });
          } else {
            setCurrentWorkspaceIdentity({ path: "other", openRevision: 2 });
          }
        });
        write.release();
        await act(async () => read.release());
        expect(updateCodexEntry).not.toHaveBeenCalled();
      },
    );

    it.each([
      [{ type: "outside" }, true],
      [{ summary: ` ${initial.summary} ` }, true],
      [{ summary: "外の変更" }, false],
    ] as const)(
      "同じ版では生値を照合せず、編集した場合だけ保存する: %o（編集: %s）",
      async (change, dirty) => {
        row = { ...initial, ...change };
        const expected = { ...initial, type: row.type };
        if (dirty) edit("下書き");
        write.release();
        await click("保存");
        expect(getCodexEntry).not.toHaveBeenCalled();
        expect(updateCodexEntry).toHaveBeenCalledTimes(dirty ? 1 : 0);
        expect(screen.queryByRole("alert")).toBeNull();
        if (!dirty) return expect(row).toEqual({ ...initial, ...change });
        expect(row).toEqual({ ...expected, summary: "下書き", version: 2 });
        await act(async () => useGlobalHistoryStore.getState().undo());
        expect(row).toEqual({ ...expected, version: 3 });
      },
    );

    it.each([null, { summary: "再変更" }, { name: "改名" }])(
      "保持は読み直した版で一度だけ書く（再競合: %o）",
      async (race) => {
        await conflict();
        row = { ...row, version: 3 };
        await click(keep);
        const drained = vi.fn();
        const drain = awaitPendingAuthoritativeMutations().then(drained);
        expect(updateCodexEntry).not.toHaveBeenCalled();
        for (const name of [keep, reload, "保存中…"])
          expect(button(name)).toBeDisabled();
        await act(async () => read.release());
        expectRead();
        expect(button(keep)).toBeDisabled();
        if (race) row = { ...row, version: 4, ...race };
        expect(drained).not.toHaveBeenCalled();
        await act(async () => write.release());
        await drain;
        expect(drained).toHaveBeenCalledOnce();
        expect(updateCodexEntry).toHaveBeenCalledExactlyOnceWith(
          initial.projectId,
          initial.id,
          { summary: " 下書き " },
          { baseVersion: 3, preexistingDraft: true },
        );
        expectRead();
        if (race) {
          expect(row).toMatchObject({
            version: 4,
            summary: "外の変更",
            ...race,
          });
          expect(button(keep)).toBeEnabled();
          expect(summary()).toHaveValue(" 下書き ");
        } else {
          expect(row).toMatchObject({ type: "outside", summary: " 下書き " });
          expect(screen.getByRole("combobox")).toHaveValue("outside");
          expect(screen.queryByRole("alert")).toBeNull();
          await act(async () => useGlobalHistoryStore.getState().undo());
          expect(updateCodexEntry.mock.calls[1][2]).toStrictEqual({
            summary: "外の変更",
          });
          expect(row.type).toBe("outside");
        }
      },
    );

    it.each([
      [keep, "outside", " 下書き ", " 下書き "],
      [reload, "new", " 最新 ", " 最新 "],
      [reload, "new", markedSummary, "甲"],
    ])(
      "%s で書かずに帯を閉じ、次は読んだ版で保存する (%#)",
      async (action, type, raw, value) => {
        await conflict();
        row = { ...initial, version: 3, type, summary: raw };
        const save = button("保存");
        await click(action);
        expect(save).toBeDisabled();
        expect(save).toHaveAccessibleName(
          action === reload ? "保存" : "保存中…",
        );
        await act(async () => read.release());
        expectRead();
        expect(updateCodexEntry).not.toHaveBeenCalled();
        expect(summary()).toHaveValue(value);
        expect(screen.getByRole("combobox")).toHaveValue(type);
        expect(screen.queryByRole("alert")).toBeNull();
        edit("次");
        await click("保存");
        expect(button("保存中…")).toBeDisabled();
        await act(async () => write.release());
        expect(row).toMatchObject({ type, summary: "次", version: 4 });
      },
    );

    it.each(["保存", keep, reload])(
      "%s の処理中に項目を替えても次の欄に結果を反映しない",
      async (action) => {
        if (action === "保存") edit(" 下書き ");
        else await conflict();
        await click(action);
        if (action === "保存") expect(updateCodexEntry).toHaveBeenCalledOnce();
        else expectRead();
        act(() => {
          useCodexStore.setState({ selectedEntry: other } as never);
        });
        edit("港の下書き");
        await act(async () => {
          if (action !== "保存") read.release();
          write.release();
        });
        expect(updateCodexEntry).toHaveBeenCalledTimes(
          action === reload ? 0 : 1,
        );
        expect(useCodexStore.getState().selectedEntry).toEqual(other);
        expect(summary()).toHaveValue("港の下書き");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(button("保存")).toBeEnabled();
      },
    );

    it.each(["保存", keep, reload])(
      "%s で行が消えた・読めない時は下書きと表示中の帯を残す",
      async (action) => {
        if (action === "保存") edit(" 下書き ");
        else await conflict();
        const before = row;
        if (action === "保存")
          updateCodexEntry.mockRejectedValueOnce(new Error("load failed"));
        else if (action === keep)
          getCodexEntry.mockResolvedValueOnce(undefined);
        else getCodexEntry.mockRejectedValueOnce(new Error("load failed"));
        await click(action);
        expect(screen.getByText(/保存できませんでした/)).toBeInTheDocument();
        expect(button(action)).toBeEnabled();
        expect(summary()).toHaveValue(" 下書き ");
        expect(updateCodexEntry).toHaveBeenCalledTimes(
          action === "保存" ? 1 : 0,
        );
        expect(row).toEqual(before);
      },
    );
  });

  it("clears a Codex request when the search result no longer exists", async () => {
    searchResult.id = "lexical-codex:codex-gone";
    searchResult.kind = "lexical-codex";
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    await waitFor(() =>
      expect(useCodexStore.getState().pendingEntryId).toBeNull(),
    );
    expect(toastInfo).toHaveBeenCalledOnce();
    expect(useCompactNavigationStore.getState().activeSurface).toBe("codex");
  });

  it("clears the matching Codex request and reports a fetch failure", async () => {
    getCodexEntry.mockRejectedValue(new Error("load failed"));
    searchResult.id = "lexical-codex:codex-failed";
    searchResult.kind = "lexical-codex";
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    await waitFor(() =>
      expect(useCodexStore.getState().pendingEntryId).toBeNull(),
    );
    expect(useCodexStore.getState().selectedEntry).toBeNull();
    expect(toastError).toHaveBeenCalledWith(
      "検索結果を開けませんでした。もう一度お試しください。",
    );
  });

  it("uses the localized Search surface name", () => {
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "検索" })).toBeInTheDocument();
  });

  it("queues a semantic jump before opening its scene without hidden tabs", async () => {
    const tabsBefore = useTabStore.getState().tabs;
    searchResult.id = "semantic-chunk:scene-1:0:12";
    searchResult.kind = "semantic-chunk";
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    expect(selectResult).not.toHaveBeenCalled();
    expect(useSemanticNavStore.getState().pendingJump).toEqual({
      sceneId: "scene-1",
      chunkText: "Result excerpt",
    });
    expect(useTreeStore.getState().activeSceneId).toBe("scene-1");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("editor");
    expect(useTabStore.getState().tabs).toBe(tabsBefore);
  });

  it("leaves scene, surface, focus, and chat untouched while inline AI is pending", async () => {
    useInlineAiStore.setState({ status: "diffShown" });
    render(
      <ConnectedMobileWorkspaceSurface
        surface="search"
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(
      await screen.findByRole("option", { name: "Search result" }),
    );

    expect(useTreeStore.getState().activeSceneId).toBe("scene-0");
    expect(useChatStore.getState().activeSceneId).toBe("scene-0");
    expect(useCompactNavigationStore.getState().activeSurface).toBe("search");
    expect(useEditorSessionStore.getState().focusRequests).toEqual({
      0: false,
      1: false,
    });
    expect(toastInfo).toHaveBeenCalledOnce();
  });
});
