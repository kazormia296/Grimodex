import { create } from "zustand";
import { globalSettingsRepository } from "@/lib/globalSettings/repository";

export type AxisMode = "reading" | "story" | "write";
export type SpacingMode = "uniform" | "proportional";
/** 旧: シーン年表(scenes) か、プロットスレッドのレーン表示(threads) か。
 *  オーバーレイ化（2026-06-24）で showThreads(boolean) に移行。さらに subway/separated
 *  レイアウト切替を撤去し（2026-06-25）スレッドは常時 separated で表示する。
 *  永続化の後方互換読み取りにのみ残す。 */
export type TimelineViewMode = "scenes" | "threads";

export interface TimelineSettings {
  axisMode: AxisMode;
  spacingMode: SpacingMode;
  /** プロットスレッドのレーンを常に表示する（常時 true。後方互換のため残す）。 */
  showThreads: boolean;
  /** スレッドの並びを重要度＋center-out 自動整列にするか（false = sortOrder 線形）。 */
  plotSubwaySort?: boolean;
  zoom: number;
  scrollOffset: number;
  /** インスペクタ列の幅(px)。Splitter でドラッグ可変・永続化。 */
  inspectorWidth: number;
  display: {
    showTitles: boolean;
    showChapterNumbers: boolean;
    showPhasePins: boolean;
    /** スレッドの「抜けシーン」（マーカー無し列）を薄く可視化する。 */
    showThreadGaps: boolean;
    /** Timeline 下部に構造分析ドロワー（休眠/起承転結/Markdown）を表示する。 */
    showStructureAnalysis: boolean;
  };
}

/** 削除などで選択を一時的に外す前の控え。失敗時に戻すために使う。 */
export interface TimelineSelectionSnapshot {
  selectedNodeIds: string[];
  selectedPlotLinkId: string | null;
  selectedPlotThreadId: string | null;
  lastSingleSelectId: string | null;
}

/** 選択を外す前の控えと、その時点の選択の世代。世代が変わった後は戻さない。 */
export interface TimelineSelectionToken {
  kept: TimelineSelectionSnapshot;
  gen: number;
}

export const INSPECTOR_WIDTH_MIN = 160;
export const INSPECTOR_WIDTH_MAX = 480;
export const INSPECTOR_WIDTH_DEFAULT = 224;
const clampInspectorWidth = (px: number): number =>
  Math.round(Math.max(INSPECTOR_WIDTH_MIN, Math.min(INSPECTOR_WIDTH_MAX, px)));

/** 最後に単一選択したノードの id (rangeSelectTo の基準点) */
let lastSingleSelectId: string | null = null;

const DEFAULT_DISPLAY: TimelineSettings["display"] = {
  showTitles: true,
  showChapterNumbers: true,
  showPhasePins: false,
  showThreadGaps: false,
  showStructureAnalysis: false,
};

interface TimelineState {
  axisMode: AxisMode;
  spacingMode: SpacingMode;
  /** プロットスレッドのレーンを表示するか。常時 true（切替 UI は撤去）。 */
  showThreads: boolean;
  /** スレッド並びを「重要度＋center-out」で自動整列するか。false = sortOrder 線形。 */
  plotSubwaySort: boolean;
  zoom: number;
  scrollOffset: number;
  inspectorWidth: number;
  selectedNodeIds: string[];
  inspectorOpen: boolean;
  display: TimelineSettings["display"];
  /** F2 ラベル編集ターゲット。インスペクターが読んで input にフォーカスする */
  pendingEditNodeId: string | null;
  /** threads モードで選択中のプロットマーカー(plot_thread_scene_links.id)。 */
  selectedPlotLinkId: string | null;
  /** threads モードで選択中のスレッド(plot_threads.id)。レーン見出しクリックで設定。 */
  selectedPlotThreadId: string | null;
  /** 選択を書くたびに進む。控えの世代と比べて、作者の新しい選択を上書きしないために使う。 */
  selectionGen: number;
  setAxisMode: (mode: AxisMode) => void;
  togglePlotSubwaySort: () => void;
  setSelectedPlotLinkId: (id: string | null) => void;
  setSelectedPlotThreadId: (id: string | null) => void;
  setSpacingMode: (mode: SpacingMode) => void;
  setZoom: (zoom: number) => void;
  setScrollOffset: (offset: number) => void;
  setInspectorWidth: (px: number) => void;
  selectNode: (id: string) => void;
  toggleSelect: (id: string) => void;
  rangeSelectTo: (id: string, orderedIds: string[]) => void;
  clearSelection: () => void;
  clearSelectionKeeping: () => TimelineSelectionToken;
  restoreSelectionIfCleared: (token: TimelineSelectionToken) => void;
  toggleInspector: () => void;
  toggleDisplay: (key: keyof TimelineState["display"]) => void;
  setPendingEditNodeId: (id: string | null) => void;
  loadFromSettings: (settings: Partial<TimelineSettings>) => void;
}

