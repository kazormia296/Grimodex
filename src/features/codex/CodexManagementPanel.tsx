import {
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useRef,
  useMemo,
  type KeyboardEvent,
} from "react";
import { Search, Plus } from "lucide-react";
import { shallow } from "zustand/shallow";
import type { SlotPanelProps } from "@/features/layout/layoutTypes";
import { PanelHeader } from "@/features/layout/PanelHeader";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ResizablePanelGroup,
  ResizablePanel,
  ResizableHandle,
} from "@/components/ui/resizable";
import {
  useCodexStore,
  watchEntryActionBase,
  type CodexSortOrder,
} from "./codexStore";
import { listCodexMatchTargets } from "./api";
import {
  buildDuplicateCodexEntry,
  DuplicateSourceUnsettledError,
} from "./buildDuplicateCodexEntry";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";
import { isEntryUnverified } from "./entryExclusion";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { collectTakenSurfaces, pickUntitledName } from "./newEntryName";
import { toast } from "sonner";
import { CodexIntegrityReport } from "./CodexIntegrityReport";
import { CodexCandidatesReport } from "./CodexCandidatesReport";
import { sortEntries, CODEX_SORT_OPTIONS } from "./codexSort";
import type { CodexEntry, CodexEntryType, CodexMatchRow } from "./api";
import { ensureBuiltinTypes, listCodexTypes } from "./typeApi";
import type { CodexType } from "./typeApi";
import { getTypeLabel } from "@/features/chat/utils/typeLabels";
import { useCodexHighlightStore } from "@/features/editor/codexHighlightStore";
import { CodexDetailContent } from "./components/CodexDetailContent";
import { CodexWideBodyInCenterNotice } from "./components/CodexWideBodyInCenterNotice";
import { useCodexOpenInCenterTab } from "./useCodexOpenInCenterTab";
import { useCodexEditLock } from "./multiwindow/codexEditLockStore";
import { CodexEditLockBanner } from "./multiwindow/CodexEditLockBanner";
import { EntryCard, parseTags, type EntryRename } from "./components/EntryCard";
import { EntryContextMenu } from "./components/EntryContextMenu";
import { CategoryGroupHeader } from "./components/CategoryGroupHeader";
import { TagFilterBar } from "./components/TagFilterBar";
import { CodexCommandPalette } from "./components/CodexCommandPalette";
import { RenamePropagationDialog } from "./rename/RenamePropagationDialog";
import { AnimatePresence } from "motion/react";
import { ListRowSkeletonList } from "@/components/ui/skeleton-patterns";
import { buildCrossReferenceReport } from "./crossReference";
import * as chatApi from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import { useTabStore } from "@/features/editor/tabStore";
import { EditorPane } from "@/features/editor/EditorPane";
import { useMatrixStore } from "@/features/matrix/matrixStore";
import { useDropTarget } from "@/features/trash-bin/useDropTarget";
import {
  getCurrentProjectId,
  getCurrentProjectLanguage,
} from "@/features/project/projectStore";

let newEntryQueue: Promise<unknown> = Promise.resolve();
/** 複製の保存待ちの間の項目。同じ項目の複製は重ねない。 */
const duplicatingIds = new Set<string>();

/** 項目が、タグの絞り込みに入るか。絞り込みが空なら、どの項目も入る。 */
function matchesTagFilter(
  entry: Pick<CodexEntry, "tagsCache">,
  selectedTags: ReadonlySet<string>,
): boolean {
  if (selectedTags.size === 0) return true;
  const tags = parseTags(entry.tagsCache).map((t) => t.name);
  return [...selectedTags].some((tag) => tags.includes(tag));
}

function runNewEntryInOrder<T>(task: () => Promise<T>): Promise<T> {
  const run = newEntryQueue.then(task, task);
  newEntryQueue = run.catch(() => undefined);
  return run;
}

// Fallback colors for when types haven't loaded yet
const FALLBACK_TYPE_COLORS: Record<string, string> = {
  character: "#6B7ADB",
  location: "#5BAD8F",
  item: "#C27D3C",
  lore: "#9B6BB5",
};

// 表示は開始時の行に固定し、照合と履歴に使う行だけをこの窓の保存通知で進める。
function useEntryActionBase(opened: CodexEntry | null | undefined) {
  const base = useRef(opened);
  useLayoutEffect(() => {
    base.current = opened;
    if (!opened) return;
    return watchEntryActionBase(opened, (_, written) => {
      base.current = written;
    });
  }, [opened]);
  return base;
}

function selectedActionBase(state: ReturnType<typeof useCodexStore.getState>) {
  const { selectedEntry, selectedActionBase: base } = state;
  return base &&
    base.id === selectedEntry?.id &&
    base.projectId === selectedEntry.projectId
    ? base
    : selectedEntry;
}

function useEntryMenu() {
  const [contextMenu, setContextMenu] = useState<{
    entry: CodexEntry;
    selection?: CodexEntry;
    x: number;
    y: number;
  } | null>(null);
  // 改名は一覧の行、選択項目の削除と種類変更は選択時の行で始める。
  const renameBase = useEntryActionBase(contextMenu?.entry);
  const selectionBase = useEntryActionBase(contextMenu?.selection);
  const openMenu = (event: React.MouseEvent, entry: CodexEntry) => {
    event.preventDefault();
    const selected = selectedActionBase(useCodexStore.getState());
    setContextMenu({
      entry,
      selection:
        selected?.id === entry.id &&
        selected.projectId === entry.projectId &&
        selected.version !== entry.version
          ? selected
          : undefined,
      x: event.clientX,
      y: event.clientY,
    });
  };
  return {
    contextMenu,
    setContextMenu,
    openMenu,
    renameBase,
    menuBase: contextMenu?.selection ? selectionBase : renameBase,
  };
}

