// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import {
  act,
  render,
  screen,
  waitFor,
  fireEvent,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type React from "react";
import {
  getCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import { CodexManagementPanel } from "./CodexManagementPanel";
import { registerEntryCopySource } from "./entryCopySources";
import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";
import {
  registerExternalEditConflict,
  unregisterExternalEditConflict,
} from "@/lib/externalEditConflictRegistry";
import { useCodexStore } from "./codexStore";
import type { CodexEntryWriteResult } from "./api";
import * as phaseApi from "./phaseApi";
import * as stickyApi from "@/features/editor/stickies/editorStickyApi";

// Mock ResizeObserver for react-resizable-panels
class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver =
  ResizeObserverMock as unknown as typeof ResizeObserver;

// Mock react-resizable-panels to avoid jsdom issues
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({
    children,
    ...props
  }: {
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <div data-testid="resizable-group" {...props}>
      {children}
    </div>
  ),
  ResizablePanel: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  ResizableHandle: () => <div data-testid="resizable-handle" />,
}));

vi.mock("./components/SummaryField", async () => {
  const { summaryDisplay } =
    await import("@/../electron/shared/summaryDocument");
  return {
    SummaryField: ({ value, testId }: { value: string; testId: string }) => (
      <textarea readOnly data-testid={testId} value={summaryDisplay(value)} />
    ),
  };
});

// Mock TipTap - provide minimal editor mock
vi.mock("@tiptap/react", () => {
  const EditorContent = ({
    editor,
  }: {
    editor: { getHTML: () => string } | null;
  }) => {
    if (!editor) return null;
    return (
      <div
        data-testid="tiptap-editor"
        contentEditable
        suppressContentEditableWarning
      >
        {editor.getHTML()}
      </div>
    );
  };
  // 詳細欄は本文を chain().setMeta().setContent().run() で当てる。
  const chain = {
    setMeta: () => chain,
    setContent: () => chain,
    run: () => true,
  };
  return {
    useEditor: (config: { content?: string }) => ({
      getHTML: () => config?.content ?? "",
      chain: () => chain,
      setEditable: vi.fn(),
      destroy: vi.fn(),
    }),
    EditorContent,
  };
});

vi.mock("@/features/attribution/useAttribution", () => ({
  useAttribution: vi.fn(),
}));

vi.mock("./api", () => ({
  getCodexEntry: vi.fn(),
  listCodexEntries: vi.fn(() => Promise.resolve([])),
  listCodexMatchTargets: vi.fn(() => Promise.resolve([])),
  createCodexEntry: vi.fn(),
  updateCodexEntry: vi.fn(),
  deleteCodexEntry: vi.fn(),
  listCodexEntriesByMessageId: vi.fn(() => Promise.resolve([])),
}));

vi.mock("./phaseApi", async (original) => {
  const actual = await original<typeof import("./phaseApi")>();
  return {
    ...actual,
    listPhasesByEntry: vi.fn(async () => []),
    waitEntryStageWrites: vi.fn(actual.waitEntryStageWrites),
  };
});

vi.mock("sonner", () => ({
  toast: { error: vi.fn() },
}));

vi.mock("./search", () => ({
  searchCodexEntries: vi.fn(() => Promise.resolve([])),
}));

// Keep the store's type read off the real browser DB.
vi.mock("./typeApi", () => ({
  listCodexTypes: vi.fn(() => Promise.resolve([])),
  ensureBuiltinTypes: vi.fn(() => Promise.resolve()),
}));