export const useTimelineStore = create<TimelineState>((set, get) => ({
  axisMode: "reading",
  spacingMode: "uniform",
  showThreads: true,
  plotSubwaySort: false,
  zoom: 1,
  scrollOffset: 0,
  inspectorWidth: INSPECTOR_WIDTH_DEFAULT,
  selectedNodeIds: [],
  inspectorOpen: false,
  display: { ...DEFAULT_DISPLAY },
  pendingEditNodeId: null,
  selectedPlotLinkId: null,
  selectedPlotThreadId: null,
  selectionGen: 0,
  setAxisMode: (mode) =>
    set({
      axisMode: mode,
      spacingMode: mode === "reading" ? "uniform" : "proportional",
    }),
  togglePlotSubwaySort: () =>
    set((s) => ({ plotSubwaySort: !s.plotSubwaySort })),
  setSelectedPlotLinkId: (selectedPlotLinkId) =>
    set((s) => ({ selectedPlotLinkId, selectionGen: s.selectionGen + 1 })),
  setSelectedPlotThreadId: (selectedPlotThreadId) =>
    set((s) => ({ selectedPlotThreadId, selectionGen: s.selectionGen + 1 })),
  setSpacingMode: (spacingMode) => set({ spacingMode }),
  setZoom: (zoom) => set({ zoom: Math.max(0.25, Math.min(4, zoom)) }),
  setScrollOffset: (scrollOffset) => set({ scrollOffset }),
  setInspectorWidth: (px) => set({ inspectorWidth: clampInspectorWidth(px) }),
  selectNode: (id) => {
    lastSingleSelectId = id;
    set((s) => ({ selectedNodeIds: [id], selectionGen: s.selectionGen + 1 }));
  },
  toggleSelect: (id) =>
    set((s) => ({
      selectedNodeIds: s.selectedNodeIds.includes(id)
        ? s.selectedNodeIds.filter((x) => x !== id)
        : [...s.selectedNodeIds, id],
      selectionGen: s.selectionGen + 1,
    })),
  rangeSelectTo: (id, orderedIds) => {
    // Prefer the last explicitly single-selected node as anchor;
    // fall back to the first currently selected node.
    const anchor =
      lastSingleSelectId ?? get().selectedNodeIds[0] ?? orderedIds[0];
    const anchorIdx = orderedIds.indexOf(anchor);
    const targetIdx = orderedIds.indexOf(id);
    if (anchorIdx === -1 || targetIdx === -1) {
      set((s) => ({ selectedNodeIds: [id], selectionGen: s.selectionGen + 1 }));
      return;
    }
    const lo = Math.min(anchorIdx, targetIdx);
    const hi = Math.max(anchorIdx, targetIdx);
    set((s) => ({
      selectedNodeIds: orderedIds.slice(lo, hi + 1),
      selectionGen: s.selectionGen + 1,
    }));
  },
  clearSelection: () => {
    lastSingleSelectId = null;
    set((s) => ({
      selectedNodeIds: [],
      selectedPlotLinkId: null,
      selectedPlotThreadId: null,
      selectionGen: s.selectionGen + 1,
    }));
  },
  // 選択の控えを取ってから外す。返す世代は外した直後のもので、これ以後の書込みで変わる。
  clearSelectionKeeping: () => {
    const s = get();
    const kept: TimelineSelectionSnapshot = {
      selectedNodeIds: s.selectedNodeIds,
      selectedPlotLinkId: s.selectedPlotLinkId,
      selectedPlotThreadId: s.selectedPlotThreadId,
      lastSingleSelectId,
    };
    get().clearSelection();
    return { kept, gen: get().selectionGen };
  },
  // 外した後に作者が何も選び直しておらず（世代が同じ）、今も何も選んでいない時だけ戻す。
  restoreSelectionIfCleared: (token) => {
    const s = get();
    if (token.gen !== s.selectionGen) return;
    if (
      s.selectedNodeIds.length !== 0 ||
      s.selectedPlotLinkId !== null ||
      s.selectedPlotThreadId !== null
    ) {
      return;
    }
    const { kept } = token;
    lastSingleSelectId = kept.lastSingleSelectId;
    set((cur) => ({
      selectedNodeIds: kept.selectedNodeIds,
      selectedPlotLinkId: kept.selectedPlotLinkId,
      selectedPlotThreadId: kept.selectedPlotThreadId,
      selectionGen: cur.selectionGen + 1,
    }));
  },
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  toggleDisplay: (key) =>
    set((s) => ({ display: { ...s.display, [key]: !s.display[key] } })),
  setPendingEditNodeId: (id) => set({ pendingEditNodeId: id }),
  loadFromSettings: (settings) =>
    set({
      axisMode: settings.axisMode ?? "reading",
      spacingMode: settings.spacingMode ?? "uniform",
      // スレッドは常時表示（切替 UI 撤去）。旧 plotLayout は読み捨てる。
      showThreads: true,
      plotSubwaySort: settings.plotSubwaySort ?? false,
      zoom: Math.max(0.25, Math.min(4, settings.zoom ?? 1)),
      scrollOffset: settings.scrollOffset ?? 0,
      inspectorWidth: clampInspectorWidth(
        settings.inspectorWidth ?? INSPECTOR_WIDTH_DEFAULT,
      ),
      display: { ...DEFAULT_DISPLAY, ...settings.display },
    }),
}));