// --- Virtualized Entry List (for non-category sorts) ---

function VirtualizedEntryList({
  entries,
  isLoading,
  selectedEntry,
  onSelect,
  onDelete,
  onDuplicate,
  onFindInScenes,
  onChangeType,
  onPinToChat,
  codexTypes,
  searchQuery = "",
  rename,
  onStartRename,
  scrollToEntryId,
  onScrollComplete,
  customSets,
  onAddToCustomSet,
}: {
  entries: CodexEntry[];
  isLoading: boolean;
  selectedEntry: CodexEntry | null;
  onSelect: (entry: CodexEntry) => void;
  onDelete: (entry: CodexEntry) => void;
  onDuplicate: (id: string) => void;
  onFindInScenes: (id: string) => void;
  onChangeType: (entry: CodexEntry, newType: string) => void;
  onPinToChat?: (id: string) => void;
  codexTypes: CodexType[];
  searchQuery?: string;
  rename?: EntryRename;
  onStartRename?: (entry: CodexEntry) => void;
  scrollToEntryId?: string | null;
  onScrollComplete?: () => void;
  customSets?: Array<{ id: string; name: string }>;
  onAddToCustomSet?: (setId: string, entryId: string) => void;
}) {
  const { t } = useTranslation();
  const parentRef = useRef<HTMLDivElement>(null);
  const { contextMenu, setContextMenu, openMenu, renameBase, menuBase } =
    useEntryMenu();
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 52,
    overscan: 5,
  });

  useEffect(() => {
    if (!scrollToEntryId) return;
    const idx = entries.findIndex((e) => e.id === scrollToEntryId);
    if (idx !== -1) {
      // "auto" scrolls the minimum amount (nearest edge) and no-ops when the
      // target is already visible — matches the category list's block:"nearest"
      // and avoids jumping the item to the top on every arrow-key press.
      virtualizer.scrollToIndex(idx, { align: "auto", behavior: "smooth" });
    }
    onScrollComplete?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToEntryId]);

  if (isLoading) {
    return (
      <ListRowSkeletonList
        testId="codex-list-loading"
        className="flex-1 overflow-hidden"
      />
    );
  }

  if (entries.length === 0) {
    return (
      <div
        data-testid="codex-empty-state"
        className="flex-1 p-3 text-center text-xs text-muted-foreground"
      >
        {t("codex.empty")}
      </div>
    );
  }

  return (
    <div ref={parentRef} className="flex-1 overflow-y-auto gx-corner-scroll">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          width: "100%",
          position: "relative",
        }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const entry = entries[virtualItem.index];
          return (
            <div
              key={entry.id}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                height: `${virtualItem.size}px`,
                transform: `translateY(${virtualItem.start}px)`,
              }}
            >
              <EntryCard
                entry={entry}
                isSelected={selectedEntry?.id === entry.id}
                onSelect={() => onSelect(entry)}
                onContextMenu={(e) => openMenu(e, entry)}
                searchQuery={searchQuery}
                rename={rename?.id === entry.id ? rename : undefined}
              />
            </div>
          );
        })}
      </div>
      {contextMenu && (
        <EntryContextMenu
          entry={contextMenu.entry}
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          onDelete={() => onDelete(menuBase.current ?? contextMenu.entry)}
          onRename={() =>
            onStartRename?.(renameBase.current ?? contextMenu.entry)
          }
          onDuplicate={onDuplicate}
          onFindInScenes={onFindInScenes}
          onChangeType={(entry, newType) =>
            onChangeType(menuBase.current ?? entry, newType)
          }
          onPinToChat={
            onPinToChat
              ? (id) => {
                  onPinToChat(id);
                  setContextMenu(null);
                }
              : undefined
          }
          codexTypes={codexTypes}
          customSets={customSets}
          onAddToCustomSet={
            onAddToCustomSet && contextMenu
              ? (setId) => {
                  onAddToCustomSet(setId, contextMenu.entry.id);
                  setContextMenu(null);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

// --- Category Grouped List ---

function CategoryGroupedList({
  entries,
  isLoading,
  selectedEntry,
  onSelect,
  onDelete,
  onDuplicate,
  onFindInScenes,
  onChangeType,
  onPinToChat,
  codexTypes,
  rename,
  onStartRename,
  scrollToEntryId,
  onScrollComplete,
  customSets,
  onAddToCustomSet,
}: {
  entries: CodexEntry[];
  isLoading: boolean;
  selectedEntry: CodexEntry | null;
  onSelect: (entry: CodexEntry) => void;
  onDelete: (entry: CodexEntry) => void;
  onDuplicate: (id: string) => void;
  onFindInScenes: (id: string) => void;
  onChangeType: (entry: CodexEntry, newType: string) => void;
  onPinToChat?: (id: string) => void;
  codexTypes: CodexType[];
  rename?: EntryRename;
  onStartRename?: (entry: CodexEntry) => void;
  scrollToEntryId?: string | null;
  onScrollComplete?: () => void;
  customSets?: Array<{ id: string; name: string }>;
  onAddToCustomSet?: (setId: string, entryId: string) => void;
}) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const { contextMenu, setContextMenu, openMenu, renameBase, menuBase } =
    useEntryMenu();
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>(
    {},
  );
  const typeColorMap = useCodexHighlightStore((s) => s.typeColorMap);

  // Group entries by type, ordered by codexTypes sortOrder
  const groups = useMemo(() => {
    const byType = new Map<string, CodexEntry[]>();
    for (const entry of entries) {
      if (!byType.has(entry.type)) byType.set(entry.type, []);
      byType.get(entry.type)!.push(entry);
    }

    // Sort each group's entries by name
    for (const grpEntries of byType.values()) {
      grpEntries.sort((a, b) => a.name.localeCompare(b.name, "ja"));
    }

    // Order groups by codexTypes.sortOrder; types not in codexTypes go last
    const typeOrder = new Map(
      codexTypes.map((t, i) => [t.slug, t.sortOrder ?? i]),
    );

    return [...byType.entries()]
      .sort(([aSlug], [bSlug]) => {
        const aOrd = typeOrder.get(aSlug) ?? 9999;
        const bOrd = typeOrder.get(bSlug) ?? 9999;
        return aOrd - bOrd;
      })
      .map(([typeSlug, grpEntries]) => {
        const codexType = codexTypes.find((t) => t.slug === typeSlug);
        const resolvedColor = typeColorMap[typeSlug];
        return {
          slug: typeSlug,
          label: codexType?.isBuiltin
            ? getTypeLabel(typeSlug)
            : (codexType?.label ??
              t(`codex.${typeSlug}`, { defaultValue: typeSlug })),
          color:
            resolvedColor?.fg ??
            codexType?.color ??
            FALLBACK_TYPE_COLORS[typeSlug] ??
            "#888888",
          entries: grpEntries,
        };
      });
  }, [entries, codexTypes, typeColorMap, t]);

  const isExpanded = useCallback(
    (slug: string) => expandedGroups[slug] !== false, // default: expanded
    [expandedGroups],
  );

  const toggleGroup = useCallback(
    (slug: string) => {
      setExpandedGroups((prev) => ({ ...prev, [slug]: !isExpanded(slug) }));
    },
    [isExpanded],
  );

  const pendingScrollRef = useRef<string | null>(null);

  useEffect(() => {
    if (!scrollToEntryId) return;
    const targetEntry = entries.find((e) => e.id === scrollToEntryId);
    if (targetEntry) {
      setExpandedGroups((prev) => {
        if (prev[targetEntry.type] === false) {
          return { ...prev, [targetEntry.type]: true };
        }
        return prev;
      });
    }
    pendingScrollRef.current = scrollToEntryId;
    onScrollComplete?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToEntryId]);

  // After every render, execute pending scroll (retries after group expansion re-render)
  useEffect(() => {
    if (!pendingScrollRef.current) return;
    const el = containerRef.current?.querySelector(
      `[data-testid="codex-entry-${pendingScrollRef.current}"]`,
    );
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      pendingScrollRef.current = null;
    }
  });

  if (isLoading) {
    return (
      <ListRowSkeletonList
        testId="codex-category-list-loading"
        className="flex-1 overflow-hidden"
      />
    );
  }

  if (entries.length === 0) {
    return (
      <div
        data-testid="codex-empty-state"
        className="flex-1 p-3 text-center text-xs text-muted-foreground"
      >
        {t("codex.empty")}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="flex-1 overflow-y-auto gx-corner-scroll">
      {groups.map((group) => (
        <div key={group.slug}>
          <CategoryGroupHeader
            type={group.slug}
            label={group.label}
            color={group.color}
            count={group.entries.length}
            isExpanded={isExpanded(group.slug)}
            onToggle={() => toggleGroup(group.slug)}
          />
          {isExpanded(group.slug) &&
            group.entries.map((entry) => (
              <EntryCard
                key={entry.id}
                entry={entry}
                isSelected={selectedEntry?.id === entry.id}
                onSelect={() => onSelect(entry)}
                onContextMenu={(e) => openMenu(e, entry)}
                rename={rename?.id === entry.id ? rename : undefined}
              />
            ))}
        </div>
      ))}
      {contextMenu && (
        <EntryContextMenu
          entry={contextMenu.entry}
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          onDelete={() => onDelete(menuBase.current ?? contextMenu.entry)}
          onRename={() =>
            onStartRename?.(renameBase.current ?? contextMenu.entry)
          }
          onDuplicate={onDuplicate}
          onFindInScenes={onFindInScenes}
          onChangeType={(entry, newType) =>
            onChangeType(menuBase.current ?? entry, newType)
          }
          onPinToChat={
            onPinToChat
              ? (id) => {
                  onPinToChat(id);
                  setContextMenu(null);
                }
              : undefined
          }
          codexTypes={codexTypes}
          customSets={customSets}
          onAddToCustomSet={
            onAddToCustomSet && contextMenu
              ? (setId) => {
                  onAddToCustomSet(setId, contextMenu.entry.id);
                  setContextMenu(null);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

// --- Sort utility (for non-category sorts) ---

// sortEntries is imported from ./codexSort

// --- Main Panel ---

// SlotPanelProps を継承する。isActive 自体はこのパネルでは未使用だが、
// PANEL_COMPONENT_MAP の FunctionComponent<SlotPanelProps> 型に対し
// weak-type ルール (全 optional な型は共通プロパティ必須) を満たすために必要。
interface CodexManagementPanelProps extends SlotPanelProps {
  /** For testing: force stack mode (normally detected from panel width) */
  initialStackMode?: boolean;
}

interface RenameTarget {
  entry: CodexEntry;
  authority: MutationAuthority;
  draft?: { value: string; lastAttempt: string; base: CodexEntry };
}

export function CodexManagementPanel({
  initialStackMode = false,
}: CodexManagementPanelProps = {}) {
  const { t } = useTranslation();

  const SORT_OPTIONS = CODEX_SORT_OPTIONS.map((opt) => ({
    ...opt,
    label: t(opt.key),
  }));

  const listed = useCodexStore((s) => s.entries);
  const codexTypes = useCodexStore((s) => s.types);
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const failedRename = useRef<RenameTarget | null>(null);
  const renamingEntry = renameTarget?.entry;
  // 入力中は改名欄の初期値と所属グループを維持する。
  const entries = useMemo(
    () =>
      renamingEntry
        ? listed.map((row) =>
            row.id === renamingEntry.id ? renamingEntry : row,
          )
        : listed,
    [listed, renamingEntry],
  );
  const previewPhaseByEntry = useCodexStore((s) => s.previewPhaseByEntry);
  const filterType = useCodexStore((s) => s.filterType);
  const sortOrder = useCodexStore((s) => s.sortOrder);
  const isLoading = useCodexStore((s) => s.isLoading);
  const ensureEntriesLoaded = useCodexStore((s) => s.ensureEntriesLoaded);
  const pendingEntryId = useCodexStore((s) => s.pendingEntryId);
  const clearPendingEntry = useCodexStore((s) => s.clearPendingEntry);
  const searchStore = useCodexStore((s) => s.search);
  const remove = useCodexStore((s) => s.remove);
  const create = useCodexStore((s) => s.create);
  const update = useCodexStore((s) => s.update);
  const setFilterType = useCodexStore((s) => s.setFilterType);
  const setSort = useCodexStore((s) => s.setSort);

  // 選択中エントリはストアに持たせる。プリセット切替で配置から外れたり
  // パネルを閉じたりして subtree が unmount されても選択を保持するため
  // （local state だと失われる）。
  const selected = useCodexStore((s) => s.selectedEntry);
  const selectedBase = useCodexStore(selectedActionBase);
  // 一覧だけを読み直した時も詳細欄には新しい行を表示する。
  const selectedEntry =
    selected &&
    !isEntryUnverified(selected.id) &&
    !hasExternalEditConflictForId(selected.id)
      ? (listed.find(
          (row) =>
            row.id === selected.id &&
            row.projectId === selected.projectId &&
            row.version > selected.version,
        ) ?? selected)
      : selected;
  const setSelectedEntry = useCodexStore((s) => s.setSelectedEntry);
  // 別窓と同一 entry を編集中なら read-only にする advisory lock（先勝ち）。
  const canEditSelected = useCodexEditLock(selectedEntry?.id ?? null);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [isStackMode, setIsStackMode] = useState(initialStackMode);
  const [isWideMode, setIsWideMode] = useState(false);
  // 幅は 1200px 以上。詳細欄があれば、その保存の後に isWideMode にする。
  const [fitsWide, setFitsWide] = useState(false);
  const fitsWideRef = useRef(false);
  const [showDetail, setShowDetail] = useState(false);
  // Keep the detail tab shared while the selected Codex entry changes.
  const [activeDetailTab, setActiveDetailTab] = useState("details");
  // S1: tag filter
  const [allTags, setAllTags] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<Set<string>>(new Set());
  // M1: reference count cache
  const [refCountMap, setRefCountMap] = useState<Map<string, number>>(
    new Map(),
  );
  const [, setRefCountLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CodexEntry | null>(null);
  const deleteBase = useEntryActionBase(deleteTarget);
  const renameBase = useEntryActionBase(
    renameTarget?.draft?.base ?? renamingEntry,
  );
  // S3: active chat session
  const activeSessionId = useChatStore((s) => s.activeSessionId);

  // Matrix custom sets (for "Add to Matrix Custom" context menu item)
  const matrixCustomSets = useMatrixStore((s) => s.customSets);

  const [scrollToEntryId, setScrollToEntryId] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const trashDropRef = useDropTarget("codex-panel", "codex-panel");
  const setRootRef = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el;
      trashDropRef.current = el;
    },
    [trashDropRef],
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clean up debounce timer on unmount
  useEffect(() => {
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  useEffect(() => {
    // mount eager load: 同時 mount のクエリ重複は store 側で dedup される
    ensureEntriesLoaded();
  }, [ensureEntriesLoaded]);

  const matchesDetail = useRef<((row: CodexEntry) => boolean) | null>(null);
  const handleSelectEntry = useCallback(
    (entry: CodexEntry, tab?: string) => {
      if (tab !== undefined) setActiveDetailTab(tab);
      if (isStackMode) setShowDetail(true);
      const base = selectedActionBase(useCodexStore.getState());
      if (
        (!isStackMode || showDetail) &&
        base?.id === entry.id &&
        base.projectId === entry.projectId &&
        base.version !== entry.version
      ) {
        if (isEntryUnverified(entry.id)) {
          void useCodexStore.getState().loadEntries({ afterWrite: () => true });
          return;
        }
        const { name, version, updatedAt } = entry;
        if (
          !shallow({ ...base, name, version, updatedAt }, entry) ||
          !matchesDetail.current?.(entry)
        )
          return;
      }
      setSelectedEntry(entry);
    },
    [isStackMode, showDetail, setSelectedEntry],
  );

  // Handle external entry selection request (e.g. from CodexQuick panel click)
  useEffect(() => {
    if (!pendingEntryId) return;
    const entry = entries.find((e) => e.id === pendingEntryId);
    if (!entry) return; // wait for entries to load
    handleSelectEntry(entry);
    setScrollToEntryId(pendingEntryId);
    clearPendingEntry();
  }, [pendingEntryId, entries, handleSelectEntry, clearPendingEntry]);

  // 組み込みタイプの補完（言語の付け替えを含む）。一覧はストアの値を使う。
  useEffect(() => {
    // 補完が実際に書いた時だけ、種類の一覧を読み直す（一覧の読込みは外さない）。
    const projectId = getCurrentProjectId();
    let active = true;
    void ensureBuiltinTypes(projectId, getCurrentProjectLanguage())
      .then(async (wrote) => {
        if (!wrote || !active || getCurrentProjectId() !== projectId) return;
        const types = await listCodexTypes(projectId);
        if (!active || getCurrentProjectId() !== projectId) return;
        useCodexStore.setState({ types });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // S1: collect all unique tag names from entries
  useEffect(() => {
    const tagSet = new Set<string>();
    for (const entry of entries) {
      for (const tag of parseTags(entry.tagsCache)) {
        tagSet.add(tag.name);
      }
    }
    setAllTags([...tagSet].sort());
  }, [entries]);

  // M1: load reference counts when sort changes to most-referenced
  useEffect(() => {
    if (sortOrder !== "most-referenced") return;
    setRefCountLoading(true);
    buildCrossReferenceReport()
      .then((report) => {
        const map = new Map<string, number>();
        for (const item of report) {
          map.set(
            item.entryId,
            item.scenes.reduce((sum, s) => sum + s.count, 0),
          );
        }
        setRefCountMap(map);
      })
      .catch(() => setRefCountMap(new Map()))
      .finally(() => setRefCountLoading(false));
  }, [sortOrder]);

  // Responsive: observe container width for stack/split switching
  useEffect(() => {
    if (initialStackMode) return;
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      setIsStackMode(width < 400);
      const wide = width >= 1200;
      fitsWideRef.current = wide;
      setFitsWide(wide);
      if (!wide) setIsWideMode(false);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [initialStackMode]);

  // 詳細欄が無ければ、保存を待たずに広い表示にする。
  useEffect(() => {
    if (fitsWide && !selectedEntry) setIsWideMode(true);
  }, [fitsWide, selectedEntry]);
  const handleCenterReady = useCallback(() => {
    if (fitsWideRef.current) setIsWideMode(true);
  }, []);
  const detailCenter = isWideMode ? "mounted" : fitsWide ? "preparing" : "none";
  const { tab: centerTab, claimed: centerClaimed } = useCodexOpenInCenterTab(
    isWideMode ? selectedEntry?.id : undefined,
  );

  const startRename = useCallback((entry: CodexEntry) => {
    if (
      !containerRef.current?.querySelector(
        `[data-testid="codex-entry-${CSS.escape(entry.id)}"]`,
      )
    )
      return;
    const failed = failedRename.current;
    setRenameTarget(
      failed?.entry.id === entry.id &&
        failed.entry.projectId === entry.projectId &&
        isCurrentMutationAuthority(failed.authority)
        ? { ...failed, entry }
        : {
            entry,
            authority: captureMutationAuthority(
              entry.projectId,
              getCurrentProjectId,
            ),
          },
    );
  }, []);

  // S1: tag-filtered entries
  const tagFilteredEntries = useMemo(() => {
    if (selectedTags.size === 0) return entries;
    return entries.filter((e) => matchesTagFilter(e, selectedTags));
  }, [entries, selectedTags]);

  // Sorted entries (client-side, only for non-category sorts)
  const sortedEntries = useMemo(
    () =>
      sortOrder === "category"
        ? tagFilteredEntries
        : sortEntries(tagFilteredEntries, sortOrder, refCountMap),
    [tagFilteredEntries, sortOrder, refCountMap],
  );

  // Flat entry list in visual order for keyboard navigation
  const navigableEntries = useMemo(() => {
    if (sortOrder !== "category") return sortedEntries;
    // Category mode: reproduce the same order as CategoryGroupedList
    const base =
      searchQuery === "" && filterType === null && selectedTags.size === 0
        ? entries
        : tagFilteredEntries;
    const byType = new Map<string, CodexEntry[]>();
    for (const entry of base) {
      if (!byType.has(entry.type)) byType.set(entry.type, []);
      byType.get(entry.type)!.push(entry);
    }
    for (const grpEntries of byType.values()) {
      grpEntries.sort((a, b) => a.name.localeCompare(b.name, "ja"));
    }
    const typeOrder = new Map(
      codexTypes.map((ct, i) => [ct.slug, ct.sortOrder ?? i]),
    );
    return [...byType.entries()]
      .sort(
        ([aSlug], [bSlug]) =>
          (typeOrder.get(aSlug) ?? 9999) - (typeOrder.get(bSlug) ?? 9999),
      )
      .flatMap(([, grpEntries]) => grpEntries);
  }, [
    sortOrder,
    sortedEntries,
    entries,
    tagFilteredEntries,
    searchQuery,
    filterType,
    selectedTags,
    codexTypes,
  ]);

  // Ctrl+K / Ctrl+F / ↑↓ / F2 / Delete shortcuts
  useEffect(() => {
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      // Only handle when focus is inside this panel
      if (!containerRef.current?.contains(document.activeElement)) return;

      if ((e.ctrlKey || e.metaKey) && e.key === "k") {
        e.preventDefault();
        setShowCommandPalette((prev) => !prev);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        // Don't intercept while editing text in an input/textarea/contenteditable
        const ae = document.activeElement as HTMLElement | null;
        if (
          ae?.tagName === "INPUT" ||
          ae?.tagName === "TEXTAREA" ||
          ae?.contentEditable === "true"
        )
          return;
        if (navigableEntries.length === 0) return;
        const idx = selectedEntry
          ? navigableEntries.findIndex((e) => e.id === selectedEntry.id)
          : -1;
        const next =
          e.key === "ArrowDown"
            ? Math.min(idx + 1, navigableEntries.length - 1)
            : Math.max(idx - 1, 0);
        const nextEntry = navigableEntries[next];
        handleSelectEntry(nextEntry);
        // Keep the newly-selected entry in view (the list scrolls itself via
        // scrollToEntryId; without this the selection can move off-screen).
        setScrollToEntryId(nextEntry.id);
        e.preventDefault();
        return;
      }
      if (e.key === "F2" && selectedEntry && !renamingEntry) {
        const entry = navigableEntries.find(
          (row) => row.id === selectedEntry.id,
        );
        if (entry) startRename(entry);
        return;
      }
      if (
        e.key === "Delete" &&
        selectedBase &&
        !renamingEntry &&
        !deleteTarget
      ) {
        // Don't intercept Delete while editing text in an input/textarea/contenteditable
        const ae = document.activeElement as HTMLElement | null;
        if (
          ae?.tagName === "INPUT" ||
          ae?.tagName === "TEXTAREA" ||
          ae?.contentEditable === "true"
        )
          return;
        setDeleteTarget(selectedBase);
        return;
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    navigableEntries,
    selectedEntry,
    selectedBase,
    renamingEntry,
    deleteTarget,
    startRename,
    handleSelectEntry,
  ]);

  // Debounced search (300ms)
  const handleSearchChange = useCallback(
    (value: string) => {
      setSearchQuery(value);
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      searchTimerRef.current = setTimeout(() => {
        void searchStore(value);
      }, 300);
    },
    [searchStore],
  );

  const handleSearchKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Escape") {
        setSearchQuery("");
        void searchStore("");
      }
    },
    [searchStore],
  );

  const handleFilterClick = useCallback(
    (value: CodexEntryType | "all") => {
      setFilterType(value === "all" ? null : value);
    },
    [setFilterType],
  );

  const handleNewEntry = useCallback(
    () =>
      runNewEntryInOrder(async () => {
        const projectId = getCurrentProjectId();
        let rows: CodexMatchRow[];
        try {
          rows = await listCodexMatchTargets(projectId);
        } catch {
          toast.error(t("codex.store.createFailed"));
          return;
        }
        if (getCurrentProjectId() !== projectId) return;

        // 作成の失敗は codexStore.create が通知する。ここで受けて、直列化の列を止めない。
        const entry = await create({
          type: "character",
          name: pickUntitledName(collectTakenSurfaces(rows)),
        }).catch(() => undefined);
        if (!entry) return;
        setActiveDetailTab("details");
        setSelectedEntry(entry);
        setScrollToEntryId(entry.id);
        if (isStackMode) setShowDetail(true);
      }),
    [create, isStackMode, setSelectedEntry, t],
  );

  const confirmDelete = useCallback(async () => {
    const seen = deleteBase.current;
    if (!seen) return;
    const { id } = seen;
    setDeleteTarget(null);
    if (!(await remove(id, seen))) return;
    setSelectedEntry(null);
    if (isStackMode) setShowDetail(false);
    // Close editor tab if open
    const tabState = useTabStore.getState();
    if (tabState.tabs.some((t) => t.nodeId === id)) tabState.closeTab(id);
    if (tabState.secondaryTabs.some((t) => t.nodeId === id))
      tabState.closeSecondaryTab(id);
  }, [deleteBase, remove, isStackMode, setSelectedEntry]);

  const handleDuplicate = useCallback(
    async (id: string) => {
      if (duplicatingIds.has(id)) return;
      duplicatingIds.add(id);
      try {
        const projectId = getCurrentProjectId();
        const authority = captureMutationAuthority(
          projectId,
          getCurrentProjectId,
        );
        const data = await buildDuplicateCodexEntry(projectId, id).catch(
          (error: unknown) => {
            if (isCurrentMutationAuthority(authority)) {
              const reason =
                error instanceof DuplicateSourceUnsettledError
                  ? error.reason
                  : undefined;
              if (!reason) toast.error(t("codex.store.createFailed"));
              else
                toast.error(t("codex.store.createFailed"), {
                  description:
                    reason === "editConflict"
                      ? t("codex.store.editConflict")
                      : t("codex.store.updateFailed"),
                });
            }
          },
        );
        if (!data || !isCurrentMutationAuthority(authority)) return;
        const newEntry = await create(
          data,
          typeof data.summary === "string"
            ? { summaryForm: "stored" }
            : undefined,
        ).catch(() => undefined);
        if (!newEntry) return;
        // 詳細欄に入力中なら選択を移さず、写しは一覧に出す。
        const active = document.activeElement;
        const typing =
          active instanceof HTMLElement &&
          active.closest('[data-testid="codex-detail-panel"]') !== null &&
          active.matches('input, textarea, [contenteditable="true"]');
        if (!typing) {
          setActiveDetailTab("details");
          setSelectedEntry(newEntry);
          if (isStackMode) setShowDetail(true);
        }
        // タグの絞り込みで写しが隠れる時だけ外す。保存を待つ間に変えた絞り込みで判定する。
        setSelectedTags((prev) =>
          matchesTagFilter(newEntry, prev) ? prev : new Set(),
        );
        setScrollToEntryId(newEntry.id);
      } finally {
        duplicatingIds.delete(id);
      }
    },
    [create, isStackMode, setSelectedEntry, t],
  );

  const handleFindInScenes = useCallback(
    (id: string) => {
      const entry = entries.find((e) => e.id === id);
      if (!entry) return;
      // Open entry detail at the Mentions tab
      handleSelectEntry(entry, "mentions");
    },
    [entries, handleSelectEntry],
  );

  const handleChangeType = useCallback(
    async (seen: CodexEntry, newType: string) => {
      await trackPendingEditorWrite(
        update(seen.id, { type: newType as CodexEntryType }, { seen }),
      );
    },
    [update],
  );

  const handleBack = useCallback(() => {
    setShowDetail(false);
    setSelectedEntry(null);
  }, [setSelectedEntry]);

  const closeRename = useCallback(
    (discard: boolean, value?: string) => {
      const failed = failedRename.current;
      if (failed?.draft && failed.authority === renameTarget?.authority) {
        if (discard) failedRename.current = null;
        else if (value !== undefined)
          failedRename.current = {
            ...failed,
            draft: { ...failed.draft, value },
          };
      }
      setRenameTarget((current) => (current === renameTarget ? null : current));
    },
    [renameTarget],
  );

  const handleRenameCommit = useCallback(
    async (value: string) => {
      const seen = renameBase.current;
      if (
        !renameTarget ||
        !seen ||
        seen.id !== renameTarget.entry.id ||
        !isCurrentMutationAuthority(renameTarget.authority)
      )
        return;
      const name = value.trim();
      if (
        name &&
        name !== renameTarget.entry.name.trim() &&
        name !== seen.name.trim()
      ) {
        const outcome = await trackPendingEditorWrite(
          update(seen.id, { name }, { seen }),
        );
        if (!outcome.persisted) {
          failedRename.current = {
            ...renameTarget,
            draft: { value, lastAttempt: value, base: seen },
          };
          return;
        }
      }
      closeRename(true);
    },
    [renameTarget, renameBase, update, closeRename],
  );

  // S3: pin to chat
  const handlePinToChat = useCallback(
    async (id: string) => {
      if (!activeSessionId) return;
      await chatApi.pinCodexEntry(activeSessionId, id);
    },
    [activeSessionId],
  );

  const handleCommandSelect = useCallback(
    (entry: CodexEntry) => handleSelectEntry(entry, "details"),
    [handleSelectEntry],
  );

  // Build type label map from loaded types (fallback to i18n)
  const typeLabels: Record<string, string> = useMemo(() => {
    if (codexTypes.length === 0) {
      return {
        character: t("codex.character"),
        location: t("codex.location"),
        item: t("codex.item"),
        lore: t("codex.lore"),
      };
    }
    return Object.fromEntries(codexTypes.map((ct) => [ct.slug, ct.label]));
  }, [codexTypes, t]);

  // --- Header ---
  const header = (
    <PanelHeader
      panelId="codex"
      title={
        <span data-testid="codex-header-title">{t("layout.panel.codex")}</span>
      }
      actions={
        <>
          <span
            data-testid="codex-entry-count"
            className="text-muted-foreground"
          >
            {entries.length}
          </span>
          <select
            data-testid="codex-sort-selector"
            value={sortOrder}
            onChange={(e) => setSort(e.target.value as CodexSortOrder)}
            className="rounded border border-input bg-background px-1 py-0.5 text-[10px]"
            title={t("codex.sortOrderTitle")}
            aria-label={t("codex.sortOrderTitle")}
          >
            {SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            data-testid="codex-new-entry-button"
            onClick={() => void handleNewEntry()}
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            title={t("codex.newEntry")}
            aria-label={t("codex.newEntry")}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </>
      }
    />
  );

  // --- Search bar ---
  const searchBar = (
    <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
      <Search className="h-3 w-3 shrink-0 text-muted-foreground" />
      <input
        ref={searchInputRef}
        data-testid="codex-search-input"
        type="text"
        value={searchQuery}
        onChange={(e) => handleSearchChange(e.target.value)}
        onKeyDown={handleSearchKeyDown}
        placeholder={t("codex.searchPlaceholder")}
        aria-label={t("codex.searchPlaceholder")}
        className="flex-1 bg-transparent text-xs outline-none"
      />
    </div>
  );

  // --- Filter tabs ---
  const filterOptions: { value: CodexEntryType | "all"; label: string }[] =
    useMemo(() => {
      const opts: { value: CodexEntryType | "all"; label: string }[] = [
        { value: "all", label: t("codex.filterAll") },
      ];
      if (codexTypes.length > 0) {
        codexTypes.forEach((ct) =>
          opts.push({
            value: ct.slug,
            label: ct.isBuiltin ? getTypeLabel(ct.slug) : ct.label,
          }),
        );
      } else {
        opts.push(
          { value: "character", label: t("codex.character") },
          { value: "location", label: t("codex.location") },
          { value: "item", label: t("codex.item") },
          { value: "lore", label: t("codex.lore") },
        );
      }
      return opts;
    }, [codexTypes, t]);

  const filterTabs = (
    <div className="flex flex-wrap gap-1 border-b border-border px-2 py-2">
      {filterOptions.map((opt) => (
        <button
          key={opt.value}
          type="button"
          data-testid={`codex-filter-${opt.value}`}
          onClick={() => handleFilterClick(opt.value)}
          className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition-colors ${
            (opt.value === "all" && filterType === null) ||
            opt.value === filterType
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground hover:bg-accent"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );

  // S1: tag filter bar
  const tagFilterBar = (
    <TagFilterBar
      allTags={allTags}
      selectedTags={selectedTags}
      onToggle={(tag) =>
        setSelectedTags((prev) => {
          const next = new Set(prev);
          if (next.has(tag)) next.delete(tag);
          else next.add(tag);
          return next;
        })
      }
      onClear={() => setSelectedTags(new Set())}
    />
  );

  // Shared props for both list components
  const listProps = {
    isLoading: isLoading && !renamingEntry,
    selectedEntry,
    onSelect: handleSelectEntry,
    onDelete: setDeleteTarget,
    onDuplicate: handleDuplicate,
    onFindInScenes: handleFindInScenes,
    onChangeType: handleChangeType,
    onPinToChat: activeSessionId ? handlePinToChat : undefined,
    codexTypes,
    rename: renameTarget
      ? {
          id: renameTarget.entry.id,
          draft: renameTarget.draft,
          commit: handleRenameCommit,
          close: closeRename,
        }
      : undefined,
    onStartRename: startRename,
    scrollToEntryId,
    onScrollComplete: () => setScrollToEntryId(null),
    customSets: matrixCustomSets.length > 0 ? matrixCustomSets : undefined,
    onAddToCustomSet:
      matrixCustomSets.length > 0
        ? (setId: string, entryId: string) => {
            useMatrixStore.getState().addCodexToCustomSet(setId, entryId);
          }
        : undefined,
  };

  // --- List panel content ---
  const listPanelContent = (
    <div data-testid="codex-list-panel" className="flex h-full flex-col">
      <CodexIntegrityReport />
      <CodexCandidatesReport />
      {searchBar}
      {filterTabs}
      {tagFilterBar}
      {sortOrder === "category" &&
      searchQuery === "" &&
      filterType === null &&
      selectedTags.size === 0 ? (
        <CategoryGroupedList entries={entries} {...listProps} />
      ) : (
        <VirtualizedEntryList
          entries={sortedEntries}
          searchQuery={searchQuery}
          {...listProps}
        />
      )}
    </div>
  );

  // --- Detail panel content ---
  const detailPanelContent = selectedEntry ? (
    <CodexDetailContent
      key={selectedEntry.id}
      matchesDetail={matchesDetail}
      center={detailCenter}
      onCenterReady={handleCenterReady}
      entry={selectedEntry}
      onDelete={() => setDeleteTarget(selectedBase)}
      onBack={isStackMode ? handleBack : undefined}
      activeTab={activeDetailTab}
      onTabChange={setActiveDetailTab}
      readOnly={!canEditSelected}
    />
  ) : (
    <div
      data-testid="codex-detail-placeholder"
      className="flex h-full items-center justify-center"
    >
      <p className="text-xs text-muted-foreground">{t("codex.selectPrompt")}</p>
    </div>
  );

  return (
    <div
      ref={setRootRef}
      tabIndex={-1}
      data-testid="codex-management-panel"
      data-droptarget-id="codex-panel"
      className="flex h-full flex-col outline-none data-[trash-drop-hover=true]:ring-2 data-[trash-drop-hover=true]:ring-primary/60 data-[trash-drop-hover=true]:ring-inset data-[trash-drop-hover=true]:rounded-[calc(var(--gx-panel-radius)-1px)]"
    >
      <AnimatePresence>
        {showCommandPalette && (
          <CodexCommandPalette
            projectId={getCurrentProjectId()}
            onSelect={handleCommandSelect}
            onClose={() => setShowCommandPalette(false)}
            typeLabels={typeLabels}
          />
        )}
      </AnimatePresence>

      <RenamePropagationDialog />

      {isStackMode ? (
        <>
          {header}
          <div className="flex-1 overflow-hidden">
            {showDetail ? (
              <div data-testid="codex-detail-panel" className="h-full">
                {detailPanelContent}
              </div>
            ) : (
              listPanelContent
            )}
          </div>
        </>
      ) : (
        // 幅が 1200px をまたいでも詳細欄を作り直さないように、key で位置を固定する。
        // 作り直すと、古い欄の unmount の保存と中央の読込みが競り合う。
        <ResizablePanelGroup
          orientation="horizontal"
          className="flex-1 overflow-hidden"
        >
          <ResizablePanel
            key="list"
            defaultSize={isWideMode ? 22 : 40}
            minSize={isWideMode ? 15 : 25}
          >
            <div className="flex h-full flex-col">
              {header}
              <div className="min-h-0 flex-1">{listPanelContent}</div>
            </div>
          </ResizablePanel>

          <ResizableHandle key="list-handle" withHandle />

          {isWideMode && (
            <ResizablePanel
              key="center"
              defaultSize={50}
              minSize={30}
              className="flex flex-col"
            >
              {selectedEntry ? (
                <div className="flex h-full flex-col">
                  {!canEditSelected && <CodexEditLockBanner />}
                  <div className="min-h-0 flex-1">
                    {centerTab || centerClaimed ? (
                      <CodexWideBodyInCenterNotice tab={centerTab} />
                    ) : (
                      <EditorPane
                        nodeId={selectedEntry.id}
                        contentType="codex"
                        groupIndex={0}
                        onFocus={() => {}}
                        phaseIdOverride={
                          previewPhaseByEntry[selectedEntry.id] ?? null
                        }
                        readOnly={!canEditSelected}
                      />
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center">
                  <p className="text-xs text-muted-foreground">
                    {t("codex.selectPrompt")}
                  </p>
                </div>
              )}
            </ResizablePanel>
          )}

          {isWideMode && <ResizableHandle key="center-handle" withHandle />}

          <ResizablePanel
            key="detail"
            defaultSize={isWideMode ? 28 : 60}
            minSize={isWideMode ? 20 : 30}
          >
            <div data-testid="codex-detail-panel" className="h-full">
              {detailPanelContent}
            </div>
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {deleteTarget && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-background/80">
          <div className="w-72 rounded-lg border border-border bg-popover p-4 shadow-xl">
            <p className="mb-1 text-sm font-medium">
              {t("common.deleteConfirmTitle")}
            </p>
            <p className="mb-4 text-xs text-muted-foreground">
              {t("codex.deleteConfirmDesc", {
                name: deleteTarget.name,
              })}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="rounded border border-border px-3 py-1 text-xs hover:bg-accent"
                onClick={() => setDeleteTarget(null)}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="rounded bg-destructive px-3 py-1 text-xs text-destructive-foreground hover:bg-destructive/90"
                onClick={() => void confirmDelete()}
              >
                {t("common.deleteConfirm")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