import {
  createCodexEntry,
  deleteCodexEntry,
  getCodexEntry,
  listCodexEntries,
  listCodexMatchTargets,
  updateCodexEntry,
} from "./api";
import type { CodexMatchRow } from "./api";
import { listPhasesByEntry, waitEntryStageWrites } from "./phaseApi";
import { ensureBuiltinTypes, listCodexTypes, type CodexType } from "./typeApi";
import { toast } from "sonner";
import i18next from "i18next";
import {
  getLoadedProjectId,
  publishCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
const mockListCodexEntries = vi.mocked(listCodexEntries);
const mockUpdateCodexEntry = vi.mocked(updateCodexEntry);
const mockCreateCodexEntry = vi.mocked(createCodexEntry);
const mockListCodexMatchTargets = vi.mocked(listCodexMatchTargets);
const mockToastError = vi.mocked(toast.error);

const mockEntries: CodexEntryWriteResult[] = [
  {
    id: "codex-1",
    projectId: "proj-1",
    parentId: null,
    type: "character",
    name: "アリス",
    summary: "主人公",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: "主人公,ファンタジー",
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: "msg-1",
    notes: null,
    version: 0,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    __writeReceipt: {
      changeEventUid: "change-event-1",
      maintenanceTransactionId: "maintenance-transaction-1",
      undoJournalId: "undo-journal-1",
    },
  },
  {
    id: "codex-2",
    projectId: "proj-1",
    parentId: null,
    type: "location",
    name: "不思議の国",
    summary: "舞台",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: "場所",
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    version: 0,
    createdAt: "2024-01-02T00:00:00Z",
    updatedAt: "2024-01-02T00:00:00Z",
    __writeReceipt: {
      changeEventUid: "change-event-2",
      maintenanceTransactionId: "maintenance-transaction-2",
      undoJournalId: "undo-journal-2",
    },
  },
  {
    id: "codex-3",
    projectId: "proj-1",
    parentId: null,
    type: "item",
    name: "魔法の鍵",
    summary: "重要アイテム",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: "アイテム",
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    version: 0,
    createdAt: "2024-01-03T00:00:00Z",
    updatedAt: "2024-01-03T00:00:00Z",
    __writeReceipt: {
      changeEventUid: "change-event-3",
      maintenanceTransactionId: "maintenance-transaction-3",
      undoJournalId: "undo-journal-3",
    },
  },
  {
    id: "codex-4",
    projectId: "proj-1",
    parentId: null,
    type: "lore",
    name: "古代魔法",
    summary: "世界の魔法体系",
    content: "{}",
    icon: null,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    tagsCache: "設定,魔法",
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: "msg-2",
    notes: null,
    version: 0,
    createdAt: "2024-01-04T00:00:00Z",
    updatedAt: "2024-01-04T00:00:00Z",
    __writeReceipt: {
      changeEventUid: "change-event-4",
      maintenanceTransactionId: "maintenance-transaction-4",
      undoJournalId: "undo-journal-4",
    },
  },
];

describe("CodexManagementPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCodexStore.setState({
      entries: [],
      types: [],
      searchQuery: "",
      filterType: null,
      isLoading: false,
      selectedEntry: null,
      pendingEntryId: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // --- Resizable Panel Layout ---

  describe("Resizable panel layout", () => {
    it("renders with resizable panel group containing left and right panels", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      expect(screen.getByTestId("codex-management-panel")).toBeInTheDocument();
      expect(screen.getByTestId("codex-list-panel")).toBeInTheDocument();
      expect(screen.getByTestId("codex-detail-panel")).toBeInTheDocument();
    });

    it("shows placeholder in right panel when no entry is selected", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      expect(
        screen.getByTestId("codex-detail-placeholder"),
      ).toBeInTheDocument();
    });
  });

  // --- Left Panel: Category filter + list ---

  describe("Left panel - list with category filters", () => {
    it("renders entry list in left panel", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      expect(screen.getByText("不思議の国")).toBeInTheDocument();
      expect(screen.getByText("魔法の鍵")).toBeInTheDocument();
      expect(screen.getByText("古代魔法")).toBeInTheDocument();
    });

    it("renders category filter buttons", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      expect(screen.getByTestId("codex-filter-all")).toBeInTheDocument();
      expect(screen.getByTestId("codex-filter-character")).toBeInTheDocument();
      expect(screen.getByTestId("codex-filter-location")).toBeInTheDocument();
      expect(screen.getByTestId("codex-filter-item")).toBeInTheDocument();
      expect(screen.getByTestId("codex-filter-lore")).toBeInTheDocument();
    });

    it("開いたときに組み込みタイプの補完を、現在の作品で呼ぶ", async ({
      onTestFinished,
    }) => {
      const previous = getLoadedProjectId();
      onTestFinished(() => {
        publishCurrentProjectId(previous);
      });
      publishCurrentProjectId("A");
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(vi.mocked(ensureBuiltinTypes)).toHaveBeenCalledWith(
          "A",
          expect.anything(),
        ),
      );
    });

    it("補完が何も書かない時は一覧を読み直さず、開いた右クリックのメニューを保つ", async ({
      onTestFinished,
    }) => {
      const previous = getLoadedProjectId();
      let resolveSeed: (wrote: boolean) => void = () => {};
      onTestFinished(() => {
        publishCurrentProjectId(previous);
        vi.mocked(ensureBuiltinTypes).mockResolvedValue(false);
      });
      vi.mocked(ensureBuiltinTypes).mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSeed = resolve;
          }),
      );
      mockListCodexEntries.mockResolvedValue(mockEntries);
      publishCurrentProjectId("A");
      render(<CodexManagementPanel />);
      fireEvent.contextMenu(await screen.findByTestId("codex-entry-codex-1"));
      await screen.findByTestId("entry-context-menu-rename");
      const readsBefore = mockListCodexEntries.mock.calls.length;
      await act(async () => {
        resolveSeed(false);
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(
        screen.getByTestId("entry-context-menu-rename"),
      ).toBeInTheDocument();
      expect(mockListCodexEntries.mock.calls.length).toBe(readsBefore);
    });

    it("補完が種類を書いた時は、新しい種類を一覧に出す", async ({
      onTestFinished,
    }) => {
      const previous = getLoadedProjectId();
      let resolveSeed: (wrote: boolean) => void = () => {};
      onTestFinished(() => {
        publishCurrentProjectId(previous);
        vi.mocked(ensureBuiltinTypes).mockResolvedValue(false);
        vi.mocked(listCodexTypes).mockResolvedValue([]);
      });
      vi.mocked(ensureBuiltinTypes).mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSeed = resolve;
          }),
      );
      publishCurrentProjectId("A");
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(vi.mocked(ensureBuiltinTypes)).toHaveBeenCalled(),
      );
      // 初回の読込みは空の種類で済ませ、補完が書いた後の読込みだけ新しい種類を返す。
      vi.mocked(listCodexTypes).mockImplementation(async (projectId) => [
        {
          id: `builtin-${projectId}`,
          projectId,
          slug: "builtin-new",
          label: "新しい組み込み",
          color: "#888888",
          paletteIndex: null,
          icon: null,
          isBuiltin: 1,
          sortOrder: 1,
          createdAt: "2024-01-01T00:00:00Z",
        },
      ]);
      await act(async () => {
        resolveSeed(true);
      });
      await screen.findByTestId("codex-filter-builtin-new");
    });

    it("作品を切り替えると開いたままの一覧に新しいタイプだけが表示される", async ({
      onTestFinished,
    }) => {
      const previous = getLoadedProjectId();
      onTestFinished(() => {
        publishCurrentProjectId(previous);
        vi.mocked(listCodexTypes).mockResolvedValue([]);
      });
      vi.mocked(listCodexTypes).mockImplementation(async (projectId) => [
        {
          id: `type-${projectId}`,
          projectId,
          slug: `custom-${projectId}`,
          label: projectId,
          color: "#888888",
          paletteIndex: null,
          icon: null,
          isBuiltin: 0,
          sortOrder: 1,
          createdAt: "2024-01-01T00:00:00Z",
        },
      ]);
      publishCurrentProjectId("A");
      render(<CodexManagementPanel />);
      await screen.findByTestId("codex-filter-custom-A");

      await act(async () => {
        publishCurrentProjectId("B");
        useCodexStore.getState().resetForProject();
        await useCodexStore.getState().loadEntries();
      });
      expect(screen.queryByTestId("codex-filter-custom-A")).toBeNull();
      expect(screen.getByTestId("codex-filter-custom-B")).toHaveTextContent(
        "B",
      );
    });

    it("filters entries when category button is clicked", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      mockListCodexEntries.mockResolvedValue([mockEntries[0]]);
      await user.click(screen.getByTestId("codex-filter-character"));

      await waitFor(() => {
        expect(useCodexStore.getState().filterType).toBe("character");
      });
    });

    it("shows empty state when no entries exist", async () => {
      mockListCodexEntries.mockResolvedValue([]);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByTestId("codex-empty-state")).toBeInTheDocument();
      });
    });

    it("highlights selected entry in list", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      await user.click(screen.getByTestId("codex-entry-codex-1"));

      expect(screen.getByTestId("codex-entry-codex-1")).toHaveClass(
        "bg-accent",
      );
    });
  });

  // --- Right Panel: Entry detail with TipTap mini-editor ---

  describe("Right panel - entry detail with TipTap editor", () => {
    it("shows entry details when entry is selected", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument();
      expect(screen.getByDisplayValue("アリス")).toBeInTheDocument();
    });

    it("preserves selection across remount (layout preset switch)", async () => {
      // レイアウトプリセット切替でパネルが配置から外れる（または閉じられる）
      // と subtree は unmount される。選択がストアに乗ったことで unmount →
      // 再 mount を跨いでも保持されることを回帰として固定する。
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      const { unmount } = render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument();

      // preset 切替に相当する remount を再現
      unmount();
      render(<CodexManagementPanel />);

      // 選択維持で detail が即復帰するため、名前 "アリス" は一覧 + detail header の
      // 計測用 hidden span (aria-hidden) の 2 箇所に現れる。getByText だと多重一致で
      // 落ちるので、一覧アイテムの testid で再描画完了を待つ。
      await waitFor(() => {
        expect(screen.getByTestId("codex-entry-codex-1")).toBeInTheDocument();
      });
      // placeholder ではなく detail がそのまま復帰する = 選択維持
      expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument();
      expect(
        screen.queryByTestId("codex-detail-placeholder"),
      ).not.toBeInTheDocument();
    });

    it("shows type badge and editable fields", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      // Name field
      expect(screen.getByTestId("codex-detail-name")).toBeInTheDocument();
      // Summary field
      expect(screen.getByTestId("codex-detail-summary")).toBeInTheDocument();
      // Tags field
      expect(screen.getByTestId("codex-detail-tags")).toBeInTheDocument();
      // Type selector
      expect(screen.getByTestId("codex-detail-type")).toBeInTheDocument();
    });

    // 名前フィールドは <input> から自動フィット用 <textarea> に変わった。
    // textarea 化で持ち込んだ 2 つの新挙動 (IME ガード / 改行畳み) を回帰として固定。
    it("commits the name on Enter but ignores IME-composition Enter", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      const nameField = screen.getByTestId(
        "codex-detail-name",
      ) as HTMLTextAreaElement;
      nameField.focus();
      expect(document.activeElement).toBe(nameField);

      // 変換確定の Enter (isComposing) は commit/blur を起こさない。
      fireEvent.keyDown(nameField, { key: "Enter", isComposing: true });
      expect(document.activeElement).toBe(nameField);

      // 通常の Enter は blur して commit する。
      fireEvent.keyDown(nameField, { key: "Enter" });
      expect(document.activeElement).not.toBe(nameField);
    });

    it("collapses pasted newlines in the name to a single line", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      const nameField = screen.getByTestId(
        "codex-detail-name",
      ) as HTMLTextAreaElement;
      // textarea は input と違い改行を保持するため、貼り付け改行をスペースに畳む。
      fireEvent.change(nameField, { target: { value: "山田\n太郎" } });
      expect(nameField.value).toBe("山田 太郎");
    });

    it("does not show a save button (auto-save is used instead)", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      expect(screen.queryByTestId("codex-save-button")).not.toBeInTheDocument();
    });

    it("shows context mode selector in Tracking tab", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      // context-mode-selector is in the Tracking tab
      await user.click(screen.getByTestId("detail-tab-tracking"));

      expect(screen.getByTestId("context-mode-selector")).toBeInTheDocument();
    });

    it("keeps the selected detail tab when switching entries", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      await user.click(screen.getByTestId("detail-tab-tracking"));
      expect(screen.getByTestId("context-mode-selector")).toBeInTheDocument();

      await user.click(screen.getByTestId("codex-entry-codex-2"));

      await waitFor(() => {
        expect(screen.getByTestId("codex-detail-name")).toHaveValue(
          "不思議の国",
        );
        expect(screen.getByTestId("context-mode-selector")).toBeInTheDocument();
      });
    });

    it("shows aliases field in Details tab (default)", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      // Details tab is the default – aliases are visible immediately
      expect(screen.getByTestId("aliases-add-button")).toBeInTheDocument();
    });

    it("shows detail tabs when entry is selected", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));

      expect(screen.getByTestId("detail-tab-details")).toBeInTheDocument();
      expect(screen.getByTestId("detail-tab-relations")).toBeInTheDocument();
      expect(screen.getByTestId("detail-tab-tracking")).toBeInTheDocument();
      expect(screen.getByTestId("detail-tab-mentions")).toBeInTheDocument();
      expect(screen.getByTestId("detail-tab-research")).toBeInTheDocument();
    });

    it("deletes entry when delete button is clicked", async ({
      onTestFinished,
    }) => {
      const previous = getLoadedProjectId();
      publishCurrentProjectId(mockEntries[0].projectId);
      onTestFinished(() => publishCurrentProjectId(previous));
      vi.spyOn(phaseApi, "listPhasesByEntry").mockResolvedValue([]);
      vi.spyOn(stickyApi, "listEditorStickies").mockResolvedValue([]);
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      vi.mocked(deleteCodexEntry).mockResolvedValueOnce(
        mockEntries[0].__writeReceipt,
      );
      await user.click(screen.getByTestId("codex-detail-delete"));

      // Confirmation dialog should appear
      expect(screen.getByText("削除の確認")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "削除する" }));

      await waitFor(() => {
        expect(deleteCodexEntry).toHaveBeenCalledWith(
          mockEntries[0].projectId,
          mockEntries[0].id,
          { baseVersion: mockEntries[0].version, collectLinks: true },
        );
        expect(useCodexStore.getState().selectedEntry).toBeNull();
        expect(
          screen.getByTestId("codex-detail-placeholder"),
        ).toBeInTheDocument();
      });
    });
  });

  // --- Source Chat Link ---

  describe("Source chat link", () => {
    it("shows source chat link in Mentions tab when entry has sourceChatMessageId", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });
      // Entry 1 has sourceChatMessageId: "msg-1"
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      // source-chat-link is in the Mentions tab
      await user.click(screen.getByTestId("detail-tab-mentions"));

      expect(screen.getByTestId("codex-source-chat-link")).toBeInTheDocument();
    });

    it("does not show source chat link when entry has no sourceChatMessageId", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("不思議の国")).toBeInTheDocument();
      });
      // Entry 2 has sourceChatMessageId: null
      await user.click(screen.getByTestId("codex-entry-codex-2"));
      await user.click(screen.getByTestId("detail-tab-mentions"));

      expect(
        screen.queryByTestId("codex-source-chat-link"),
      ).not.toBeInTheDocument();
    });
  });

  // --- Command Palette (Ctrl+K) ---

  describe("Command palette (Ctrl+K)", () => {
    it("opens command palette when Ctrl+K is pressed", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      screen.getByTestId("codex-management-panel").focus();
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });

      await waitFor(() => {
        expect(screen.getByTestId("codex-command-palette")).toBeInTheDocument();
      });
    });

    it("closes command palette when Escape is pressed", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      screen.getByTestId("codex-management-panel").focus();
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });

      await waitFor(() => {
        expect(screen.getByTestId("codex-command-palette")).toBeInTheDocument();
      });

      fireEvent.keyDown(document, { key: "Escape" });

      await waitFor(() => {
        expect(
          screen.queryByTestId("codex-command-palette"),
        ).not.toBeInTheDocument();
      });
    });

    it("searches entries in command palette and selects result", async () => {
      const user = userEvent.setup();
      const { searchCodexEntries } = await import("./search");
      vi.mocked(searchCodexEntries).mockResolvedValue([mockEntries[0]]);
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      screen.getByTestId("codex-management-panel").focus();
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });

      await waitFor(() => {
        expect(screen.getByTestId("codex-command-palette")).toBeInTheDocument();
      });

      const searchInput = screen.getByTestId("codex-command-input");
      await user.type(searchInput, "アリス");

      await waitFor(() => {
        expect(
          screen.getByTestId("codex-command-result-codex-1"),
        ).toBeInTheDocument();
      });

      await user.click(screen.getByTestId("codex-command-result-codex-1"));

      // Command palette closes and entry is selected
      await waitFor(() => {
        expect(
          screen.queryByTestId("codex-command-palette"),
        ).not.toBeInTheDocument();
      });
      expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument();
    });
  });

  // --- Keyboard navigation (ArrowUp/ArrowDown) keeps selection in view ---

  describe("Keyboard navigation scroll-follow", () => {
    it("scrolls the newly-selected entry into view on ArrowDown", async () => {
      // Regression: ↓/↑ で選択を動かしても、選択中の項目が画面外に出たまま
      // スクロールが追従しなかった。キーボード移動が scrollToEntryId 経由で
      // リスト側のスクロール（category 既定パスは scrollIntoView）を発火する
      // ことを固定する。happy-dom は実寸を持たないため「実際に見えるか」では
      // なく配線（scroll 呼び出し）を gate する。
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);

      // happy-dom は scrollIntoView を実装しないことがあるため明示的に差し込む。
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView =
        scrollSpy as unknown as typeof Element.prototype.scrollIntoView;

      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      // 先頭エントリを選択してから ↓ を押す（既定 sort は category）。
      await user.click(screen.getByTestId("codex-entry-codex-1"));
      scrollSpy.mockClear();

      screen.getByTestId("codex-management-panel").focus();
      fireEvent.keyDown(document, { key: "ArrowDown" });

      // 選択が次のエントリへ移り、その要素へスクロールが発火する。
      await waitFor(() => {
        expect(screen.getByTestId("codex-entry-codex-2")).toHaveClass(
          "bg-accent",
        );
      });
      expect(scrollSpy).toHaveBeenCalled();
    });
  });

  // --- Integration: Register → Search → Edit → Source reference ---

  describe("Integration: register → search → edit → source reference", () => {
    it("completes full workflow: search → select → edit → verify source", async () => {
      const user = userEvent.setup();
      const { searchCodexEntries } = await import("./search");
      vi.mocked(searchCodexEntries).mockResolvedValue([mockEntries[0]]);
      mockListCodexEntries.mockResolvedValue(mockEntries);
      mockUpdateCodexEntry.mockResolvedValue({
        ...mockEntries[0],
        name: "アリス改",
      });
      render(<CodexManagementPanel />);

      await waitFor(() => {
        expect(screen.getByText("アリス")).toBeInTheDocument();
      });

      // Step 1: Search via command palette
      screen.getByTestId("codex-management-panel").focus();
      fireEvent.keyDown(document, { key: "k", ctrlKey: true });
      await waitFor(() => {
        expect(screen.getByTestId("codex-command-palette")).toBeInTheDocument();
      });

      const searchInput = screen.getByTestId("codex-command-input");
      await user.type(searchInput, "アリス");

      await waitFor(() => {
        expect(
          screen.getByTestId("codex-command-result-codex-1"),
        ).toBeInTheDocument();
      });

      await user.click(screen.getByTestId("codex-command-result-codex-1"));

      // Step 2: Detail view is shown
      await waitFor(() => {
        expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument();
      });

      // Step 3: Switch to Mentions tab to see source chat link
      await user.click(screen.getByTestId("detail-tab-mentions"));
      expect(screen.getByTestId("codex-source-chat-link")).toBeInTheDocument();
    });
  });

  // --- Header: [+] button + entry count ---

  describe("Header: [+] button and entry count", () => {
    it("shows Codex title in header", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-header-title")).toBeInTheDocument(),
      );
    });

    it("shows entry count in header", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-entry-count")).toBeInTheDocument(),
      );
    });

    it("creates new entry and selects it when [+] is clicked", async () => {
      const user = userEvent.setup();
      const { createCodexEntry } = await import("./api");
      vi.mocked(createCodexEntry).mockResolvedValue(mockEntries[0]);
      mockListCodexEntries.mockResolvedValue([]);
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(
          screen.getByTestId("codex-new-entry-button"),
        ).toBeInTheDocument(),
      );
      await user.click(screen.getByTestId("codex-new-entry-button"));

      await waitFor(() =>
        expect(screen.getByTestId("codex-detail-content")).toBeInTheDocument(),
      );
    });

    it("serializes double clicks and numbers from rows after the first create", async () => {
      const user = userEvent.setup();
      const rows: CodexMatchRow[] = [];
      let releaseFirstCreate: (() => void) | undefined;
      let firstCreatedEntry: CodexEntryWriteResult | undefined;
      let secondCreatedEntry: CodexEntryWriteResult | undefined;
      const firstCreatePending = new Promise<CodexEntryWriteResult>(
        (resolve) => {
          releaseFirstCreate = () =>
            resolve(firstCreatedEntry ?? mockEntries[0]);
        },
      );
      const requireWriteString = (
        value: string | undefined,
        field: string,
      ): string => {
        if (typeof value !== "string") {
          throw new Error(`createCodexEntry received no ${field}`);
        }
        return value;
      };
      const rowFromWrite = (
        write: Parameters<typeof createCodexEntry>[0],
      ): CodexMatchRow => ({
        id: write.id,
        name: requireWriteString(write.name, "name"),
        type: requireWriteString(write.type, "type"),
        aliases: write.aliases ?? "[]",
        excludedAliases: write.excludedAliases ?? "[]",
      });
      const resultFromWrite = (
        write: Parameters<typeof createCodexEntry>[0],
      ): CodexEntryWriteResult => {
        const result = {
          ...mockEntries[0],
          id: write.id,
          projectId: write.projectId,
          type: write.type,
          name: write.name,
        } as CodexEntryWriteResult;
        Object.defineProperty(result, "__writeReceipt", {
          value: mockEntries[0].__writeReceipt,
          configurable: true,
        });
        return result;
      };

      mockListCodexEntries.mockResolvedValue([]);
      mockListCodexMatchTargets.mockImplementation(async () => rows);
      mockCreateCodexEntry
        .mockImplementationOnce((write) => {
          firstCreatedEntry = resultFromWrite(write);
          return firstCreatePending.then((entry) => {
            rows.push(rowFromWrite(write));
            return entry;
          });
        })
        .mockImplementation(async (write) => {
          secondCreatedEntry = resultFromWrite(write);
          rows.push(rowFromWrite(write));
          return secondCreatedEntry;
        });

      try {
        render(<CodexManagementPanel />);
        await waitFor(() =>
          expect(
            screen.getByTestId("codex-new-entry-button"),
          ).toBeInTheDocument(),
        );

        const button = screen.getByTestId("codex-new-entry-button");
        await user.click(button);
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1),
        );
        await user.click(button);

        expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1);

        releaseFirstCreate?.();
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(2),
        );
        expect(mockCreateCodexEntry.mock.calls[1]?.[0].name).toBe("Untitled 2");
      } finally {
        releaseFirstCreate?.();
        if (secondCreatedEntry) {
          await waitFor(() =>
            expect(useCodexStore.getState().selectedEntry?.id).toBe(
              secondCreatedEntry?.id,
            ),
          ).catch(() => undefined);
        }
        mockListCodexMatchTargets.mockReset();
        mockListCodexMatchTargets.mockResolvedValue([]);
        mockCreateCodexEntry.mockReset();
        mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      }
    });

    it("uses rows returned from the fresh match target read", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue([]);
      mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(
          screen.getByTestId("codex-new-entry-button"),
        ).toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(screen.getByTestId("codex-empty-state")).toBeInTheDocument(),
      );

      mockListCodexMatchTargets.mockResolvedValueOnce([
        {
          id: "existing-untitled",
          name: "Untitled",
          type: "lore",
          aliases: "[]",
          excludedAliases: "[]",
        },
      ]);
      try {
        await user.click(screen.getByTestId("codex-new-entry-button"));
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1),
        );
        expect(mockCreateCodexEntry.mock.calls[0]?.[0].name).toBe("Untitled 2");
      } finally {
        mockListCodexMatchTargets.mockReset();
        mockListCodexMatchTargets.mockResolvedValue([]);
        mockCreateCodexEntry.mockReset();
        mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      }
    });

    it("shows an error and does not create when the fresh read rejects", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue([]);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(
          screen.getByTestId("codex-new-entry-button"),
        ).toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(screen.getByTestId("codex-empty-state")).toBeInTheDocument(),
      );

      mockListCodexMatchTargets.mockRejectedValueOnce(
        new Error("match target read failed"),
      );
      try {
        await user.click(screen.getByTestId("codex-new-entry-button"));
        await waitFor(() =>
          expect(mockToastError).toHaveBeenCalledWith(
            i18next.t("codex.store.createFailed"),
          ),
        );
        expect(mockCreateCodexEntry).not.toHaveBeenCalled();
      } finally {
        mockListCodexMatchTargets.mockReset();
        mockListCodexMatchTargets.mockResolvedValue([]);
        mockCreateCodexEntry.mockReset();
        mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      }
    });

    it("keeps the queue moving after a failed create", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue([]);
      mockCreateCodexEntry
        .mockRejectedValueOnce(new Error("create failed"))
        .mockResolvedValueOnce(mockEntries[0]);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-empty-state")).toBeInTheDocument(),
      );

      const button = screen.getByTestId("codex-new-entry-button");
      try {
        await user.click(button);
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1),
        );
        await user.click(button);
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(2),
        );
        expect(mockCreateCodexEntry.mock.calls[1]?.[0].name).toBe("Untitled");
      } finally {
        mockCreateCodexEntry.mockReset();
        mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      }
    });

    it("does not create into another project when the project changes during the read", async () => {
      const user = userEvent.setup();
      const previousProjectId = getLoadedProjectId();
      mockListCodexEntries.mockResolvedValue([]);
      let readStarted = false;
      let finishRead: (rows: CodexMatchRow[]) => void = () => undefined;
      const pendingRead = new Promise<CodexMatchRow[]>((resolve) => {
        finishRead = resolve;
      });
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-empty-state")).toBeInTheDocument(),
      );
      mockListCodexMatchTargets.mockImplementationOnce(() => {
        readStarted = true;
        return pendingRead;
      });
      try {
        await user.click(screen.getByTestId("codex-new-entry-button"));
        await waitFor(() => expect(readStarted).toBe(true));
        publishCurrentProjectId("another-project");
        finishRead([]);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(mockCreateCodexEntry).not.toHaveBeenCalled();
      } finally {
        finishRead([]);
        publishCurrentProjectId(previousProjectId);
        mockCreateCodexEntry.mockReset();
        mockCreateCodexEntry.mockResolvedValue(mockEntries[0]);
      }
    });
  });

  describe("右クリックからの複製", () => {
    const source = {
      ...mockEntries[0],
      name: "アリス改",
      contextMode: "hidden",
      childrenBudget: "none",
    };
    let previousProjectId: string | null;

    beforeEach(() => {
      previousProjectId = getLoadedProjectId();
      publishCurrentProjectId(source.projectId);
      mockListCodexEntries.mockResolvedValue([mockEntries[0]]);
      vi.mocked(getCodexEntry).mockResolvedValue(source);
      mockCreateCodexEntry.mockResolvedValue({ ...source, id: "copy" });
    });

    afterEach(() => {
      publishCurrentProjectId(previousProjectId);
      vi.mocked(getCodexEntry).mockReset();
      vi.mocked(listPhasesByEntry).mockReset();
      mockCreateCodexEntry.mockReset();
    });

    async function duplicate() {
      render(<CodexManagementPanel />);
      fireEvent.contextMenu(await screen.findByTestId("codex-entry-codex-1"));
      await userEvent.click(
        await screen.findByTestId("entry-context-menu-duplicate"),
      );
    }

    it.each(["hidden", "unknown"])(
      "読み直した %s の項目の複製を hidden で作る",
      async (contextMode) => {
        vi.mocked(getCodexEntry).mockResolvedValueOnce({
          ...source,
          contextMode,
        });
        await duplicate();
        expect(getCodexEntry).toHaveBeenCalledWith(source.projectId, source.id);
        expect(listPhasesByEntry).toHaveBeenCalledWith(source.id);
        expect(mockCreateCodexEntry).toHaveBeenCalledExactlyOnceWith(
          {
            id: expect.any(String),
            projectId: source.projectId,
            type: source.type,
            name: "アリス改 (copy)",
            summary: source.summary,
            aliases: source.aliases,
            excludedAliases: source.excludedAliases,
            contextMode: "hidden",
            childrenBudget: "none",
          },
          { summaryForm: "stored" },
        );
      },
    );

    it.each([null, ""])("複製の概要が %j のときの指定", async (summary) => {
      vi.mocked(getCodexEntry).mockResolvedValueOnce({ ...source, summary });
      await duplicate();
      expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1);
      const [data, opts] = mockCreateCodexEntry.mock.calls[0];
      expect(data.summary).toBe(summary ?? undefined);
      expect(data).not.toHaveProperty("summaryForm");
      if (summary === null)
        expect(opts ?? {}).not.toHaveProperty("summaryForm");
      else expect(opts?.summaryForm).toBe("stored");
    });

    it("複製の作成が拒まれたら、一覧に加えず作成失敗を知らせる", async () => {
      vi.mocked(getCodexEntry).mockResolvedValueOnce({
        ...source,
        summary: '{"type": "doc"}',
      });
      mockCreateCodexEntry.mockRejectedValueOnce(new Error("invalid summary"));
      await duplicate();
      expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          i18next.t("codex.store.createFailed"),
        ),
      );
      expect(useCodexStore.getState().entries).toEqual([mockEntries[0]]);
    });

    it("項目を読めない場合は作らない", async () => {
      vi.mocked(getCodexEntry).mockRejectedValueOnce(new Error());
      await duplicate();
      expect(mockCreateCodexEntry).not.toHaveBeenCalled();
    });

    it("項目がない場合は作らない", async () => {
      vi.mocked(getCodexEntry).mockResolvedValueOnce(undefined);
      await duplicate();
      expect(mockCreateCodexEntry).not.toHaveBeenCalled();
    });

    it("段階を読めない場合は作らない", async () => {
      vi.mocked(listPhasesByEntry).mockRejectedValueOnce(new Error());
      await duplicate();
      expect(listPhasesByEntry).toHaveBeenCalledWith(source.id);
      expect(mockCreateCodexEntry).not.toHaveBeenCalled();
    });

    it("最後の段階の保存が失敗した項目は作らず、作成失敗を知らせる", async () => {
      vi.mocked(waitEntryStageWrites).mockResolvedValueOnce(false);
      await duplicate();
      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          i18next.t("codex.store.createFailed"),
        ),
      );
      expect(mockCreateCodexEntry).not.toHaveBeenCalled();
    });

    /** 手で解くまで終わらない保存。 */
    function holdUpdate() {
      let finish!: (persisted: boolean) => void;
      const update = vi.fn(
        () =>
          new Promise<{ persisted: boolean; version: number }>((resolve) => {
            finish = (persisted) => resolve({ persisted, version: 2 });
          }),
      );
      const previous = useCodexStore.getState().update;
      useCodexStore.setState({ update });
      return {
        update,
        finish: (persisted = true) => finish(persisted),
        restore: () => useCodexStore.setState({ update: previous }),
      };
    }
    const later = () => new Promise((resolve) => setTimeout(resolve, 20));
    async function openMenu() {
      fireEvent.contextMenu(await screen.findByTestId("codex-entry-codex-1"));
    }
    const clickMenu = async (testId: string) =>
      userEvent.click(await screen.findByTestId(testId));

    it("右クリックで種類を変えた直後の複製は、保存の後に作る", async () => {
      vi.mocked(listCodexTypes).mockResolvedValue([
        { slug: "location", label: "場所", color: "#888888" } as CodexType,
      ]);
      const held = holdUpdate();
      try {
        render(<CodexManagementPanel />);
        await openMenu();
        await clickMenu("entry-context-menu-change-type");
        await clickMenu("entry-context-menu-type-location");
        await waitFor(() => expect(held.update).toHaveBeenCalledTimes(1));
        await openMenu();
        await clickMenu("entry-context-menu-duplicate");
        await later();
        expect(mockCreateCodexEntry).not.toHaveBeenCalled();
        held.finish();
        await waitFor(() =>
          expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1),
        );
      } finally {
        held.restore();
        vi.mocked(listCodexTypes).mockResolvedValue([]);
      }
    });

    it("一覧の改名は保存の待ちに載る", async () => {
      const held = holdUpdate();
      try {
        render(<CodexManagementPanel />);
        await openMenu();
        await clickMenu("entry-context-menu-rename");
        const input = await screen.findByDisplayValue("アリス");
        fireEvent.change(input, { target: { value: "改めた名前" } });
        fireEvent.keyDown(input, { key: "Enter" });
        await waitFor(() => expect(held.update).toHaveBeenCalledTimes(1));
        let settled = false;
        const waiting = awaitPendingEditorWrites().then(() => {
          settled = true;
        });
        await later();
        expect(settled).toBe(false);
        held.finish();
        await waiting;
        expect(settled).toBe(true);
      } finally {
        held.restore();
      }
    });

    it("名前欄を打って右クリックした複製は、名前の保存が通らなければ作らない", async () => {
      vi.mocked(getCodexEntry).mockResolvedValue(mockEntries[0]);
      const held = holdUpdate();
      const user = userEvent.setup();
      try {
        render(<CodexManagementPanel />);
        await user.click(await screen.findByTestId("codex-entry-codex-1"));
        const input = await screen.findByTestId("codex-detail-name");
        await user.clear(input);
        await user.type(input, "打った名前");
        expect(held.update).not.toHaveBeenCalled();
        await user.pointer({
          keys: "[MouseRight]",
          target: screen.getByTestId("codex-entry-codex-1"),
        });
        await waitFor(() => expect(held.update).toHaveBeenCalledTimes(1));
        expect(held.update).toHaveBeenCalledWith(
          "codex-1",
          expect.objectContaining({ name: "打った名前" }),
          expect.anything(),
        );
        await user.click(
          await screen.findByTestId("entry-context-menu-duplicate"),
        );
        held.finish(false);
        await waitFor(() =>
          expect(mockToastError).toHaveBeenCalledWith(
            i18next.t("codex.store.createFailed"),
            { description: i18next.t("codex.store.updateFailed") },
          ),
        );
        expect(mockCreateCodexEntry).not.toHaveBeenCalled();
      } finally {
        held.restore();
      }
    });

    it("二度押しても写しは 1 つ", async () => {
      let finishRead!: () => void;
      vi.mocked(getCodexEntry).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = () => resolve(source);
          }),
      );
      await duplicate();
      await openMenu();
      await clickMenu("entry-context-menu-duplicate");
      await later();
      finishRead();
      await waitFor(() => expect(mockCreateCodexEntry).toHaveBeenCalled());
      await later();
      expect(mockCreateCodexEntry).toHaveBeenCalledTimes(1);
    });

    it.each([
      { conflict: true, key: "codex.store.editConflict" },
      { conflict: false, key: "codex.store.updateFailed" },
    ])(
      "保存が理由で断る時は、衝突の帯 $conflict に合う文を添える",
      async ({ conflict, key }) => {
        const remove = registerEntryCopySource("codex-1", {
          read: () => ({ name: "保存待ちの名前" }),
        });
        if (conflict) {
          registerExternalEditConflict("copy-conflict", {
            documentId: "codex-1",
            documentKind: "codex",
          });
        }
        try {
          await duplicate();
          await waitFor(() =>
            expect(mockToastError).toHaveBeenCalledWith(
              i18next.t("codex.store.createFailed"),
              { description: i18next.t(key) },
            ),
          );
          expect(mockCreateCodexEntry).not.toHaveBeenCalled();
        } finally {
          remove();
          unregisterExternalEditConflict("copy-conflict");
        }
      },
    );

    it.each([
      {
        label: "詳細欄に入力中なら選択を移さず、写しは一覧で見える",
        tag: false,
      },
      {
        label: "タグの絞り込み中に入力中なら、絞り込みを外して写しを出す",
        tag: true,
      },
    ])("$label", async ({ tag }) => {
      const entry = { ...mockEntries[0], tagsCache: '["札"]' };
      const copyRow = { ...entry, id: "copy", name: "写し", tagsCache: null };
      mockListCodexEntries.mockResolvedValue([entry]);
      vi.mocked(getCodexEntry).mockResolvedValue(entry);
      let finishCreate!: () => void;
      mockCreateCodexEntry.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCreate = () => resolve(copyRow);
          }),
      );
      const user = userEvent.setup();
      render(<CodexManagementPanel />);
      await user.click(await screen.findByTestId("codex-entry-codex-1"));
      if (tag) await user.click(screen.getByTestId("codex-tag-filter-札"));
      await openMenu();
      await clickMenu("entry-context-menu-duplicate");
      await waitFor(() => expect(mockCreateCodexEntry).toHaveBeenCalled());
      // 閉じた分類と絞り込みの、どちらの中にも写しを出す。
      if (!tag) {
        await user.click(screen.getByTestId("codex-category-group-character"));
        expect(screen.queryByTestId("codex-entry-codex-1")).toBeNull();
      }
      const input = screen.getByTestId("codex-detail-name");
      await user.type(input, "続き");
      finishCreate();
      expect(await screen.findByTestId("codex-entry-copy")).toBeInTheDocument();
      expect(useCodexStore.getState().selectedEntry?.id).toBe("codex-1");
      expect(input).toHaveFocus();
      expect(input).toHaveValue("アリス続き");
    });

    it.each([
      { label: "詳細欄に入力中", typing: true },
      { label: "入力していない", typing: false },
    ])(
      "押した後に絞り込んで写しが隠れる時は、絞り込みを外して写しを出す（$label）",
      async ({ typing }) => {
        const entry = { ...mockEntries[0], tagsCache: '["札"]' };
        const copyRow = { ...entry, id: "copy", name: "写し", tagsCache: null };
        mockListCodexEntries.mockResolvedValue([entry]);
        vi.mocked(getCodexEntry).mockResolvedValue(entry);
        let finishCreate!: () => void;
        mockCreateCodexEntry.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishCreate = () => resolve(copyRow);
            }),
        );
        const user = userEvent.setup();
        render(<CodexManagementPanel />);
        await user.click(await screen.findByTestId("codex-entry-codex-1"));
        await openMenu();
        await clickMenu("entry-context-menu-duplicate");
        await waitFor(() => expect(mockCreateCodexEntry).toHaveBeenCalled());
        // 押した後・完了前に絞り込んでから、完了を待つ。
        await user.click(screen.getByTestId("codex-tag-filter-札"));
        if (typing) {
          await user.type(screen.getByTestId("codex-detail-name"), "続き");
        }
        finishCreate();
        expect(
          await screen.findByTestId("codex-entry-copy"),
        ).toBeInTheDocument();
      },
    );

    it("押した後に絞り込んでも写しが見える時は、絞り込みをそのまま保つ", async () => {
      const entry = { ...mockEntries[0], tagsCache: '["札"]' };
      const other = { ...entry, id: "codex-2", name: "ボブ", tagsCache: null };
      const copyRow = { ...entry, id: "copy", name: "写し" };
      mockListCodexEntries.mockResolvedValue([entry, other]);
      vi.mocked(getCodexEntry).mockResolvedValue(entry);
      let finishCreate!: () => void;
      mockCreateCodexEntry.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishCreate = () => resolve(copyRow);
          }),
      );
      const user = userEvent.setup();
      render(<CodexManagementPanel />);
      await user.click(await screen.findByTestId("codex-entry-codex-1"));
      expect(screen.getByTestId("codex-entry-codex-2")).toBeInTheDocument();
      await openMenu();
      await clickMenu("entry-context-menu-duplicate");
      await waitFor(() => expect(mockCreateCodexEntry).toHaveBeenCalled());
      // 押した後・完了前に絞り込む。写しは札を持つので、札のない項目は隠れたまま。
      await user.click(screen.getByTestId("codex-tag-filter-札"));
      expect(screen.queryByTestId("codex-entry-codex-2")).toBeNull();
      await user.type(screen.getByTestId("codex-detail-name"), "続き");
      finishCreate();
      expect(await screen.findByTestId("codex-entry-copy")).toBeInTheDocument();
      expect(screen.queryByTestId("codex-entry-codex-2")).toBeNull();
    });

    it.each(["作品", "作業場"])(
      "段階の読込中に%sが変わった場合は作らない",
      async (scope) => {
        const workspace = getCurrentWorkspaceIdentity();
        vi.mocked(listPhasesByEntry).mockImplementationOnce(async () => {
          if (scope === "作品") publishCurrentProjectId("another-project");
          else setCurrentWorkspaceIdentity({ path: "other", openRevision: 1 });
          return [];
        });
        try {
          await duplicate();
          expect(listPhasesByEntry).toHaveBeenCalledWith(source.id);
          expect(mockCreateCodexEntry).not.toHaveBeenCalled();
        } finally {
          setCurrentWorkspaceIdentity(workspace);
        }
      },
    );
  });

  // --- Search bar ---

  describe("Inline search bar", () => {
    it("renders search bar in list panel", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-search-input")).toBeInTheDocument(),
      );
    });

    it("filters entries when search query is typed", async () => {
      const user = userEvent.setup();
      const { searchCodexEntries } = await import("./search");
      vi.mocked(searchCodexEntries).mockResolvedValue([mockEntries[0]]);
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );

      await user.type(screen.getByTestId("codex-search-input"), "アリス");

      await waitFor(() => {
        expect(useCodexStore.getState().searchQuery).toBe("アリス");
      });
    });

    it("clears search when Escape is pressed", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(screen.getByTestId("codex-search-input")).toBeInTheDocument(),
      );

      const input = screen.getByTestId("codex-search-input");
      await user.type(input, "テスト");
      await user.keyboard("{Escape}");

      expect(input).toHaveValue("");
    });
  });

  // --- Sort options ---

  describe("Sort options", () => {
    it("shows sort selector in header", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);
      await waitFor(() =>
        expect(screen.getByTestId("codex-sort-selector")).toBeInTheDocument(),
      );
    });

    it("sorts entries by name descending when Z→A is selected", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );

      await user.selectOptions(
        screen.getByTestId("codex-sort-selector"),
        "name-desc",
      );

      // After sort change, the store sort order should be updated
      await waitFor(() =>
        expect(useCodexStore.getState().sortOrder).toBe("name-desc"),
      );
    });

    it("shows category group headers when sort is category", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      useCodexStore.setState({ entries: mockEntries, sortOrder: "category" });
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(
          screen.getByTestId("codex-category-group-character"),
        ).toBeInTheDocument(),
      );
      expect(
        screen.getByTestId("codex-category-group-location"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("codex-category-group-item"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("codex-category-group-lore"),
      ).toBeInTheDocument();
    });

    it("shows entries under their category group", async () => {
      mockListCodexEntries.mockResolvedValue(mockEntries);
      useCodexStore.setState({ entries: mockEntries, sortOrder: "category" });
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );
      expect(screen.getByText("不思議の国")).toBeInTheDocument();
      expect(screen.getByText("魔法の鍵")).toBeInTheDocument();
      expect(screen.getByText("古代魔法")).toBeInTheDocument();
    });

    it("collapses group when header is clicked", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);
      useCodexStore.setState({ entries: mockEntries, sortOrder: "category" });
      render(<CodexManagementPanel />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );
      // Click to collapse Character group
      await user.click(screen.getByTestId("codex-category-group-character"));
      expect(
        screen.queryByTestId("codex-entry-codex-1"),
      ).not.toBeInTheDocument();
    });
  });

  // --- Responsive stack mode ---

  describe("Responsive stack mode", () => {
    it("shows back button in detail view when in stack mode", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);

      // Simulate narrow panel width by setting stack mode
      useCodexStore.setState({
        entries: mockEntries,
        searchQuery: "",
        filterType: null,
        isLoading: false,
        sortOrder: "name-asc",
      });

      render(<CodexManagementPanel initialStackMode={true} />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );

      await user.click(screen.getByTestId("codex-entry-codex-1"));

      await waitFor(() =>
        expect(screen.getByTestId("codex-back-button")).toBeInTheDocument(),
      );
    });

    it("returns to list when back button is clicked in stack mode", async () => {
      const user = userEvent.setup();
      mockListCodexEntries.mockResolvedValue(mockEntries);

      useCodexStore.setState({
        entries: mockEntries,
        searchQuery: "",
        filterType: null,
        isLoading: false,
        sortOrder: "name-asc",
      });

      render(<CodexManagementPanel initialStackMode={true} />);

      await waitFor(() =>
        expect(screen.getByText("アリス")).toBeInTheDocument(),
      );

      await user.click(screen.getByTestId("codex-entry-codex-1"));

      await waitFor(() =>
        expect(screen.getByTestId("codex-back-button")).toBeInTheDocument(),
      );

      await user.click(screen.getByTestId("codex-back-button"));

      await waitFor(() =>
        expect(screen.getByTestId("codex-list-panel")).toBeInTheDocument(),
      );
    });
  });
});