function snapshotPersistent(
  state: ReturnType<typeof useTimelineStore.getState>,
): TimelineSettings {
  return {
    axisMode: state.axisMode,
    spacingMode: state.spacingMode,
    showThreads: state.showThreads,
    plotSubwaySort: state.plotSubwaySort,
    zoom: state.zoom,
    scrollOffset: state.scrollOffset,
    inspectorWidth: state.inspectorWidth,
    display: state.display,
  };
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let prevPersistent = snapshotPersistent(useTimelineStore.getState());

useTimelineStore.subscribe((state) => {
  const next = snapshotPersistent(state);
  if (JSON.stringify(next) === JSON.stringify(prevPersistent)) return;
  prevPersistent = next;

  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await globalSettingsRepository.patch((current) => ({
        ...current,
        timeline: next,
      }));
    } catch (e) {
      if (import.meta.env.MODE !== "test") {
        console.warn("[timeline] save failed:", e);
      }
    }
  }, 500);
});

/**
 * Load persisted timeline settings and immediately sync prevPersistent,
 * cancelling the spurious save-back IPC that loadFromSettings would otherwise schedule.
 * Use this instead of calling loadFromSettings() directly.
 */
export function loadAndSyncTimelineSettings(
  settings: Partial<TimelineSettings>,
) {
  useTimelineStore.getState().loadFromSettings(settings);
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  prevPersistent = snapshotPersistent(useTimelineStore.getState());
}
