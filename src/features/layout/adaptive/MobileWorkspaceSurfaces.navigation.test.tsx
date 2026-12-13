// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { AdaptiveWorkspaceShell } from "./AdaptiveWorkspaceShell";
import { ConnectedMobileWorkspaceSurface } from "./MobileWorkspaceSurfaces";
import { useCompactNavigationStore } from "./compactNavigationStore";

const selectResult = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const getCodexEntry = vi.hoisted(() => vi.fn());
const updateCodexEntry = vi.hoisted(() => vi.fn());
const originalCreateNode = useTreeStore.getState().createNode;
const originalDeleteNode = useTreeStore.getState().deleteNode;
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

beforeEach(async () => {
  await i18n.changeLanguage("ja");
  getCodexEntry.mockReset();
  getCodexEntry.mockResolvedValue(undefined);
  useCompactNavigationStore.getState().reset();
  useCompactNavigationStore.getState().openSurface("search");
  useTreeStore.setState({
    createNode: originalCreateNode,
    deleteNode: originalDeleteNode,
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
    const deleteNode = vi.fn().mockRejectedValue(new Error("delete failed"));
    useCompactNavigationStore.getState().openSurface("scenes");
    useTreeStore.setState({
      moveNode,
      deleteNode,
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
    fireEvent.click(screen.getByRole("button", { name: "削除する" }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(deleteNode).toHaveBeenCalledWith("scene-1");
  });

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

  it("開いた時の版で書き、行が返らなければ欄に失敗を伝える", async () => {
    const seen = { type: "character", summary: null, version: 3 };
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
      useCodexStore.setState({ entries: [{ ...entry, version: 7 }] } as never);
    });
    getCodexEntry.mockResolvedValue({ ...entry, summary: "", version: 7 });
    updateCodexEntry.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    const edits = { type: "character", summary: "新しい要約" };
    expect(updateCodexEntry).toHaveBeenCalledWith(
      "project-mobile",
      entry.id,
      edits,
      { baseVersion: 3, preexistingDraft: true },
    );
    expect(saveTypeAndSummary).toHaveBeenCalledWith(
      entry.id,
      edits,
      seen,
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
    const click = async (name: string) => {
      await act(async () => {
        fireEvent.click(button(name));
      });
    };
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
      render(
        <AdaptiveWorkspaceShell
          editor={null}
          mobileSurfaces={{
            codex: (
              <ConnectedMobileWorkspaceSurface
                surface="codex"
                onOpenSettings={vi.fn()}
              />
            ),
          }}
        />,
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      setCurrentWorkspaceIdentity(null);
      useGlobalHistoryStore.getState().clear();
      updateCodexEntry.mockReset();
    });

    const changeType = (value: string) =>
      fireEvent.change(screen.getByRole("combobox"), { target: { value } });

    it("同じ版で復元された概要は保存で上書きせず、保持後の Undo で戻せる", async () => {
      const restored = { ...initial, summary: "復元後" };
      row = restored;
      act(() => {
        useCodexStore.setState({
          entries: [row, other],
          selectedEntry: row,
        } as never);
      });
      changeType("location");
      read.release();
      write.release();
      await click("保存");
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent("ほかの操作で変更");
      expect(getCodexEntry).toHaveBeenCalledOnce();
      await click(keep);
      expect(updateCodexEntry).toHaveBeenCalledOnce();
      expect(row).toEqual({ ...initial, type: "location", version: 2 });
      await act(async () => useGlobalHistoryStore.getState().undo());
      expect(row).toEqual({ ...restored, version: 3 });
    });

    it("競合後に開いた値へ戻しても通常保存と submit では帯を閉じない", async () => {
      await conflict();
      edit(initial.summary);
      expect(button("保存")).toBeDisabled();
      fireEvent.submit(button("保存").closest("form")!);
      expect(getCodexEntry).not.toHaveBeenCalled();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(button(keep)).toBeEnabled();
      expect(screen.getByRole("alert")).toBeInTheDocument();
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
      act(() => {
        useCodexStore.setState({
          entries: [row, other],
          selectedEntry: row,
        } as never);
      });
      await click("保存");
      await act(async () => read.release());
      expect(row.summary).toBe("外の変更");
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(getCodexEntry).toHaveBeenCalledExactlyOnceWith(
        initial.projectId,
        initial.id,
      );
      expect(screen.getByRole("alert")).toHaveTextContent(
        "ほかの操作で変更されました",
      );
      expect(summary()).toHaveValue(" 下書き ");
      expect(screen.getByRole("combobox")).toHaveValue("custom");
      getCodexEntry.mockClear();
      read = gate();
    }

    it("一覧が更新されても開いた値と比較し、上書きせず帯を出す", conflict);

    function widenDuringRead() {
      expect(getCodexEntry).toHaveBeenCalledExactlyOnceWith(
        initial.projectId,
        initial.id,
      );
      expect(updateCodexEntry).not.toHaveBeenCalled();
      const field = summary();
      vi.stubGlobal("innerWidth", 720);
      fireEvent(window, new Event("resize"));
      expect(field).not.toBeInTheDocument();
    }

    it.each(["保存", keep])(
      "%s の読込中に幅が 720px になっても元の項目を一度だけ書く",
      async (action) => {
        if (action === keep) await conflict();
        else edit(" 下書き ");
        await click(action);
        widenDuringRead();
        if (action === keep) row = { ...row, version: 3 };
        const baseVersion = action === keep ? 3 : initial.version;
        write.release();
        await act(async () => read.release());
        expect(updateCodexEntry).toHaveBeenCalledExactlyOnceWith(
          initial.projectId,
          initial.id,
          { type: initial.type, summary: "下書き" },
          { baseVersion, preexistingDraft: true },
        );
        expect(useCodexStore.getState().entries[0]).toMatchObject({
          ...initial,
          summary: "下書き",
          version: baseVersion + 1,
        });
      },
    );

    it("幅が 720px になっても外で変わった概要は上書きせず、静止も失敗しない", async () => {
      edit("下書き");
      await click("保存");
      widenDuringRead();
      const drain = awaitPendingAuthoritativeMutations();
      row = { ...initial, summary: "外の変更" };
      write.release();
      await act(async () => read.release());
      await drain;
      expect(updateCodexEntry).not.toHaveBeenCalled();
    });

    it("静止は保存を押した直後から読込と書込みの両方を待つ", async () => {
      edit("下書き");
      fireEvent.click(button("保存"));
      const drained = vi.fn();
      const drain = awaitPendingAuthoritativeMutations().then(drained);
      await Promise.resolve();
      expect(getCodexEntry).toHaveBeenCalledOnce();
      expect(drained).not.toHaveBeenCalled();
      await act(async () => read.release());
      expect(updateCodexEntry).toHaveBeenCalledOnce();
      expect(drained).not.toHaveBeenCalled();
      await act(async () => write.release());
      await drain;
      expect(row.summary).toBe("下書き");
      expect(drained).toHaveBeenCalledOnce();
    });

    it.each(["project", "workspace"])(
      "保存の読込中に %s が変われば書き込まない",
      async (scope) => {
        edit("下書き");
        await click("保存");
        expect(getCodexEntry).toHaveBeenCalledOnce();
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

    it("未編集でも読んだ概要が違えば帯を出す", async () => {
      row = { ...initial, summary: "外の変更" };
      read.release();
      await click("保存");
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(button(keep)).toBeEnabled();
    });

    it("名前だけが変われば開いた版で書き、版の競合で帯を出す", async () => {
      row = { ...initial, name: "別名", version: 2 };
      edit(" 下書き ");
      read.release();
      await click("保存");
      const drain = awaitPendingAuthoritativeMutations();
      await act(async () => {
        write.release();
        await drain;
      });
      expect(updateCodexEntry).toHaveBeenCalledExactlyOnceWith(
        initial.projectId,
        initial.id,
        { type: "custom", summary: "下書き" },
        { baseVersion: 1, preexistingDraft: true },
      );
      expect(button(keep)).toBeEnabled();
    });

    it.each([{ type: "outside" }, { summary: ` ${initial.summary} ` }])(
      "同版でも種別・概要の生値の差を見落とさない: %o",
      async (change) => {
        row = { ...initial, ...change };
        edit("下書き");
        read.release();
        await click("保存");
        expect(updateCodexEntry).not.toHaveBeenCalled();
        expect(button(keep)).toBeEnabled();
      },
    );

    it.each([false, true])(
      "保持は読み直した版で一度だけ書く（再競合: %s）",
      async (race) => {
        await conflict();
        row = { ...row, version: 3 };
        await click(keep);
        expect(updateCodexEntry).not.toHaveBeenCalled();
        for (const name of [keep, reload, "保存中…"])
          expect(button(name)).toBeDisabled();
        await act(async () => read.release());
        expect(getCodexEntry).toHaveBeenCalledExactlyOnceWith(
          initial.projectId,
          initial.id,
        );
        expect(button(keep)).toBeDisabled();
        if (race) row = { ...row, version: 4, summary: "再変更" };
        await act(async () => write.release());
        expect(updateCodexEntry).toHaveBeenCalledExactlyOnceWith(
          initial.projectId,
          initial.id,
          { type: "custom", summary: "下書き" },
          { baseVersion: 3, preexistingDraft: true },
        );
        expect(getCodexEntry).toHaveBeenCalledOnce();
        if (race) {
          expect(row.summary).toBe("再変更");
          expect(button(keep)).toBeEnabled();
          expect(summary()).toHaveValue(" 下書き ");
        } else {
          expect(row.summary).toBe("下書き");
          expect(screen.queryByRole("alert")).toBeNull();
        }
      },
    );

    it("保持で最新行と同じなら書かずに帯を閉じる", async () => {
      await conflict();
      row = { ...initial, version: 3, summary: "下書き" };
      await click(keep);
      await act(async () => read.release());
      expect(getCodexEntry).toHaveBeenCalledOnce();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
      edit("次");
      write.release();
      await click("保存");
      expect(row).toMatchObject({ summary: "次", version: 4 });
    });

    it("再読み込みは書かずに欄と次の保存の版を置き換える", async () => {
      await conflict();
      row = { ...row, version: 3, summary: " 最新 ", type: "new" };
      await click(reload);
      await act(async () => read.release());
      expect(getCodexEntry).toHaveBeenCalledOnce();
      expect(updateCodexEntry).not.toHaveBeenCalled();
      expect(summary()).toHaveValue(" 最新 ");
      expect(screen.getByRole("combobox")).toHaveValue("new");
      expect(screen.queryByRole("alert")).toBeNull();
      edit("次");
      await click("保存");
      await act(async () => write.release());
      expect(row.summary).toBe("次");
    });

    it("保存直後に古い一覧が届いても保存結果の版と値で次を保存する", async () => {
      read.release();
      edit(" 下書き ");
      await click("保存");
      await act(async () => write.release());
      expect(row.version).toBe(2);
      act(() => {
        useCodexStore.setState({
          entries: [initial],
          selectedEntry: initial,
        } as never);
      });
      edit(initial.summary);
      await click("保存");
      expect(row).toEqual({ ...initial, version: 3 });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each(["保存", keep, reload])(
      "%s の読込中に項目を替えても次の欄に結果を反映しない",
      async (action) => {
        if (action === "保存") edit(" 下書き ");
        else await conflict();
        await click(action);
        expect(getCodexEntry).toHaveBeenCalledOnce();
        act(() => {
          useCodexStore.setState({ selectedEntry: other } as never);
        });
        edit("港の下書き");
        write.release();
        await act(async () => read.release());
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
        if (action === keep) getCodexEntry.mockResolvedValueOnce(undefined);
        else getCodexEntry.mockRejectedValueOnce(new Error("load failed"));
        await click(action);
        expect(screen.getByText(/保存できませんでした/)).toBeInTheDocument();
        expect(button(action)).toBeEnabled();
        expect(summary()).toHaveValue(" 下書き ");
        expect(updateCodexEntry).not.toHaveBeenCalled();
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
