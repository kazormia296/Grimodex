import {
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
  forwardRef,
} from "react";
import { useTranslation } from "react-i18next";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useTimelineStore } from "./timelineStore";
import { computeAxisLabels, type FolderGroup } from "./timelineLabels";
import {
  STEP_BASE,
  computeZoomScrollLeft,
  zoomFactorFromWheel,
} from "./timelineZoom";
import { TimelineContextMenu } from "./TimelineContextMenu";
import {
  PlanLaneMenu,
  TimelinePlanShelf,
  usePlanSelection,
  usePlanShelves,
} from "./TimelinePlanShelf";
import { PlotMarkerContextMenu } from "./PlotMarkerContextMenu";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import {
  buildPlotLaneModel,
  computeLaneDragTargets,
  LANE_HEIGHT,
} from "@/features/plot-threads/plotThreadLaneModel";
import { resolveMarkerDrop } from "@/features/plot-threads/plotThreadDnd";
import { generateKeyBetween, cmpKeys } from "@/features/tree/fractionalIndex";
import { contrastTextColor } from "@/lib/resolveCodexColors";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { toast } from "sonner";
import { fitLabelToWidth } from "./threadLabelFit";
import { PLOT_PHASE_TYPES, type PlotPhaseType } from "@/db/schema";
import {
  measurePerfSync,
  recordAnimationFrameInterval,
  recordMark,
} from "@/lib/perfLog";
import {
  DURATIONS,
  CSS_DURATIONS,
  CSS_EASINGS,
  easeOutFn,
  useReducedMotion,
} from "@/lib/animation";

const DOT_R = 6;
/** プロットスレッドの太いバンド（線）の高さ。段階テキストを内側に表示する。 */
const BAND_HEIGHT = 20;
const CHIP_FONT = 10;
/** 1シーンあたりの px（STEP）がこれ未満なら、段階チップを円に縮退させる。 */
const CHIP_MIN_STEP = 72;
/** subway 風ランプコネクタの水平方向の伸び（px）。 */
const CONNECTOR_RAMP = 34;
/** from 列にチップ（マーカー）がある時、ランプ始点をチップ左端からさらに左へ逃がす余白
 *  （px）。根本がチップ下に隠れず左に出る。chipW/2 + これ ぶん左から立ち上げる。
 *  実測チップ幅が算出値より広い場合（長ラベル）でも確実にクリアするよう余裕を持たせる。 */
const CONNECTOR_RAMP_MARGIN = 24;

// ───────── Subway レイアウト（AeonTimeline 風）の定数 ─────────
/** 路線（細い実線）の太さ。 */
const TRACK_WIDTH = 5;
/** 単一トラック駅（小さい塗りつぶし円）の半径。 */
const NODE_R_SINGLE = 5;
/** 複数トラック駅（大きい白抜きドーナツ）の半径とリング太さ。 */
const NODE_R_MULTI = 8;
const NODE_RING = 3;
/** 左に固定するスレッドラベル列の幅（px）。ここまで content を右へ寄せる。
 *  fit-zoom（Ctrl+0）が左ガターを正しく確保できるよう export する。 */
export const SUBWAY_LABEL_GUTTER = 150;
/** スレッドヘッダー（カプセル型ラベル）でテキストが使える幅(px)。
 *  カプセル内側右端(6 + GUTTER-24) − テキスト開始 x(36) − 右余白(10)。 */
const SUBWAY_LABEL_TEXT_WIDTH = SUBWAY_LABEL_GUTTER - 24 + 6 - 36 - 10;
const LABEL_Y = 16;
const LANE_Y = 60;
const AXIS_Y = LANE_Y;
const PHASE_PIN_Y = LANE_Y + 44;
const UNSCHEDULED_Y = LANE_Y + 90;
const SVG_HEIGHT_BASE = 130;
export const PAD_LEFT = 48;
export const PAD_RIGHT = 32;

const STATUS_FILL: Record<string, string> = {
  outline: "var(--color-muted-foreground, #888)",
  // draft は旧 #eab308 だと白背景で 1.9:1 しかなく WCAG 1.4.11 (3:1) を割るため
  // amber-600 に変更（白背景 3.2:1 / ダーク背景 ~5:1）。
  draft: "#d97706",
  complete: "#22c55e",
  revision: "#c084fc",
  final: "#60a5fa",
};

export interface PhasePinData {
  nodeId: string;
  label: string;
  entryName: string;
}

// ── hover-dim（ヘッダー hover で当該スレッド以外を淡くする）──
const DIM_OPACITY = 0.28;
const dimTransition = `opacity ${CSS_DURATIONS.normal} ${CSS_EASINGS.easeOut}`;

/** 軸から何px離れたらY軸ロックを解除するか */
const AXIS_LOCK_THRESHOLD = 28;
/** マーカー・場面の点をこの px を超えて動かしたら「クリック」でなく「ドラッグ」とみなす */
const MARKER_DRAG_THRESHOLD = 4;

interface DragState {
  nodeId: string;
  startX: number;
  /** 押した位置（画面座標）。クリックとドラッグの判定はスクロールを含めない。 */
  startClientX: number;
  startClientY: number;
  currentX: number;
  currentY: number;
  originIndex: number;
  /** しきい値を一度でも超えたか。false のまま離した操作はクリックで、落とし込まない。 */
  moved: boolean;
}

/** プロットマーカーのドラッグ（移動 / 分岐・合流作成）。scene の DragState とは別系統。 */
interface MarkerDragState {
  linkId: string;
  threadId: string;
  /** ドラッグ開始時のマーカーのシーン（branch/merge エッジ追従の判定に使う）。 */
  nodeId: string;
  color: string | null;
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
  moved: boolean;
}

interface LabelDragState {
  threadId: string;
  startY: number;
  currentY: number;
  moved: boolean;
}

interface ContextMenuState {
  node: TreeNodeData;
  x: number;
  y: number;
}

interface MarkerMenuState {
  linkId: string;
  phaseType: PlotPhaseType;
  /** マーカーのシーン/スレッド。アンカーする分岐/合流エッジの削除に使う。 */
  nodeId: string;
  threadId: string;
  x: number;
  y: number;
}

interface Props {
  /** Keepalive-hidden panels remain mounted, so interaction work must stop. */
  isActive?: boolean;
  scenes: TreeNodeData[];
  /** Normalized [0,1] x-positions for proportional spacing (null = uniform) */
  weights?: number[] | null;
  phasePins?: PhasePinData[];
  /** Index where scenes shift to the Unscheduled lane (story-time mode) */
  unscheduledStartIndex?: number;
  /** Called when user drags a node to a new story-time position */
  onDropStoryTime?: (
    nodeId: string,
    prevKey: string | null,
    nextKey: string | null,
    toUnscheduled: boolean,
    /** 落とした位置の直後の場面（末尾・未配置なら null）。 */
    nextSceneId?: string | null,
  ) => void;
  onSelectScene: (id: string) => void;
  /** threads モードでマーカーをクリックしたとき（インスペクタ選択用）。 */
  onSelectMarker?: (linkId: string) => void;
  /** threads モードでレーン見出しをクリックしたとき（スレッド編集用）。 */
  onSelectThread?: (threadId: string) => void;
  /** X 軸下に描くフォルダ・グルーピング帯（level 別。level0=部, 以降=章）。 */
  folderGroups?: FolderGroup[][];
}

export const TimelineViewport = forwardRef<HTMLDivElement, Props>(
  function TimelineViewport(
    {
      isActive = true,
      scenes,
      weights = null,
      phasePins = [],
      folderGroups = [],
      unscheduledStartIndex,
      onDropStoryTime,
      onSelectScene,
      onSelectMarker,
      onSelectThread,
    }: Props,
    forwardedRef,
  ) {
    const __perfStart = performance.now();
    const { t } = useTranslation();
    const activeSceneId = useTreeStore((s) => s.activeSceneId);
    const selectedNodeIds = useTimelineStore((s) => s.selectedNodeIds);
    const toggleSelect = useTimelineStore((s) => s.toggleSelect);
    const rangeSelectTo = useTimelineStore((s) => s.rangeSelectTo);
    const display = useTimelineStore((s) => s.display);
    const axisMode = useTimelineStore((s) => s.axisMode);
    const showThreads = useTimelineStore((s) => s.showThreads);
    const plotSubwaySort = useTimelineStore((s) => s.plotSubwaySort);
    const selectedPlotLinkId = useTimelineStore((s) => s.selectedPlotLinkId);
    const selectedPlotThreadId = useTimelineStore(
      (s) => s.selectedPlotThreadId,
    );
    const planSelection = usePlanSelection();
    const shelves = usePlanShelves();
    const threads = usePlotThreadStore((s) => s.threads);
    const links = usePlotThreadStore((s) => s.links);
    const branches = usePlotThreadStore((s) => s.branches);
    const zoom = useTimelineStore((s) => s.zoom);
    const scrollOffset = useTimelineStore((s) => s.scrollOffset);
    const setScrollOffset = useTimelineStore((s) => s.setScrollOffset);
    // .gx-panel の角丸 + overflow-hidden が水平スクロールバーの左右端を
    // 切るため、下方向に少し逃がして角丸をクリアする。
    const svgRef = useRef<SVGSVGElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const isRestoringRef = useRef(false);
    // ホイールズーム（zoom-to-cursor）用。カーソル下の点を固定する新しい scrollLeft を
    // ホイールハンドラで算出してここに退避し、ズームで SVG 幅が更新された後（layout
    // effect）に適用する。幅更新前に scrollLeft をセットすると旧 scrollWidth でクランプ
    // されて位置がずれるため、適用は render 後に行う。
    const pendingZoomScrollRef = useRef<number | null>(null);
    // Scene drag pointer coordinates stay outside React state. Keeping the latest
    // sample in a ref and applying it to a viewport-bounded sibling layer avoids
    // reconciling or repainting the 5k-marker topology at drag start, during
    // pointer movement, or on release.
    const dragRef = useRef<DragState | null>(null);
    const sceneDragSvgOriginRef = useRef<{
      left: number;
      top: number;
      scrollLeft: number;
      scrollTop: number;
    } | null>(null);
    const sceneDragPresentationOriginRef = useRef<{
      x: number;
      y: number;
    } | null>(null);
    const sceneDragPreviewDirtyRef = useRef(false);
    const sceneDragLayerRef = useRef<HTMLDivElement | null>(null);
    const sceneDragMarkerRef = useRef<HTMLDivElement | null>(null);
    const sceneDragGhostRef = useRef<HTMLDivElement | null>(null);
    const sceneDragDotRef = useRef<HTMLDivElement | null>(null);
    const sceneDragActiveRingRef = useRef<HTMLDivElement | null>(null);
    const sceneDragUnscheduledHighlightRef = useRef<HTMLDivElement | null>(
      null,
    );
    const sceneDragScheduleFrameRef = useRef<() => void>(() => {});
    const sceneDragPresentedRef = useRef<{
      startX: number;
      startY: number;
      x: number;
      y: number;
    } | null>(null);

    const applySceneDragPresentation = useCallback((current: DragState) => {
      const origin = sceneDragPresentationOriginRef.current;
      if (!origin) return;
      const container = containerRef.current;
      if (!container) return;
      const scrollLeft = container.scrollLeft;
      const scrollTop = container.scrollTop;
      const locked = Math.abs(current.currentY - LANE_Y) < AXIS_LOCK_THRESHOLD;
      const startX = origin.x - scrollLeft;
      const startY = origin.y - scrollTop;
      const x = current.currentX - scrollLeft;
      const y = (locked ? LANE_Y : current.currentY) - scrollTop;
      const presented = sceneDragPresentedRef.current;

      // Both the marker and guide use compositor-only HTML transforms in a
      // bounded sibling layer. No SVG geometry or visual-overflow bounds change
      // while the 96k × 5.8k topology stays paint-stable.
      if (presented?.x !== x || presented?.y !== y) {
        const marker = sceneDragMarkerRef.current;
        if (marker) {
          marker.style.transform = `translate3d(${x - DOT_R}px, ${y - DOT_R}px, 0)`;
        }
      }
      if (
        presented?.startX !== startX ||
        presented?.startY !== startY ||
        presented?.x !== x ||
        presented?.y !== y
      ) {
        const deltaX = x - startX;
        const deltaY = y - startY;
        const length = Math.hypot(deltaX, deltaY);
        const angle = Math.atan2(deltaY, deltaX);
        const ghost = sceneDragGhostRef.current;
        if (ghost) {
          ghost.style.transform = `translate3d(${startX}px, ${startY}px, 0) rotate(${angle}rad) scaleX(${length})`;
        }
      }
      const highlight = sceneDragUnscheduledHighlightRef.current;
      if (highlight) {
        const highlightY = UNSCHEDULED_Y - 20 - scrollTop;
        highlight.style.transform = `translate3d(0, ${highlightY}px, 0)`;
      }
      sceneDragPresentedRef.current = { startX, startY, x, y };
    }, []);

    // If unrelated state causes a render while a drag is active, restore the
    // latest imperative pointer position immediately after React commits.
    useLayoutEffect(() => {
      const current = dragRef.current;
      if (current) applySceneDragPresentation(current);
    });
    const [markerDrag, setMarkerDrag] = useState<MarkerDragState | null>(null);
    // Pointer-frequency coordinates stay in refs/DOM. React state is only updated when
    // the resolved drop slot changes, so a dense mousemove stream does not reconcile
    // the whole SVG tree.
    const markerDragRef = useRef<MarkerDragState | null>(null);
    const markerDragRenderedRef = useRef<MarkerDragState | null>(null);
    markerDragRenderedRef.current = markerDrag;
    const markerGhostRef = useRef<SVGCircleElement | null>(null);
    const markerDropKeyRef = useRef<string | null>(null);
    const markerDropKeyAtRef = useRef<(drag: MarkerDragState) => string | null>(
      () => null,
    );
    // スレッドヘッダー(separated・手動順)の縦ドラッグ並べ替え。X は固定（Y のみ）。
    const [labelDrag, setLabelDrag] = useState<LabelDragState | null>(null);
    const labelDragRef = useRef<LabelDragState | null>(null);
    const labelDragRowRef = useRef<number | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(
      null,
    );
    const [markerMenu, setMarkerMenu] = useState<MarkerMenuState | null>(null);
    // スレッドヘッダー hover で当該スレッド以外を dim する（separated）。
    const [hoveredThreadId, setHoveredThreadId] = useState<string | null>(null);
    // Track when the scroll container element mounts/unmounts so the wheel
    // listener effect re-runs even if scenes load after the first render.
    const [containerEl, setContainerEl] = useState<HTMLDivElement | null>(null);
    // 中ボタン(ホイール)ドラッグでのハンドツール・パン中フラグ（カーソル表示用）。
    const [isPanning, setIsPanning] = useState(false);
    const reducedMotion = useReducedMotion();

    // 左ボタンドラッグ（dot/マーカー/ラベル）進行中はパンを開始しない。
    // 同時押しでドラッグ座標が飛ぶ/誤コミットするのを防ぐ（ネイティブ pan 用の即時参照）。
    const dragActiveRef = useRef(false);
    dragActiveRef.current = !!(
      dragRef.current ||
      markerDragRef.current ||
      labelDragRef.current
    );

    const STEP = STEP_BASE * zoom;

    // 段階チップのラベルと幅は phaseType 毎に一定。マーカー/コネクタの render ループ
    // 内で毎回 t() lookup と幅計算を繰り返さないよう、言語が変わったときだけ再計算する。
    const phaseChip = useMemo(() => {
      const m = new Map<PlotPhaseType, { label: string; chipW: number }>();
      for (const p of PLOT_PHASE_TYPES) {
        const label = t(`plotThread.phaseType.${p}`, p);
        m.set(p, { label, chipW: Math.max(28, label.length * CHIP_FONT + 12) });
      }
      return m;
    }, [t]);

    // マーカーの非選択スタイルは全マーカー共通なので共有する（選択中は 1 個だけ
    // なのでその場で生成してよい）。
    const markerBaseStyle = useMemo<React.CSSProperties>(
      () => ({
        filter: "none",
        transition: reducedMotion
          ? undefined
          : `filter ${CSS_DURATIONS.fast} ${CSS_EASINGS.easeOut}`,
      }),
      [reducedMotion],
    );

    // x はシーンの index（後段で xOf() により px 化）。毎 render の再計算を避ける。
    const sceneX = useMemo(() => {
      const m = new Map<string, number>();
      scenes.forEach((sc, i) => m.set(sc.id, i));
      return m;
    }, [scenes]);

    // showUnscheduledZone: story-time の未配置ドロップゾーンを表示するか。
    // オーバーレイ化でシーン行は常に表示するため viewMode に依存しない。
    const showUnscheduledZone = unscheduledStartIndex !== undefined;
    // シーン行（＋未配置ゾーン）の下端。スレッドのレーンはこの下に重ねる。
    const sceneAreaBottom = showUnscheduledZone
      ? SVG_HEIGHT_BASE + 60
      : SVG_HEIGHT_BASE;
    // レーンの開始 y。先頭レーンのヒット矩形(lane.y - LANE_HEIGHT/2)がシーン領域に
    // 食い込まないよう、ギャップは LANE_HEIGHT/2 以上とる。
    const threadsTop = sceneAreaBottom + LANE_HEIGHT / 2;

    // scheduled シーン数（story-time の未配置を除く）。未配置はプロット側で弾く。
    const scheduledCountForLanes = unscheduledStartIndex ?? scenes.length;

    // プロットスレッドのレーン描画モデル（showThreads のときのみ使用）。
    // laneTop をシーン行の下に下げてオーバーレイする。確定順のホーム Y を持つ基準モデル。
    const homeLaneModel = useMemo(
      () =>
        buildPlotLaneModel({
          threads,
          links,
          sceneX,
          laneTop: threadsTop,
          branches,
          scheduledCount: scheduledCountForLanes,
          subwaySort: plotSubwaySort,
        }),
      [
        threads,
        links,
        sceneX,
        threadsTop,
        branches,
        scheduledCountForLanes,
        plotSubwaySort,
      ],
    );

    // ── レーン Y アニメーション（ドラッグ並べ替え／subway順トグルで滑らかに再配置）──
    // homeLaneModel のホーム Y を「いま表示すべき Y(displayY)」へ差し替えて毎フレーム
    // 再計算する。Y を動かすだけで帯・マーカー・コネクタが homeY 経由で一括追従する。
    // subwaySort 中は並べ替え無効なのでドラッグ・プレビューも出さない（commit と整合）。
    const labelDragActive =
      labelDrag?.moved && !plotSubwaySort ? labelDrag : null;
    // 各スレッドの目標 Y（ホーム or ドラッグ退避）。純関数で算出（テスト可能）。
    const targetY = useMemo(() => {
      const order = homeLaneModel.lanes.map((l) => ({
        id: l.thread.id,
        homeY: l.y,
      }));
      if (labelDragActive) {
        const lastRowY =
          threadsTop + Math.max(0, order.length - 1) * LANE_HEIGHT;
        return computeLaneDragTargets({
          order,
          draggedId: labelDragActive.threadId,
          currentY: Math.max(
            threadsTop,
            Math.min(lastRowY, labelDragActive.currentY),
          ),
          laneTop: threadsTop,
          laneHeight: LANE_HEIGHT,
        });
      }
      return new Map(order.map((o) => [o.id, o.homeY]));
    }, [homeLaneModel, labelDragActive, threadsTop]);

    // 現在表示中の Y（rAF が目標へイージングして書き換える mutable ref）。
    const animatedYRef = useRef<Map<string, number>>(new Map());
    // 各スレッドの進行中トゥイーン（固定時間の ease-out）。to が変わったら張り直す。
    const tweenRef = useRef<
      Map<string, { from: number; to: number; start: number }>
    >(new Map());
    const applyLanePresentationRef = useRef<
      (positions: ReadonlyMap<string, number>) => void
    >(() => {});
    // ループは常に最新の target / dragged を ref から読む（再起動なしで追従）。
    const targetYRef = useRef(targetY);
    targetYRef.current = targetY;
    const draggedIdRef = useRef<string | null>(null);
    draggedIdRef.current = labelDragActive?.threadId ?? null;
    if (labelDragActive) {
      const immediateY = targetY.get(labelDragActive.threadId);
      if (immediateY !== undefined) {
        animatedYRef.current.set(labelDragActive.threadId, immediateY);
      }
    }

    // 目標が変わったらイージングループを（再）起動。raf id はエフェクト closure ローカルに
    // 持ち、cleanup で必ず cancel する（共有 ref を残さない＝StrictMode の mount/unmount/
    // remount でループが二度と起動しなくなる事故を防ぐ）。
    const targetKey = useMemo(
      () => [...targetY].map(([id, y]) => `${id}:${Math.round(y)}`).join("|"),
      [targetY],
    );
    useEffect(() => {
      const a = animatedYRef.current;
      // 新規スレッドは目標位置で初期化（外から飛んでこない）。消えたスレッドは破棄。
      for (const [id, ty] of targetYRef.current) if (!a.has(id)) a.set(id, ty);
      for (const id of [...a.keys()])
        if (!targetYRef.current.has(id)) a.delete(id);
      if (!isActive || reducedMotion) {
        for (const [id, ty] of targetYRef.current) a.set(id, ty);
        applyLanePresentationRef.current(a);
        return;
      }
      let raf = 0;
      // 固定時間 ease-out トゥイーン（時定数の指数減衰だと末尾が長く「もったり」する。
      // 明確な終端を持つ DURATIONS.fast の ease-out でキビキビ着地させる）。
      const durMs = DURATIONS.fast * 1000;
      const step = (now: number) => {
        const cur = animatedYRef.current;
        const tgt = targetYRef.current;
        const tweens = tweenRef.current;
        const draggedId = draggedIdRef.current;
        let moving = false;
        for (const [id, ty] of tgt) {
          if (id === draggedId) {
            cur.set(id, ty); // ドラッグ点は即時追従（ラグなし）
            tweens.delete(id);
            continue;
          }
          const c = cur.get(id) ?? ty;
          if (Math.abs(ty - c) < 0.5) {
            cur.set(id, ty);
            tweens.delete(id);
            continue;
          }
          // 目標が変わったらその時点の表示位置から張り直す。
          let tw = tweens.get(id);
          if (!tw || tw.to !== ty) {
            tw = { from: c, to: ty, start: now };
            tweens.set(id, tw);
          }
          const p = durMs <= 0 ? 1 : Math.min(1, (now - tw.start) / durMs);
          cur.set(id, tw.from + (tw.to - tw.from) * easeOutFn(p));
          if (p >= 1) tweens.delete(id);
          else moving = true;
        }
        // React を frame clock にせず、既存 SVG group の transform と connector
        // path だけを直接更新する。topology/model の再構築はデータ変更時に限定。
        measurePerfSync("timeline.laneFrame", () => {
          applyLanePresentationRef.current(cur);
        });
        // ドラッグ中は掴んでいる間ループを維持。退避が落ち着いたら停止。
        raf = moving || draggedId ? requestAnimationFrame(step) : 0;
      };
      raf = requestAnimationFrame(step);
      return () => {
        if (raf) cancelAnimationFrame(raf);
      };
    }, [isActive, targetKey, reducedMotion]);

    // topology は常にホーム座標で保持し、表示上の lane Y は SVG transform で
    // 適用する。これにより rAF 中の buildPlotLaneModel と reconciliation を廃止。
    let laneModel = homeLaneModel;
    // マーカードラッグ中のライブ・プレビューは scheduledCount/nearestSceneIndex に依存する
    // ため、それらが初期化される後段（xOf 群の後）で laneModel を差し替える。

    // merge の流入先(to)になっているマーカーの集合。subway と同じ白丸ドーナツで描く。
    // キー = `toThreadId:atNodeId`。
    const mergeTargetKeys = useMemo(() => {
      const set = new Set<string>();
      for (const b of branches) {
        if (b.kind === "merge") set.add(`${b.toThreadId}:${b.atNodeId}`);
      }
      return set;
    }, [branches]);

    // ── hover-dim（ヘッダー hover で当該スレッド以外を淡くする）──
    // スタイルは lit / dim の 2 値しかないので共有オブジェクトを使い回す
    // （レーン/コネクタ数 × 毎 render の新規オブジェクト生成を避ける）。
    const dimStyles = useMemo(
      () => ({
        lit: {
          opacity: 1,
          transition: reducedMotion ? undefined : dimTransition,
        } as React.CSSProperties,
        dim: {
          opacity: DIM_OPACITY,
          transition: reducedMotion ? undefined : dimTransition,
        } as React.CSSProperties,
      }),
      [reducedMotion],
    );
    /** スレッド単位の dim スタイル（hover 中の非対象を淡くしアニメーション）。 */
    const threadDimStyle = (threadId: string): React.CSSProperties =>
      hoveredThreadId && hoveredThreadId !== threadId
        ? dimStyles.dim
        : dimStyles.lit;
    const branchEnds = useMemo(() => {
      const m = new Map<string, { from: string; to: string }>();
      for (const b of branches)
        m.set(b.id, { from: b.fromThreadId, to: b.toThreadId });
      return m;
    }, [branches]);
    const threadColorById = useMemo(() => {
      const m = new Map<string, string | null>();
      for (const th of threads) m.set(th.id, th.color);
      return m;
    }, [threads]);
    // コネクタの dim 判定。hover 中のスレッドが出所(from)＝自分の色の線なら対象。
    // to 側でも色が一致すれば対象。別スレッド由来で色が異なる merge/branch は
    // 当該スレッドの hover では「自分の線ではない」ので対象に含めない（dim する）。
    const connectorDimStyle = (
      connId: string,
      connColor: string | null,
    ): React.CSSProperties => {
      if (!hoveredThreadId) return dimStyles.lit;
      const ends = branchEnds.get(connId);
      const hoveredColor = threadColorById.get(hoveredThreadId) ?? null;
      const lit =
        !!ends &&
        (ends.from === hoveredThreadId ||
          (ends.to === hoveredThreadId && connColor === hoveredColor));
      return lit ? dimStyles.lit : dimStyles.dim;
    };

    // ── マーカー追加のスケールイン検出（前回 render に無かった linkId だけ animate）──
    const knownLinkIdsRef = useRef<Set<string> | null>(null);
    const newMarkerIds = new Set<string>();
    if (knownLinkIdsRef.current !== null && !reducedMotion) {
      for (const l of links)
        if (!knownLinkIdsRef.current.has(l.id)) newMarkerIds.add(l.id);
    }
    useEffect(() => {
      knownLinkIdsRef.current = new Set(links.map((l) => l.id));
    }, [links]);

    // スレッド表示中は左にカプセル型ラベル列（ガター）を確保し、シーン列をその分右へ
    // 寄せる（ラベルがマーカーに被らない）。
    const padLeft = showThreads ? SUBWAY_LABEL_GUTTER : PAD_LEFT;

    /** その列でのレーンの実 Y（px）。yByColumn は threadsTop 基準の絶対 px。 */
    const laneSlotY = (lane: (typeof laneModel.lanes)[number], x: number) =>
      lane.yByColumn.get(x) ?? lane.y;

    const plotContentHeight = laneModel.contentHeight;
    const plotHasLanes = laneModel.lanes.length > 0;
    const svgHeight =
      showThreads && plotHasLanes
        ? Math.max(sceneAreaBottom, plotContentHeight + 16)
        : sceneAreaBottom;

    // Compute x positions
    const scheduledCount = unscheduledStartIndex ?? scenes.length;
    const visibleForWidth = Math.max(scheduledCount, 1);
    const totalWidth =
      weights && weights.length > 0
        ? padLeft + visibleForWidth * STEP * 2 + PAD_RIGHT
        : padLeft + scenes.length * STEP + PAD_RIGHT;

    const xOf = useCallback(
      (i: number): number => {
        if (i >= scheduledCount) {
          // Unscheduled: place below in a separate lane at same x step
          return padLeft + (i - scheduledCount) * STEP;
        }
        if (weights && weights.length > i) {
          return padLeft + weights[i] * (visibleForWidth * STEP * 2);
        }
        return padLeft + i * STEP;
      },
      [scheduledCount, padLeft, STEP, weights, visibleForWidth],
    );

    function yOf(i: number): number {
      return i >= scheduledCount ? UNSCHEDULED_Y : LANE_Y;
    }

    /** svgX に最も近いシーンの index（threads モードのマーカー追加位置決め）。
     *  未配置シーン(i >= scheduledCount)は xOf が scheduled 列へ折り重なり、最寄り
     *  判定が誤シーンを返すため scheduled 範囲に限定する（story-time の誤紐づけ防止）。 */
    function nearestSceneIndex(svgX: number): number {
      // scheduled が 0（story-time で全シーン未配置）のときは「該当なし」を返す。
      // 0 を返すと未配置シーンに不可視マーカーを作ってしまう。
      let best = scheduledCount > 0 ? 0 : -1;
      let bestDist = Infinity;
      for (let i = 0; i < scheduledCount; i++) {
        const d = Math.abs(xOf(i) - svgX);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      return best;
    }

    /** ドロップ x に最寄りの scheduled シーン id（無ければ undefined）。 */
    function nearestSceneId(svgX: number): string | undefined {
      const i = nearestSceneIndex(svgX);
      return i >= 0 ? scenes[i]?.id : undefined;
    }

    // マーカードラッグ中はドロップ先を解決し、その位置へマーカーを動かしたプレビュー
    // モデルへ差し替える（帯・コネクタが追従＝ライブ再計算）。nearestSceneIndex /
    // scheduledCount に依存するためここで適用する。ラベルドラッグ override 中
    // （laneModel !== homeLaneModel）は両者排他なので行わない。
    // ドロップ先の解決（resolveMarkerDrop）は軽いので毎 render 行い、高価な
    // buildPlotLaneModel の再構築は解決結果（離散値）が変わったときだけ行う
    // （mousemove 毎のフルレーン再構築を避ける）。判定は commitMarkerDrop と同一。
    const resolveMarkerDropDesc = (d: MarkerDragState) => {
      const dropCol = nearestSceneIndex(d.currentX);
      const dropNodeId = dropCol >= 0 ? scenes[dropCol]?.id : undefined;
      if (!dropNodeId) return null;
      const action = resolveMarkerDrop({
        dropY: d.currentY,
        sourceThreadId: d.threadId,
        nodeId: dropNodeId,
        columnSlots: homeLaneModel.lanes.map((l) => ({
          threadId: l.thread.id,
          y: l.yByColumn.get(dropCol) ?? l.y,
        })),
      });
      if (action.type === "none") return null;
      return {
        linkId: d.linkId,
        threadId: d.threadId,
        nodeId: d.nodeId,
        action,
      };
    };
    const markerDropDesc = markerDrag?.moved
      ? resolveMarkerDropDesc(markerDrag)
      : null;
    const markerDropKeyOf = (
      desc: ReturnType<typeof resolveMarkerDropDesc>,
    ): string | null =>
      desc
        ? [
            desc.linkId,
            desc.threadId,
            desc.nodeId,
            desc.action.type,
            desc.action.type === "move-scene"
              ? desc.action.nodeId
              : `${desc.action.fromThreadId}>${desc.action.toThreadId}@${desc.action.atNodeId}:${desc.action.kind}`,
          ].join("|")
        : null;
    // プレビュー再構築のキー。ドラッグ座標そのものではなく解決結果で比較する。
    const markerDropKey = markerDropKeyOf(markerDropDesc);
    markerDropKeyAtRef.current = (d) =>
      markerDropKeyOf(resolveMarkerDropDesc(d));
    const markerDropDescRef = useRef(markerDropDesc);
    markerDropDescRef.current = markerDropDesc;
    /**
     * マーカードラッグ中の「ライブ・プレビュー」レーンモデル。ドラッグ中マーカーを
     * 解決済みドロップ先へ移したリンク配列＋追従/新規エッジで buildPlotLaneModel を
     * 組み直す。解決不能（none / 列外）なら null（呼び出し側は homeLaneModel に
     * フォールバック）。desc の実体は ref から読み、markerDropKey に離散化して比較する。
     */
    const markerDragModel = useMemo(() => {
      const d = markerDropDescRef.current;
      if (!d) return null;
      const { action } = d;
      const newThread =
        action.type === "branch" ? action.toThreadId : d.threadId;
      const newScene =
        action.type === "move-scene" ? action.nodeId : action.atNodeId;
      const crossThread = newThread !== d.threadId;
      // ドラッグ中マーカーを移動先へ。
      const previewLinks = links.map((l) =>
        l.id === d.linkId ? { ...l, threadId: newThread, nodeId: newScene } : l,
      );
      // 既存アンカー（to===自スレッド && at===開始シーン）は追従。自己参照は落とす。
      const hasCoAnchor = links.some(
        (link) =>
          link.id !== d.linkId &&
          link.threadId === d.threadId &&
          link.nodeId === d.nodeId,
      );
      const anchored = hasCoAnchor
        ? []
        : branches.filter(
            (b) => b.atNodeId === d.nodeId && b.toThreadId === d.threadId,
          );
      let previewBranches = branches;
      if (anchored.length > 0) {
        previewBranches = branches
          .map((e) => {
            if (!(e.atNodeId === d.nodeId && e.toThreadId === d.threadId))
              return e;
            const resTo = crossThread ? newThread : e.toThreadId;
            if (e.fromThreadId === resTo) return null; // 自己参照
            return crossThread
              ? { ...e, toThreadId: newThread, atNodeId: newScene }
              : { ...e, atNodeId: newScene };
          })
          .filter((b): b is (typeof branches)[number] => b !== null);
      } else if (action.type === "branch" && crossThread) {
        // 別スレッドへ → 新規 branch/merge のコネクタをプレビュー表示（重複時は出さない）。
        const isDup = branches.some(
          (b) =>
            b.fromThreadId === action.fromThreadId &&
            b.toThreadId === action.toThreadId &&
            b.atNodeId === action.atNodeId &&
            b.kind === action.kind,
        );
        if (!isDup)
          previewBranches = [
            ...branches,
            {
              id: "__preview_branch__",
              projectId: "",
              fromThreadId: action.fromThreadId,
              toThreadId: action.toThreadId,
              atNodeId: action.atNodeId,
              kind: action.kind,
              semanticKey: `${action.fromThreadId}|${action.toThreadId}|${action.atNodeId}|${action.kind}`,
              version: 0,
              createdAt: "",
              updatedAt: "",
            },
          ];
      }
      return buildPlotLaneModel({
        threads,
        links: previewLinks,
        sceneX,
        laneTop: threadsTop,
        branches: previewBranches,
        scheduledCount: scheduledCountForLanes,
        subwaySort: plotSubwaySort,
      });
      // markerDropKey は ref 経由で読む desc（毎 mousemove で識別子が変わる）を
      // 離散値へ縮約した再計算キー。本文では未使用だが意図的に依存に含める。
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
      markerDropKey,
      threads,
      links,
      branches,
      sceneX,
      threadsTop,
      scheduledCountForLanes,
      plotSubwaySort,
    ]);
    if (markerDrag?.moved && laneModel === homeLaneModel) {
      laneModel = markerDragModel ?? laneModel;
    }

    // from 列にチップ（マーカー）があるコネクタは、ランプ根本がそのチップの下に隠れる。
    // スレッドごとに「列 → phaseType」を引けるようにして、ランプ始点をチップ幅ぶん左へ
    // 逃がす判定に使う（描画は下の connectors マップ）。レーン構造が変わったときだけ
    // 再構築する（毎 render の O(lanes×markers) を避ける）。
    const markerPhaseByThreadCol = useMemo(() => {
      const byThread = new Map<string, Map<number, PlotPhaseType>>();
      for (const lane of laneModel.lanes) {
        const cols = new Map<number, PlotPhaseType>();
        for (const mk of lane.markers) cols.set(mk.x, mk.phaseType);
        byThread.set(lane.thread.id, cols);
      }
      return byThread;
    }, [laneModel.lanes]);

    // 分岐 / 合流コネクタのジオメトリ（ランプの逃がし量と path 文字列）。hover 等
    // コネクタと無関係な再 render での再構築を避け、モデル / ズームが変わった
    // ときだけ組み直す（文字列構築とチップ幅判定を render ループから外す）。
    // 描画されない状態（scenes モード / reading 以外）では組み立てない。
    const connectorGeometry = useMemo(() => {
      if (!showThreads || axisMode !== "reading") return [];
      return laneModel.connectors.map((c) => {
        const X = xOf(c.x);
        // from 列に拡大チップ（マーカー）があると、ランプ根本がチップ下に隠れる。
        // その時はランプ始点を「チップ左端 - 余白」まで左へ逃がして根本を見せる。
        // チップが無い（帯のまま渡る）/縮小時（点）は従来どおり CONNECTOR_RAMP。
        const fromPhase = markerPhaseByThreadCol.get(c.fromThreadId)?.get(c.x);
        let ramp = CONNECTOR_RAMP;
        if (fromPhase && STEP >= CHIP_MIN_STEP) {
          const fromChipW = phaseChip.get(fromPhase)?.chipW ?? 28;
          // 余白（根本の出っ張り）は倍率に応じてスケールさせる。チップ幅は
          // ズーム非依存の固定 px なので chipW/2（チップ下に隠れない最低限）は
          // 常に確保し、追加の逃がし量だけ zoom 倍にする（拡大ほど大きく逃がす／
          // チップ表示下限の低ズームでは前の列へ食い込みにくくする）。
          ramp = Math.max(
            CONNECTOR_RAMP,
            fromChipW / 2 + CONNECTOR_RAMP_MARGIN * zoom,
          );
        }
        // from レーン(X-ramp) から to レーン(X=マーカー) へ手前から斜めに流れ込む。
        const d = `M ${X - ramp} ${c.fromY} C ${X - ramp * 0.4} ${c.fromY}, ${X - ramp * 0.6} ${c.toY}, ${X} ${c.toY}`;
        return { ...c, d, xPx: X, ramp };
      });
    }, [
      showThreads,
      axisMode,
      laneModel.connectors,
      markerPhaseByThreadCol,
      phaseChip,
      xOf,
      STEP,
      zoom,
    ]);

    const laneHomeYById = useMemo(
      () =>
        new Map(
          laneModel.lanes.map((lane) => [lane.thread.id, lane.y] as const),
        ),
      [laneModel.lanes],
    );
    const connectorGeometryById = useMemo(
      () =>
        new Map(
          connectorGeometry.map((connector) => [connector.id, connector]),
        ),
      [connectorGeometry],
    );
    applyLanePresentationRef.current = (positions) => {
      const svg = svgRef.current;
      if (!svg) return;
      const offsets = new Map<string, number>();
      for (const [id, homeY] of laneHomeYById) {
        offsets.set(id, (positions.get(id) ?? homeY) - homeY);
      }
      svg
        .querySelectorAll<SVGGElement>("[data-lane-transform-id]")
        .forEach((element) => {
          const id = element.getAttribute("data-lane-transform-id");
          const offset = id ? (offsets.get(id) ?? 0) : 0;
          if (Math.abs(offset) < 0.01) element.removeAttribute("transform");
          else element.setAttribute("transform", `translate(0 ${offset})`);
        });
      svg
        .querySelectorAll<SVGPathElement>("[data-lane-animated-connector]")
        .forEach((element) => {
          const id = element.getAttribute("data-lane-animated-connector");
          const geometry = id ? connectorGeometryById.get(id) : undefined;
          const ends = id ? branchEnds.get(id) : undefined;
          if (!geometry || !ends) return;
          const fromY = geometry.fromY + (offsets.get(ends.from) ?? 0);
          const toY = geometry.toY + (offsets.get(ends.to) ?? 0);
          element.setAttribute(
            "d",
            `M ${geometry.xPx - geometry.ramp} ${fromY} C ${geometry.xPx - geometry.ramp * 0.4} ${fromY}, ${geometry.xPx - geometry.ramp * 0.6} ${toY}, ${geometry.xPx} ${toY}`,
          );
        });
    };
    useLayoutEffect(() => {
      applyLanePresentationRef.current(animatedYRef.current);
    }, [laneHomeYById, connectorGeometryById, targetKey]);

    function handleLaneDoubleClick(
      e: React.MouseEvent<SVGRectElement>,
      threadId: string,
    ) {
      const rect = svgRef.current?.getBoundingClientRect();
      const svgX = e.clientX - (rect?.left ?? 0);
      const sceneId = nearestSceneId(svgX);
      if (sceneId) {
        void usePlotThreadStore
          .getState()
          .addMarker(threadId, sceneId, "develop");
      }
    }

    const pinsByNode = new Map<string, PhasePinData[]>();
    for (const pin of phasePins) {
      const list = pinsByNode.get(pin.nodeId) ?? [];
      list.push(pin);
      pinsByNode.set(pin.nodeId, list);
    }

    const canDrag = !!onDropStoryTime;

    function handleDotMouseDown(
      e: React.MouseEvent<SVGCircleElement>,
      nodeId: string,
      originIndex: number,
    ) {
      if (!isActive) return;
      if (!canDrag) return;
      if (e.button !== 0) return; // 左ボタンのみ（中ボタンはパンへ）
      e.preventDefault();
      const rect = svgRef.current?.getBoundingClientRect();
      const svgX = e.clientX - (rect?.left ?? 0);
      const svgY = e.clientY - (rect?.top ?? 0);
      const next = {
        nodeId,
        startX: svgX,
        startClientX: e.clientX,
        startClientY: e.clientY,
        currentX: svgX,
        currentY: svgY,
        originIndex,
        moved: false,
      };
      dragRef.current = next;
      sceneDragSvgOriginRef.current = {
        left: rect?.left ?? 0,
        top: rect?.top ?? 0,
        scrollLeft: containerRef.current?.scrollLeft ?? 0,
        scrollTop: containerRef.current?.scrollTop ?? 0,
      };
      sceneDragPresentationOriginRef.current = {
        x: xOf(originIndex),
        y: yOf(originIndex),
      };
      sceneDragPresentedRef.current = null;
      sceneDragPreviewDirtyRef.current = true;
      const scene = scenes[originIndex];
      const layer = sceneDragLayerRef.current;
      if (layer) {
        layer.style.visibility = "visible";
        layer.style.opacity = originIndex >= scheduledCount ? "0.55" : "1";
      }
      const dot = sceneDragDotRef.current;
      if (dot) {
        dot.style.backgroundColor =
          STATUS_FILL[scene?.status ?? "outline"] ?? STATUS_FILL.outline;
        dot.style.borderColor = selectedNodeIds.includes(nodeId)
          ? "white"
          : "transparent";
      }
      if (sceneDragActiveRingRef.current) {
        sceneDragActiveRingRef.current.style.display =
          nodeId === activeSceneId ? "" : "none";
      }
      if (sceneDragUnscheduledHighlightRef.current) {
        sceneDragUnscheduledHighlightRef.current.style.display =
          showUnscheduledZone ? "" : "none";
      }
      applySceneDragPresentation(next);
      // The bubble-phase background-pan handler runs in the same native event.
      // Mark this synchronously so it delegates to the scene drag without
      // waiting for a React render of the 5k-marker topology.
      dragActiveRef.current = true;
      sceneDragScheduleFrameRef.current();
    }

    function handleDotContextMenu(
      e: React.MouseEvent<SVGCircleElement>,
      scene: TreeNodeData,
    ) {
      e.preventDefault();
      setContextMenu({ node: scene, x: e.clientX, y: e.clientY });
    }

    function commitDrop(current: DragState, clientX: number, clientY: number) {
      if (!onDropStoryTime) return;
      const rect = svgRef.current?.getBoundingClientRect();
      const svgX = clientX - (rect?.left ?? 0);
      const toUnscheduled =
        showUnscheduledZone && clientY - (rect?.top ?? 0) > UNSCHEDULED_Y - 20;

      if (toUnscheduled) {
        onDropStoryTime(current.nodeId, null, null, true);
      } else {
        // Preserve original scene index so xOf() returns the correct x position.
        // Filtering first then using the filtered index causes xOf() to compute
        // positions for wrong slots (off-by-one or more after the removed node).
        const scheduledWithOrigin = scenes
          .slice(0, scheduledCount)
          .map((scene, origIdx) => ({ scene, origIdx }))
          .filter(({ scene }) => scene.id !== current.nodeId);

        let insertIdx = scheduledWithOrigin.length;
        for (let i = 0; i < scheduledWithOrigin.length; i++) {
          if (xOf(scheduledWithOrigin[i].origIdx) > svgX) {
            insertIdx = i;
            break;
          }
        }
        const prevKey =
          insertIdx > 0
            ? (scheduledWithOrigin[insertIdx - 1].scene.storyTimeOrder ?? null)
            : null;
        const nextKey =
          insertIdx < scheduledWithOrigin.length
            ? (scheduledWithOrigin[insertIdx].scene.storyTimeOrder ?? null)
            : null;
        onDropStoryTime(
          current.nodeId,
          prevKey,
          nextKey,
          false,
          scheduledWithOrigin[insertIdx]?.scene.id ?? null,
        );
      }
    }
    const commitDropRef = useRef(commitDrop);
    commitDropRef.current = commitDrop;

    // ドラッグ中はdocumentレベルでmousemove/mouseupを捕捉する。
    // SVGの外にマウスが出てもドラッグが継続し、mouseupで正しくドロップされる。
    useEffect(() => {
      if (!isActive) return;
      let pointerFrame: number | null = null;

      function flushPointerPreview(frameTimestamp?: number) {
        // Keep the frame clock pre-armed for the whole active gesture. If the
        // next rAF were registered only after a mousemove, the time between two
        // sparse input samples would be misreported as a missed presentation
        // frame. Scheduling first also means real pointer work cannot delay the
        // registration of the following frame.
        pointerFrame =
          typeof requestAnimationFrame === "function"
            ? requestAnimationFrame(flushPointerPreview)
            : null;
        if (frameTimestamp !== undefined) {
          recordAnimationFrameInterval(
            "timeline.pointerFrame.interval",
            frameTimestamp,
          );
        }
        if (!sceneDragPreviewDirtyRef.current) return;
        sceneDragPreviewDirtyRef.current = false;
        measurePerfSync("timeline.pointerFrame.work", () => {
          const current = dragRef.current;
          if (current) applySceneDragPresentation(current);
        });
      }

      function schedulePointerPreview() {
        if (pointerFrame !== null) return;
        if (typeof requestAnimationFrame !== "function") {
          flushPointerPreview();
          return;
        }
        pointerFrame = requestAnimationFrame(flushPointerPreview);
      }

      function cancelPointerFrame() {
        if (pointerFrame === null) return;
        cancelAnimationFrame(pointerFrame);
        pointerFrame = null;
      }

      function hideSceneDragLayer() {
        const layer = sceneDragLayerRef.current;
        if (layer) layer.style.visibility = "hidden";
      }

      // The SVG cannot move during a scene drag, so reuse the origin captured
      // at mousedown. Reading its bounding box after changing SVG geometry
      // would synchronously flush style/layout on every pointer sample.
      function trackPointer(current: DragState, e: MouseEvent): DragState {
        const origin = sceneDragSvgOriginRef.current;
        const scrollLeft = containerRef.current?.scrollLeft ?? 0;
        const scrollTop = containerRef.current?.scrollTop ?? 0;
        const svgX =
          e.clientX -
          (origin?.left ?? 0) +
          (scrollLeft - (origin?.scrollLeft ?? 0));
        const svgY =
          e.clientY -
          (origin?.top ?? 0) +
          (scrollTop - (origin?.scrollTop ?? 0));
        return {
          ...current,
          currentX: svgX,
          currentY: svgY,
          moved:
            current.moved ||
            Math.abs(e.clientX - current.startClientX) >
              MARKER_DRAG_THRESHOLD ||
            Math.abs(e.clientY - current.startClientY) > MARKER_DRAG_THRESHOLD,
        };
      }

      function onMove(e: MouseEvent) {
        const current = dragRef.current;
        if (!current) return;
        dragRef.current = trackPointer(current, e);
        sceneDragPreviewDirtyRef.current = true;
        schedulePointerPreview();
      }

      function onUp(e: MouseEvent) {
        if (e.button !== 0) return; // 左ボタン release のみ確定（中/右 release は無視）
        cancelPointerFrame();
        // 原点を消す前に、離した位置も判定に入れる（mousemove が来ないことがある）。
        const current = dragRef.current
          ? trackPointer(dragRef.current, e)
          : null;
        dragRef.current = null;
        sceneDragSvgOriginRef.current = null;
        sceneDragPresentationOriginRef.current = null;
        sceneDragPresentedRef.current = null;
        sceneDragPreviewDirtyRef.current = false;
        dragActiveRef.current = false;
        hideSceneDragLayer();
        // 押して離しただけ（開く・選ぶ操作）では作中時間を書き換えない。
        if (current?.moved) {
          commitDropRef.current(current, e.clientX, e.clientY);
        }
      }

      function onBlur() {
        cancelPointerFrame();
        dragRef.current = null;
        sceneDragSvgOriginRef.current = null;
        sceneDragPresentationOriginRef.current = null;
        sceneDragPresentedRef.current = null;
        sceneDragPreviewDirtyRef.current = false;
        dragActiveRef.current = false;
        hideSceneDragLayer();
      }

      sceneDragScheduleFrameRef.current = schedulePointerPreview;
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onBlur);
      return () => {
        cancelPointerFrame();
        sceneDragSvgOriginRef.current = null;
        sceneDragPresentationOriginRef.current = null;
        sceneDragPresentedRef.current = null;
        sceneDragPreviewDirtyRef.current = false;
        dragRef.current = null;
        dragActiveRef.current = false;
        hideSceneDragLayer();
        sceneDragScheduleFrameRef.current = () => {};
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
      };
    }, [applySceneDragPresentation, isActive]);

    // ─── プロットマーカーのドラッグ（移動 / 分岐・合流作成） ───
    function handleMarkerMouseDown(
      e: React.MouseEvent<SVGElement>,
      linkId: string,
      threadId: string,
      nodeId: string,
      color: string | null,
    ) {
      if (!isActive) return;
      if (!showThreads) return;
      if (e.button !== 0) return; // 左ボタンのみ（中ボタンはパンへ）
      e.stopPropagation();
      const rect = svgRef.current?.getBoundingClientRect();
      const svgX = e.clientX - (rect?.left ?? 0);
      const svgY = e.clientY - (rect?.top ?? 0);
      const next: MarkerDragState = {
        linkId,
        threadId,
        nodeId,
        color,
        startX: svgX,
        startY: svgY,
        currentX: svgX,
        currentY: svgY,
        moved: false,
      };
      markerDragRef.current = next;
      markerDropKeyRef.current = null;
      setMarkerDrag(next);
    }

    function commitMarkerDrop(d: MarkerDragState) {
      // 動いていなければクリック扱い＝選択。subway view と同じく、マーカーが乗る
      // シーンも併せて選択する（インスペクタはマーカー、本文側はそのシーンへ）。
      if (!d.moved) {
        onSelectScene(d.nodeId);
        onSelectMarker?.(d.linkId);
        return;
      }
      // ドロップ列のライブスロット順で方向を判定する（固定 sortOrder ではない）。
      // 各レーンの当該列スロット Y（無ければアンカー lane.y）を渡す。
      const dropCol = nearestSceneIndex(d.currentX);
      const dropNodeId = dropCol >= 0 ? scenes[dropCol]?.id : undefined;
      const action = resolveMarkerDrop({
        dropY: d.currentY,
        sourceThreadId: d.threadId,
        nodeId: dropNodeId,
        // ドロップ判定はホーム位置（プレビュー override 後の laneModel ではなく）で行う。
        columnSlots: homeLaneModel.lanes.map((l) => ({
          threadId: l.thread.id,
          y: l.yByColumn.get(dropCol) ?? l.y,
        })),
      });
      if (action.type === "none") return;

      const store = usePlotThreadStore.getState();
      const newThread =
        action.type === "branch" ? action.toThreadId : d.threadId;
      const newScene =
        action.type === "move-scene" ? action.nodeId : action.atNodeId;
      const crossThread = newThread !== d.threadId;
      const hasCoAnchor = store.links.some(
        (link) =>
          link.id !== d.linkId &&
          link.threadId === d.threadId &&
          link.nodeId === d.nodeId,
      );
      const anchored = hasCoAnchor
        ? []
        : store.branches.filter(
            (branch) =>
              branch.atNodeId === d.nodeId && branch.toThreadId === d.threadId,
          );

      let operation: Promise<void>;
      if (anchored.length > 0) {
        const branchUpdates = [];
        const branchDeletes: string[] = [];
        for (const branch of anchored) {
          const reboundTarget = crossThread ? newThread : branch.toThreadId;
          const isSelf = branch.fromThreadId === reboundTarget;
          const isDuplicate = store.branches.some(
            (candidate) =>
              candidate.id !== branch.id &&
              candidate.fromThreadId === branch.fromThreadId &&
              candidate.toThreadId === reboundTarget &&
              candidate.atNodeId === newScene &&
              candidate.kind === branch.kind,
          );
          if (isSelf || isDuplicate) {
            branchDeletes.push(branch.id);
          } else {
            branchUpdates.push({
              id: branch.id,
              patch: crossThread
                ? { toThreadId: newThread, atNodeId: newScene }
                : { atNodeId: newScene },
            });
          }
        }
        operation = store.moveMarkerBundle({
          markerId: d.linkId,
          markerPatch: crossThread
            ? { threadId: newThread, nodeId: newScene }
            : { nodeId: newScene },
          branchUpdates,
          branchDeletes,
        });
      } else if (action.type === "move-scene") {
        operation = store.moveMarkerBundle({
          markerId: d.linkId,
          markerPatch: { nodeId: action.nodeId },
        });
      } else {
        const isDuplicate = store.branches.some(
          (branch) =>
            branch.fromThreadId === action.fromThreadId &&
            branch.toThreadId === action.toThreadId &&
            branch.atNodeId === action.atNodeId &&
            branch.kind === action.kind,
        );
        if (isDuplicate) return;
        operation = store.moveMarkerBundle({
          markerId: d.linkId,
          markerPatch: {
            threadId: action.toThreadId,
            nodeId: action.atNodeId,
          },
          branchCreates: [
            {
              fromThreadId: action.fromThreadId,
              toThreadId: action.toThreadId,
              atNodeId: action.atNodeId,
              kind: action.kind,
            },
          ],
        });
      }
      void operation.catch((error: unknown) => {
        debugLog.error(
          "plot-thread",
          "Atomic marker move failed",
          errorDetail(error),
        );
        toast.error(t("plotThread.moveFailed", "マーカーの移動に失敗しました"));
      });
    }
    const commitMarkerDropRef = useRef(commitMarkerDrop);
    commitMarkerDropRef.current = commitMarkerDrop;

    function handleMarkerContextMenu(
      e: React.MouseEvent<SVGElement>,
      linkId: string,
      phaseType: PlotPhaseType,
      nodeId: string,
      threadId: string,
    ) {
      e.preventDefault();
      e.stopPropagation();
      setMarkerMenu({
        linkId,
        phaseType,
        nodeId,
        threadId,
        x: e.clientX,
        y: e.clientY,
      });
    }

    const markerDragActive = markerDrag !== null;
    useEffect(() => {
      if (!isActive || !markerDragActive) return;
      let pointerFrame: number | null = null;
      function flushPointerPreview(frameTimestamp?: number) {
        pointerFrame = null;
        if (frameTimestamp !== undefined) {
          recordAnimationFrameInterval(
            "timeline.pointerFrame.interval",
            frameTimestamp,
          );
        }
        measurePerfSync("timeline.pointerFrame.work", () => {
          const current = markerDragRef.current;
          if (!current?.moved) return;

          // The ghost follows the latest pointer sample once per animation frame.
          markerGhostRef.current?.setAttribute("cx", String(current.currentX));
          markerGhostRef.current?.setAttribute("cy", String(current.currentY));

          const nextDropKey = markerDropKeyAtRef.current(current);
          if (
            !markerDragRenderedRef.current?.moved ||
            nextDropKey !== markerDropKeyRef.current
          ) {
            markerDropKeyRef.current = nextDropKey;
            setMarkerDrag(current);
          }
        });
      }
      function schedulePointerPreview() {
        if (pointerFrame !== null) return;
        if (typeof requestAnimationFrame !== "function") {
          flushPointerPreview();
          return;
        }
        pointerFrame = requestAnimationFrame(flushPointerPreview);
      }
      function cancelPointerFrame() {
        if (pointerFrame === null) return;
        cancelAnimationFrame(pointerFrame);
        pointerFrame = null;
      }
      function onMove(e: MouseEvent) {
        const current = markerDragRef.current;
        if (!current) return;
        const rect = svgRef.current?.getBoundingClientRect();
        const svgX = e.clientX - (rect?.left ?? 0);
        const svgY = e.clientY - (rect?.top ?? 0);
        const moved =
          current.moved ||
          Math.abs(svgX - current.startX) > MARKER_DRAG_THRESHOLD ||
          Math.abs(svgY - current.startY) > MARKER_DRAG_THRESHOLD;
        const next = {
          ...current,
          currentX: svgX,
          currentY: svgY,
          moved,
        };
        markerDragRef.current = next;
        if (!moved) return;
        schedulePointerPreview();
      }
      function onUp(e: MouseEvent) {
        if (e.button !== 0) return; // 左ボタン release のみ確定（中/右 release は無視）
        cancelPointerFrame();
        // 副作用は updater の外で実行する（StrictMode の二重 invoke で
        // addBranch/updateMarker が重複発火するのを防ぐ。scene drag の onUp と同型）。
        const current = markerDragRef.current;
        if (current) commitMarkerDropRef.current(current);
        markerDragRef.current = null;
        markerDropKeyRef.current = null;
        setMarkerDrag(null);
      }
      function onBlur() {
        cancelPointerFrame();
        markerDragRef.current = null;
        markerDropKeyRef.current = null;
        setMarkerDrag(null);
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onBlur);
      return () => {
        cancelPointerFrame();
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
      };
    }, [isActive, markerDragActive]);

    // スレッドヘッダーの縦ドラッグ並べ替え（手動順=subwaySort OFF のときのみ並べ替え）。
    function handleLabelMouseDown(
      e: React.MouseEvent<SVGElement>,
      threadId: string,
    ) {
      if (!isActive) return;
      if (e.button !== 0) return; // 左ボタンのみ（中ボタンはパンへ）
      e.stopPropagation();
      const rect = svgRef.current?.getBoundingClientRect();
      const svgY = e.clientY - (rect?.top ?? 0);
      const next = {
        threadId,
        startY: svgY,
        currentY: svgY,
        moved: false,
      };
      labelDragRef.current = next;
      labelDragRowRef.current = null;
      setLabelDrag(next);
    }

    function commitLabelDrop(d: {
      threadId: string;
      moved: boolean;
      currentY: number;
    }) {
      // 動いていなければクリック扱い＝スレッド選択。
      if (!d.moved) {
        onSelectThread?.(d.threadId);
        return;
      }
      // subwaySort 中は自動配置なので並べ替えしない（クリック選択のみ）。
      if (plotSubwaySort) return;
      const ordered = [...threads].sort((a, b) => {
        const c = cmpKeys(a.sortOrder, b.sortOrder);
        return c !== 0 ? c : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const n = ordered.length;
      // ドロップ Y → 行 index（home 行 = threadsTop + row*LANE_HEIGHT）。
      const targetRow = Math.max(
        0,
        Math.min(n - 1, Math.round((d.currentY - threadsTop) / LANE_HEIGHT)),
      );
      const cur = ordered.findIndex((t) => t.id === d.threadId);
      if (cur === -1 || targetRow === cur) return; // 移動なし
      // 自分を除いた並びの targetRow 位置へ挿入（= その視覚行へ移動）。
      const without = ordered.filter((t) => t.id !== d.threadId);
      const idx = Math.max(0, Math.min(targetRow, without.length));
      const newKey = generateKeyBetween(
        without[idx - 1] ? without[idx - 1].sortOrder : null,
        without[idx] ? without[idx].sortOrder : null,
      );
      void usePlotThreadStore.getState().reorderThread(d.threadId, newKey);
    }
    const commitLabelDropRef = useRef(commitLabelDrop);
    commitLabelDropRef.current = commitLabelDrop;

    const labelDragInProgress = labelDrag !== null;
    useEffect(() => {
      if (!isActive || !labelDragInProgress) return;
      let pointerFrame: number | null = null;
      function flushPointerPreview(frameTimestamp?: number) {
        pointerFrame = null;
        if (frameTimestamp !== undefined) {
          recordAnimationFrameInterval(
            "timeline.pointerFrame.interval",
            frameTimestamp,
          );
        }
        measurePerfSync("timeline.pointerFrame.work", () => {
          const current = labelDragRef.current;
          if (!current?.moved) return;
          const lastRowY =
            threadsTop + Math.max(0, threads.length - 1) * LANE_HEIGHT;
          const clampedY = Math.max(
            threadsTop,
            Math.min(lastRowY, current.currentY),
          );
          const row = Math.max(
            0,
            Math.min(
              threads.length - 1,
              Math.round((clampedY - threadsTop) / LANE_HEIGHT),
            ),
          );
          if (!plotSubwaySort) {
            // Keep the grabbed lane under the pointer imperatively. React only needs
            // to run when the discrete row changes so sibling-lane targets can swap.
            targetYRef.current.set(current.threadId, clampedY);
            animatedYRef.current.set(current.threadId, clampedY);
            applyLanePresentationRef.current(animatedYRef.current);
          }
          if (!current.moved || row !== labelDragRowRef.current) {
            labelDragRowRef.current = row;
            setLabelDrag({ ...current, currentY: clampedY });
          }
        });
      }
      function schedulePointerPreview() {
        if (pointerFrame !== null) return;
        if (typeof requestAnimationFrame !== "function") {
          flushPointerPreview();
          return;
        }
        pointerFrame = requestAnimationFrame(flushPointerPreview);
      }
      function cancelPointerFrame() {
        if (pointerFrame === null) return;
        cancelAnimationFrame(pointerFrame);
        pointerFrame = null;
      }
      function onMove(e: MouseEvent) {
        const current = labelDragRef.current;
        if (!current) return;
        const rect = svgRef.current?.getBoundingClientRect();
        const svgY = e.clientY - (rect?.top ?? 0);
        const moved =
          current.moved ||
          Math.abs(svgY - current.startY) > MARKER_DRAG_THRESHOLD;
        labelDragRef.current = { ...current, currentY: svgY, moved };
        if (moved) schedulePointerPreview();
      }
      function onUp(e: MouseEvent) {
        if (e.button !== 0) return; // 左ボタン release のみ確定（中/右 release は無視）
        cancelPointerFrame();
        const current = labelDragRef.current;
        if (current) commitLabelDropRef.current(current);
        labelDragRef.current = null;
        labelDragRowRef.current = null;
        setLabelDrag(null);
      }
      function onBlur() {
        cancelPointerFrame();
        labelDragRef.current = null;
        labelDragRowRef.current = null;
        setLabelDrag(null);
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onBlur);
      return () => {
        cancelPointerFrame();
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onBlur);
      };
    }, [
      isActive,
      labelDragInProgress,
      plotSubwaySort,
      threads.length,
      threadsTop,
    ]);

    useEffect(() => {
      if (isActive) return;
      dragRef.current = null;
      sceneDragSvgOriginRef.current = null;
      sceneDragPresentationOriginRef.current = null;
      sceneDragPresentedRef.current = null;
      sceneDragPreviewDirtyRef.current = false;
      markerDragRef.current = null;
      markerDropKeyRef.current = null;
      labelDragRef.current = null;
      labelDragRowRef.current = null;
      dragActiveRef.current = false;
      if (sceneDragLayerRef.current) {
        sceneDragLayerRef.current.style.visibility = "hidden";
      }
      setMarkerDrag(null);
      setLabelDrag(null);
    }, [isActive]);

    // Restore scroll position when scrollOffset changes from the store (e.g. after settings load).
    // isRestoringRef prevents the scroll event from writing back the same value.
    useEffect(() => {
      if (!isActive) return;
      const el = containerRef.current;
      if (!el || el.scrollLeft === scrollOffset) return;
      isRestoringRef.current = true;
      el.scrollLeft = scrollOffset;
      requestAnimationFrame(() => {
        isRestoringRef.current = false;
      });
    }, [isActive, scrollOffset]);

    // Persist scroll position on user-initiated scroll.
    const handleScroll = useCallback(() => {
      if (isRestoringRef.current) return;
      const el = containerRef.current;
      if (el) setScrollOffset(el.scrollLeft);
      if (dragRef.current) {
        sceneDragPreviewDirtyRef.current = true;
        sceneDragScheduleFrameRef.current();
      }
    }, [setScrollOffset]);

    // 選択中のマーカー / スレッドをビューへスクロールして見せる（キーボードナビや
    // クリック選択で画面外に出ているとき）。横（シーン列）と縦（レーン）両方。
    useEffect(() => {
      if (!isActive) return;
      if (!showThreads || planSelection.plan) return;
      const sel = selectedPlotLinkId
        ? `[data-testid="plot-marker-${selectedPlotLinkId}"]`
        : selectedPlotThreadId
          ? `[data-testid="plot-lane-label-${selectedPlotThreadId}"]`
          : null;
      if (!sel) return;
      const el = svgRef.current?.querySelector(sel) as
        | (Element & { scrollIntoView?: (opts?: unknown) => void })
        | null;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }, [
      isActive,
      selectedPlotLinkId,
      selectedPlotThreadId,
      showThreads,
      planSelection.plan,
    ]);

    // マウスホイール（縦回転）でズーム。横スクロールしたいときは Shift+ホイール、
    // またはトラックパッドの横スワイプ（横優位の入力）をブラウザ既定の横スクロール
    // に委ねる。passive:false でないと preventDefault できない。
    // Depends on containerEl (not just []) so the listener re-attaches when scenes
    // load after the first render and the container div appears for the first time.
    useEffect(() => {
      if (!containerEl || !isActive) return;
      const onWheel = (e: WheelEvent) => {
        // 横優位の入力（Shift+ホイール / トラックパッド横スワイプ）は横スクロールへ。
        // `>=` にすることで deltaY=0（横スワイプ / 慣性スクロール終端の 0,0 イベント）
        // を確実にズーム対象外にする（誤ズームアウト防止）。
        if (e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
        e.preventDefault();
        const store = useTimelineStore.getState();
        const prevZoom = store.zoom;
        // deltaY 量に比例した連続係数（旧 固定 1.25x 刻みのカクつきを解消）。
        const factor = zoomFactorFromWheel(e.deltaY, e.deltaMode);
        store.setZoom(prevZoom * factor);
        const nextZoom = useTimelineStore.getState().zoom;
        // ズーム限界でクランプされ倍率が変わらないなら、スクロール調整は不要。
        if (nextZoom === prevZoom) return;
        // zoom-to-cursor: カーソル下の点を画面上の同じ位置に保つ新しい scrollLeft を
        // 算出して退避する（適用は幅更新後の layout effect で）。
        // base はバースト連鎖に対応するため、未適用の pending があればそれを起点にする
        // （前イベントの nextZoom == 今回の prevZoom なので連鎖が一貫する）。
        const rect = containerEl.getBoundingClientRect();
        const cursorX = e.clientX - rect.left;
        const padLeft = store.showThreads ? SUBWAY_LABEL_GUTTER : PAD_LEFT;
        const base = pendingZoomScrollRef.current ?? containerEl.scrollLeft;
        pendingZoomScrollRef.current = computeZoomScrollLeft(
          base,
          cursorX,
          padLeft,
          prevZoom,
          nextZoom,
        );
      };
      containerEl.addEventListener("wheel", onWheel, { passive: false });
      return () => containerEl.removeEventListener("wheel", onWheel);
    }, [containerEl, isActive]);

    // 中ボタン(ホイール)ドラッグでハンドツール・パン。capture 段で button===1 を
    // 横取りし、子（dot/ラベル）の左ボタンドラッグや OS の autoscroll を抑止する。
    // 横・縦の両 overflow をドラッグ量ぶんスクロール（scroll イベント経由で
    // scrollOffset も同期され固定ラベルが追従する）。
    useEffect(() => {
      if (!containerEl || !isActive) return;
      let panning = false;
      let startX = 0;
      let startY = 0;
      let startScrollLeft = 0;
      let startScrollTop = 0;

      const onMove = (e: MouseEvent) => {
        if (!panning) return;
        e.preventDefault();
        // コンテンツを掴んで動かす感覚＝マウス移動と逆向きにスクロールさせる。
        containerEl.scrollLeft = startScrollLeft - (e.clientX - startX);
        containerEl.scrollTop = startScrollTop - (e.clientY - startY);
      };
      const endPan = () => {
        if (!panning) return;
        panning = false;
        setIsPanning(false);
        document.removeEventListener("mousemove", onMove, true);
        document.removeEventListener("mouseup", onUp, true);
        window.removeEventListener("blur", endPan);
      };
      const onUp = (e: MouseEvent) => {
        if (e.button !== 1) return; // 中ボタン release のみでパン終了
        e.preventDefault();
        endPan();
      };
      const onDown = (e: MouseEvent) => {
        if (e.button !== 1) return; // 中ボタンのみ
        // 左ボタンドラッグ進行中はパンを始めない（座標飛び/誤コミット防止）。
        if (dragActiveRef.current) return;
        e.preventDefault(); // OS の autoscroll を抑止
        // stopPropagation はしない: 子ドラッグは button ガードで無効化済みで、
        // mousedown を document まで通すことで外側クリックで閉じる系メニューを正しく閉じる。
        panning = true;
        startX = e.clientX;
        startY = e.clientY;
        startScrollLeft = containerEl.scrollLeft;
        startScrollTop = containerEl.scrollTop;
        setIsPanning(true);
        document.addEventListener("mousemove", onMove, true);
        document.addEventListener("mouseup", onUp, true);
        window.addEventListener("blur", endPan);
      };

      containerEl.addEventListener("mousedown", onDown, true);
      return () => {
        containerEl.removeEventListener("mousedown", onDown, true);
        endPan();
      };
    }, [containerEl, isActive]);

    // 何も無いところ（背景）を左ボタンでドラッグしてもパン（Chronicle と同挙動）。
    // 中ボタンパンはそのまま。ドット/マーカー/ラベルの左ドラッグを壊さないため
    // bubble 段で購読する（マーカー/ラベルは stopPropagation 済みなのでここへ来ない）。
    // ドットは stopPropagation しないので arm はするが、最初の move で dragActiveRef
    // （ドラッグ状態）が立っていれば pan を中止し、子ドラッグに委ねる。閾値超え＆子
    // ドラッグ非発火のときだけ実際にパンを始めるので、素のクリック（選択）も壊さない。
    useEffect(() => {
      if (!containerEl || !isActive) return;
      let armed = false;
      let panning = false;
      let startX = 0;
      let startY = 0;
      let startScrollLeft = 0;
      let startScrollTop = 0;
      const THRESH = 4;

      const disarm = () => {
        if (!armed) return;
        armed = false;
        if (panning) {
          panning = false;
          setIsPanning(false);
        }
        document.removeEventListener("mousemove", onMove, true);
        document.removeEventListener("mouseup", onUp, true);
        window.removeEventListener("blur", disarm);
      };
      const onMove = (e: MouseEvent) => {
        if (!armed) return;
        if (!panning) {
          // 子（ドット等）のドラッグが始まっていたら委譲してパンしない。
          if (dragActiveRef.current) {
            disarm();
            return;
          }
          if (
            Math.abs(e.clientX - startX) < THRESH &&
            Math.abs(e.clientY - startY) < THRESH
          )
            return;
          panning = true;
          setIsPanning(true);
        }
        e.preventDefault();
        containerEl.scrollLeft = startScrollLeft - (e.clientX - startX);
        containerEl.scrollTop = startScrollTop - (e.clientY - startY);
      };
      const onUp = (e: MouseEvent) => {
        if (e.button !== 0) return;
        disarm();
      };
      const onDown = (e: MouseEvent) => {
        if (e.button !== 0) return; // 左ボタンのみ
        if (dragActiveRef.current) return; // 既に子ドラッグ中
        armed = true;
        panning = false;
        startX = e.clientX;
        startY = e.clientY;
        startScrollLeft = containerEl.scrollLeft;
        startScrollTop = containerEl.scrollTop;
        document.addEventListener("mousemove", onMove, true);
        document.addEventListener("mouseup", onUp, true);
        window.addEventListener("blur", disarm);
      };

      containerEl.addEventListener("mousedown", onDown);
      return () => {
        containerEl.removeEventListener("mousedown", onDown);
        disarm();
      };
    }, [containerEl, isActive]);

    // ズームで SVG 幅が更新された後に、退避した scrollLeft を適用してカーソル下の点を
    // 固定する。幅更新後なので scrollWidth は新しい値になっており、正しくクランプされる。
    useLayoutEffect(() => {
      const target = pendingZoomScrollRef.current;
      if (target === null) return;
      pendingZoomScrollRef.current = null;
      const el = containerRef.current;
      if (!el) return;
      const max = el.scrollWidth - el.clientWidth;
      const clamped = Math.max(0, Math.min(max, target));
      el.scrollLeft = clamped;
      // 固定ラベルの translate(scrollOffset) を同フレームで一致させ、ズーム中の
      // 一フレームのラベルずれを防ぐ（通常スクロールは scroll イベント経由で
      // 同期されるが、ズームは位置がジャンプするため即時に揃える）。
      setScrollOffset(clamped);
    }, [zoom, setScrollOffset]);

    const setContainerRef = useCallback(
      (el: HTMLDivElement | null) => {
        (
          containerRef as React.MutableRefObject<HTMLDivElement | null>
        ).current = el;
        setContainerEl(el);
        if (typeof forwardedRef === "function") forwardedRef(el);
        else if (forwardedRef)
          (
            forwardedRef as React.MutableRefObject<HTMLDivElement | null>
          ).current = el;
      },
      [forwardedRef],
    );

    if (
      scenes.length === 0 &&
      !(showThreads && plotHasLanes && shelves.byThread)
    ) {
      const __emptyResult = (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          {t("timeline.noScenes", "シーンがありません")}
        </div>
      );
      recordMark(
        "timelineViewport.render",
        performance.now() - __perfStart,
        __perfStart,
      );
      return __emptyResult;
    }

    const currentSceneDrag = dragRef.current;
    if (currentSceneDrag) {
      const currentSceneDragIndex =
        scenes[currentSceneDrag.originIndex]?.id === currentSceneDrag.nodeId
          ? currentSceneDrag.originIndex
          : scenes.findIndex((scene) => scene.id === currentSceneDrag.nodeId);
      if (currentSceneDragIndex >= 0) {
        // A zoom render changes the content-space anchor. The layout effect
        // above reapplies the latest pointer in viewport coordinates.
        sceneDragPresentationOriginRef.current = {
          x: xOf(currentSceneDragIndex),
          y: yOf(currentSceneDragIndex),
        };
      }
    }

    const __renderResult = (
      <>
        <div
          data-testid="timeline-viewport-frame"
          className="relative min-h-0 min-w-0 flex-1 overflow-hidden"
        >
          <div
            ref={setContainerRef}
            data-testid="timeline-scroll-container"
            className={`h-full w-full overflow-x-auto overflow-y-auto pb-2${
              isPanning ? " cursor-grabbing [&_*]:!cursor-grabbing" : ""
            }`}
            onScroll={handleScroll}
          >
            <svg
              ref={svgRef}
              data-testid="timeline-main-svg"
              width={totalWidth}
              height={svgHeight}
              className={`block select-none${canDrag ? " cursor-default" : ""}`}
              aria-label={t("timeline.viewport", "タイムライン ビューポート")}
            >
              {/* フォルダ構造のグルーピング帯（reading 順）。level0=部 を上段、
                level1=章 を下段に最大2段。チャプター数目盛り(LABEL_Y=16)の下・
                シーン軸(LANE_Y=60)の上の空き帯に描く。 */}
              {folderGroups.slice(0, 2).map((groups, level) => {
                const bandH = 13;
                const top = 20 + level * (bandH + 3); // 20–33 / 36–49
                return (
                  <g
                    key={`folder-level-${level}`}
                    data-testid={`folder-band-level-${level}`}
                    pointerEvents="none"
                  >
                    {groups.map((g) => {
                      const x1 = xOf(g.startIndex) - DOT_R;
                      const x2 = xOf(g.endIndex) + DOT_R;
                      const w = Math.max(0, x2 - x1);
                      const maxChars = Math.floor((w - 8) / 6);
                      const text =
                        g.label.length > maxChars
                          ? g.label.slice(0, Math.max(1, maxChars - 1)) + "…"
                          : g.label;
                      return (
                        <g key={`${level}-${g.id}-${g.startIndex}`}>
                          <rect
                            data-testid="folder-band"
                            x={x1}
                            y={top}
                            width={w}
                            height={bandH}
                            rx={3}
                            fill="currentColor"
                            fillOpacity={0.06}
                            stroke="currentColor"
                            strokeOpacity={0.12}
                            strokeWidth={1}
                          />
                          {maxChars >= 2 && (
                            <text
                              x={(x1 + x2) / 2}
                              y={top + bandH / 2}
                              textAnchor="middle"
                              dominantBaseline="central"
                              fontSize={9}
                              fill="currentColor"
                              fillOpacity={0.6}
                              className="select-none"
                            >
                              {text}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* Axis tick labels */}
              {computeAxisLabels(
                scenes.slice(0, scheduledCount),
                axisMode,
                zoom,
              ).map(({ index, label }) => (
                <text
                  key={index}
                  data-testid="axis-label"
                  x={xOf(index)}
                  y={LABEL_Y}
                  textAnchor="middle"
                  fontSize={9}
                  fill="currentColor"
                  fillOpacity={0.45}
                  className="pointer-events-none select-none"
                >
                  {label}
                </text>
              ))}

              {/* Main axis line */}
              <line
                x1={padLeft - DOT_R}
                y1={AXIS_Y}
                x2={
                  scheduledCount > 0
                    ? xOf(scheduledCount - 1) + DOT_R
                    : totalWidth - PAD_RIGHT
                }
                y2={AXIS_Y}
                stroke="currentColor"
                strokeOpacity={scheduledCount > 0 ? 0.2 : 0.1}
                strokeWidth={1}
                strokeDasharray={scheduledCount === 0 ? "4 4" : undefined}
              />

              {/* 軸が空のときのプレースホルダーヒント */}
              {showUnscheduledZone && scheduledCount === 0 && (
                <text
                  x={totalWidth / 2}
                  y={AXIS_Y - 12}
                  textAnchor="middle"
                  fontSize={10}
                  fill="currentColor"
                  fillOpacity={0.35}
                  className="pointer-events-none"
                >
                  {t(
                    "timeline.emptyAxisHint",
                    "↑ シーンをここにドラッグして story-time を設定",
                  )}
                </text>
              )}

              {/* Unscheduled separator + drop zone (story-time モード中は常に表示) */}
              {showUnscheduledZone && (
                <>
                  <line
                    x1={padLeft - DOT_R}
                    y1={UNSCHEDULED_Y - 16}
                    x2={totalWidth - PAD_RIGHT}
                    y2={UNSCHEDULED_Y - 16}
                    stroke="currentColor"
                    strokeOpacity={0.12}
                    strokeWidth={1}
                    strokeDasharray="4 4"
                  />
                  <text
                    x={padLeft - DOT_R}
                    y={UNSCHEDULED_Y - 4}
                    fontSize={9}
                    fill="currentColor"
                    fillOpacity={0.4}
                  >
                    {scheduledCount === 0
                      ? t(
                          "timeline.unscheduledAllHint",
                          "Unscheduled — 上にドラッグして軸に配置",
                        )
                      : t("timeline.unscheduled", "Unscheduled")}
                  </text>
                </>
              )}

              {/* シーン行（常に表示。スレッドはこの上にオーバーレイ） */}
              {scenes.map((scene, i) => {
                const cx = xOf(i);
                const cy = yOf(i);
                const fill =
                  STATUS_FILL[scene.status ?? "outline"] ?? STATUS_FILL.outline;
                const isSelected = selectedNodeIds.includes(scene.id);
                const isActive = scene.id === activeSceneId;
                const pins = pinsByNode.get(scene.id) ?? [];
                const isUnscheduled = i >= scheduledCount;

                return (
                  <g
                    key={scene.id}
                    data-node-id={scene.id}
                    opacity={isUnscheduled ? 0.55 : 1}
                  >
                    {/* Vertical stem */}
                    {(display.showTitles || display.showChapterNumbers) && (
                      <line
                        x1={cx}
                        y1={cy + DOT_R}
                        x2={cx}
                        y2={cy + 20}
                        stroke="currentColor"
                        strokeOpacity={0.15}
                        strokeWidth={1}
                      />
                    )}

                    {/* Active scene ring (現在地マーカー) */}
                    {isActive && (
                      <circle
                        cx={cx}
                        cy={cy}
                        r={DOT_R + 3}
                        fill="none"
                        stroke="var(--primary)"
                        strokeWidth={1.5}
                        pointerEvents="none"
                      />
                    )}

                    {/* Scene dot */}
                    <circle
                      data-testid={`timeline-scene-dot-${scene.id}`}
                      cx={cx}
                      cy={cy}
                      r={DOT_R}
                      fill={fill}
                      stroke={isSelected ? "white" : "transparent"}
                      strokeWidth={2}
                      className={canDrag ? "cursor-grab" : "cursor-pointer"}
                      onClick={(e) => {
                        if (e.shiftKey) {
                          rangeSelectTo(
                            scene.id,
                            scenes.map((sc) => sc.id),
                          );
                        } else if (e.ctrlKey || e.metaKey) {
                          toggleSelect(scene.id);
                        } else {
                          onSelectScene(scene.id);
                        }
                      }}
                      onMouseDown={(e) => handleDotMouseDown(e, scene.id, i)}
                      onContextMenu={(e) => handleDotContextMenu(e, scene)}
                    >
                      <title>{scene.title}</title>
                    </circle>

                    {/* Story-time label (scheduled scenes in story-time mode) */}
                    {display.showChapterNumbers &&
                      !isUnscheduled &&
                      scene.storyTimeLabel && (
                        <text
                          x={cx}
                          y={cy - DOT_R - 4}
                          textAnchor="middle"
                          fontSize={9}
                          fill="currentColor"
                          fillOpacity={0.5}
                          className="pointer-events-none"
                        >
                          {scene.storyTimeLabel}
                        </text>
                      )}

                    {/* Title label。 */}
                    {display.showTitles && (
                      <text
                        x={cx}
                        y={cy + 28}
                        textAnchor="middle"
                        fontSize={10}
                        fill="currentColor"
                        fillOpacity={0.7}
                        className="pointer-events-none"
                      >
                        {scene.title.length > 8
                          ? scene.title.slice(0, 7) + "…"
                          : scene.title}
                      </text>
                    )}

                    {/* Phase pins */}
                    {display.showPhasePins &&
                      pins.length > 0 &&
                      !isUnscheduled && (
                        <text
                          x={cx}
                          y={PHASE_PIN_Y}
                          textAnchor="middle"
                          fontSize={10}
                          fill="currentColor"
                          fillOpacity={0.55}
                        >
                          {pins.length === 1
                            ? `⏱ ${pins[0].entryName}`
                            : `⏱×${pins.length}`}
                          <title>
                            {pins
                              .map((p) => `${p.entryName}: ${p.label}`)
                              .join("\n")}
                          </title>
                        </text>
                      )}
                  </g>
                );
              })}

              {/* シーン列の縦グリッド（threads モード）。マーカーがどのシーンに
                紐づくかを目で追えるよう、各シーンの x に淡い縦線を引く。
                マーカー/レーンより先に描いて背面に置く。x は xOf を共有するので
                マーカー位置と必ず一致する。未配置(story-time)は scheduled 列へ
                折り重なるため scheduled 範囲のみ引く。 */}
              {showThreads &&
                scenes
                  .slice(0, scheduledCount)
                  .map((_, i) => (
                    <line
                      key={`scene-grid-${i}`}
                      data-testid="scene-gridline"
                      x1={xOf(i)}
                      x2={xOf(i)}
                      y1={LANE_Y - LANE_HEIGHT / 2}
                      y2={svgHeight}
                      stroke="currentColor"
                      strokeOpacity={0.07}
                      strokeWidth={1}
                      pointerEvents="none"
                    />
                  ))}

              {/* 収束ハイライト: 2 本以上のスレッドが通るシーン列を淡い縦バンドで強調
                （separated レイアウトのみ。subway は共有駅で表現するため不要） */}
              {showThreads &&
                laneModel.convergences.map((x) => (
                  <rect
                    key={`conv-${x}`}
                    data-testid="thread-convergence"
                    x={xOf(x) - 5}
                    y={threadsTop - LANE_HEIGHT / 2}
                    width={10}
                    height={Math.max(
                      0,
                      svgHeight - (threadsTop - LANE_HEIGHT / 2),
                    )}
                    fill="currentColor"
                    fillOpacity={0.06}
                    pointerEvents="none"
                  />
                ))}

              {/* プロットスレッドのレーン（separated レイアウト） */}
              {showThreads &&
                laneModel.lanes.map((lane) => (
                  <g
                    key={lane.thread.id}
                    data-plot-lane={lane.thread.id}
                    data-lane-transform-id={lane.thread.id}
                    style={threadDimStyle(lane.thread.id)}
                  >
                    {/* レーン行のヒット領域（ダブルクリックで最寄りシーンにマーカー追加） */}
                    <PlanLaneMenu
                      onAdd={
                        shelves.byThread
                          ? () => void shelves.add(lane.thread.id)
                          : undefined
                      }
                    >
                      <rect
                        data-testid={`plot-lane-hit-${lane.thread.id}`}
                        x={0}
                        y={lane.y - LANE_HEIGHT / 2}
                        width={totalWidth}
                        height={LANE_HEIGHT}
                        fill="transparent"
                        className="cursor-copy"
                        onDoubleClick={(e) =>
                          handleLaneDoubleClick(e, lane.thread.id)
                        }
                      >
                        <title>
                          {t(
                            "plotThread.laneHint",
                            "ダブルクリックでマーカーを追加",
                          )}
                        </title>
                      </rect>
                    </PlanLaneMenu>
                    {/* レーン背景線。選択中スレッドはスレッド色で濃く・太く強調する。 */}
                    <line
                      x1={xOf(0)}
                      y1={lane.y}
                      x2={
                        scheduledCount > 0
                          ? xOf(scheduledCount - 1)
                          : totalWidth - PAD_RIGHT
                      }
                      y2={lane.y}
                      stroke={
                        selectedPlotThreadId === lane.thread.id
                          ? (lane.thread.color ?? "var(--primary)")
                          : "currentColor"
                      }
                      strokeOpacity={
                        selectedPlotThreadId === lane.thread.id ? 0.5 : 0.15
                      }
                      strokeWidth={
                        selectedPlotThreadId === lane.thread.id ? 2 : 1
                      }
                      pointerEvents="none"
                      style={{
                        transition: reducedMotion
                          ? undefined
                          : `stroke-opacity ${CSS_DURATIONS.fast} ${CSS_EASINGS.easeOut}, stroke-width ${CSS_DURATIONS.fast} ${CSS_EASINGS.easeOut}`,
                      }}
                    />
                    {/* スレッドの太いバンド（reading-order のみ）。連続線セグメント単位で
                      描く。merge で終わり branch で始まるよう継ぎ目で切れる。
                      story-time/write では引かない（判断 e）。 */}
                    {axisMode === "reading" &&
                      lane.lineSegments.map((seg, i) => (
                        <line
                          key={`band-${i}`}
                          data-testid={`plot-thread-line-${lane.thread.id}-${i}`}
                          x1={xOf(seg.x1)}
                          // rampOutEnd の区間は右端を CONNECTOR_RAMP だけ手前で止め、
                          // ランプ（コネクタ）の始端へなめらかに渡す（帯がランプに重ならない）。
                          // 低ズームで列幅 < RAMP のとき逆向きに伸びないよう x1 で下限クランプ。
                          x2={
                            seg.rampOutEnd
                              ? Math.max(
                                  xOf(seg.x1),
                                  xOf(seg.x2) - CONNECTOR_RAMP,
                                )
                              : xOf(seg.x2)
                          }
                          y1={seg.y1}
                          y2={seg.y2}
                          stroke={lane.thread.color ?? "var(--primary)"}
                          // 線は subway の路線と同じ細さ（TRACK_WIDTH）。段階チップは別途
                          // BAND_HEIGHT のピルで線の上に載る。
                          strokeWidth={TRACK_WIDTH}
                          // 不透過（重なりによる濃淡差/混色を避ける）。butt 端で継ぎ目を揃える。
                          strokeLinecap="butt"
                          pointerEvents="none"
                        />
                      ))}
                    {/* 抜けシーン（マーカー無し列）の薄い目印。線は通っているがビートが
                      無い＝サブプロット休止列。帯と同じ reading-order ゲート。 */}
                    {display.showThreadGaps &&
                      axisMode === "reading" &&
                      lane.gapCols.map((c) => (
                        <line
                          key={`gap-${c}`}
                          data-testid={`plot-thread-gap-${lane.thread.id}-${c}`}
                          x1={xOf(c)}
                          x2={xOf(c)}
                          y1={lane.y - 4}
                          y2={lane.y + 4}
                          stroke={lane.thread.color ?? "var(--primary)"}
                          strokeWidth={2}
                          strokeOpacity={0.28}
                          strokeLinecap="round"
                          pointerEvents="none"
                        />
                      ))}
                    {/* 終端キャップ（完結）。自走で終わるスレッドの線端に小さな塗りノブ。
                      merge で畳まれた終端には付かない（コネクタで表現）。 */}
                    {axisMode === "reading" && lane.terminusX !== null && (
                      <circle
                        data-testid={`plot-thread-terminus-${lane.thread.id}`}
                        cx={xOf(lane.terminusX)}
                        cy={laneSlotY(lane, lane.terminusX)}
                        r={NODE_R_SINGLE}
                        fill={lane.thread.color ?? "var(--primary)"}
                        pointerEvents="none"
                      />
                    )}
                    {/* レーン見出しは下の固定ラベル列（subway と同じカプセル型）で描く。 */}
                  </g>
                ))}

              {/* 分岐 / 合流コネクタ（reading-order のみ）。統一モデル: branch も merge も
                「from レーンから to レーンへ線が移る」遷移点として同じ形で描く。ランプは
                常にマーカー（at 列 X）の手前 (X-RAMP→X) から流れ込む。from 帯はランプ始端
                (X-RAMP) で止まり、to 帯はマーカー (X) から始まるので、帯↔ランプ↔帯が
                butt 端どうしの縦シームでなめらかに繋がる。線は通常の帯と同じ太さ・色・不透過。 */}
              {showThreads &&
                axisMode === "reading" &&
                connectorGeometry.map((c) => (
                  <path
                    key={`conn-${c.id}`}
                    data-lane-animated-connector={c.id}
                    data-testid="plot-thread-connector"
                    data-kind={c.kind}
                    d={c.d}
                    fill="none"
                    stroke={c.color ?? "var(--primary)"}
                    // 線(帯)と同じ subway 路線幅（TRACK_WIDTH）。
                    strokeWidth={TRACK_WIDTH}
                    // 不透過・butt 端: 帯の butt 端と縦シームで揃え、重なり混色を避ける。
                    strokeLinecap="butt"
                    strokeLinejoin="round"
                    pointerEvents="none"
                    style={connectorDimStyle(c.id, c.color)}
                  />
                ))}

              {/* スレッドマーカー（separated）。帯・コネクタより後＝最前面に描く
                （線がマーカーへ被らないよう描画順序を最後にする）。ドラッグ / 右クリック /
                選択リングはここで処理する。axisMode に依らず常に描く。 */}
              {showThreads &&
                laneModel.lanes.map((lane) => (
                  <g
                    key={`markers-${lane.thread.id}`}
                    data-lane-transform-id={lane.thread.id}
                    style={threadDimStyle(lane.thread.id)}
                  >
                    {lane.markers.map((mk) => {
                      const chip = phaseChip.get(mk.phaseType);
                      const label = chip?.label ?? mk.phaseType;
                      const chipW = chip?.chipW ?? 28;
                      const cx = xOf(mk.x);
                      const fill = lane.thread.color ?? "var(--primary)";
                      const selected = selectedPlotLinkId === mk.linkId;
                      const markerButton = {
                        role: "button",
                        tabIndex: 0,
                        "aria-label": `${lane.thread.name || t("plotThread.unnamed")}: ${t("plotThread.marker")} · ${label} ${scenes[mk.x]?.title ?? ""}`,
                        "aria-pressed": selected,
                        onKeyDown: (event: React.KeyboardEvent<SVGElement>) => {
                          if (
                            !isActive ||
                            (event.key !== "Enter" && event.key !== " ")
                          )
                            return;
                          event.preventDefault();
                          event.stopPropagation();
                          onSelectMarker?.(mk.linkId);
                        },
                      };
                      const dragging =
                        markerDrag?.linkId === mk.linkId && markerDrag.moved;
                      // 選択中はスレッド色の発光で強調（filter で halo）。foreground(黒)は
                      // ライトテーマで重いため、各スレッド固有の色でやわらかく光らせる。
                      // 追加直後のマーカーは plot-marker-in でスケールイン。
                      const markerClass = newMarkerIds.has(mk.linkId)
                        ? "cursor-pointer plot-marker-in"
                        : "cursor-pointer";
                      // 選択中（高々 1 個）だけその場で生成し、残りは共有スタイル。
                      const markerStyle: React.CSSProperties = selected
                        ? {
                            filter: `drop-shadow(0 0 5px ${fill})`,
                            transition: markerBaseStyle.transition,
                          }
                        : markerBaseStyle;
                      const onDown = (e: React.MouseEvent<SVGElement>) =>
                        handleMarkerMouseDown(
                          e,
                          mk.linkId,
                          lane.thread.id,
                          mk.nodeId,
                          lane.thread.color,
                        );
                      const onCtx = (e: React.MouseEvent<SVGElement>) =>
                        handleMarkerContextMenu(
                          e,
                          mk.linkId,
                          mk.phaseType,
                          mk.nodeId,
                          lane.thread.id,
                        );
                      const isMergeTarget = mergeTargetKeys.has(
                        `${lane.thread.id}:${mk.nodeId}`,
                      );
                      // merge の流入先マーカーは縮小時のみ subway と同じ白丸ドーナツ
                      // （白塗り＋色リング）で描く。拡大時（STEP >= CHIP_MIN_STEP）は通常
                      // マーカー同様に段階テキストのチップを表示する（merge はコネクタが示す）。
                      if (isMergeTarget && STEP < CHIP_MIN_STEP) {
                        return (
                          <circle
                            key={mk.linkId}
                            data-testid={`plot-marker-${mk.linkId}`}
                            data-phase={mk.phaseType}
                            data-merge-target="true"
                            {...markerButton}
                            className={markerClass}
                            style={markerStyle}
                            opacity={dragging ? 0.3 : 1}
                            cx={cx}
                            cy={mk.y}
                            r={NODE_R_MULTI}
                            fill="var(--background, white)"
                            stroke={selected ? "var(--foreground)" : fill}
                            strokeWidth={selected ? 2.5 : NODE_RING}
                            onMouseDown={onDown}
                            onContextMenu={onCtx}
                          >
                            <title>{`${lane.thread.name}: ${label}`}</title>
                          </circle>
                        );
                      }
                      // 縮小時は円に縮退（段階テキストは title ツールチップで補う）。
                      if (STEP < CHIP_MIN_STEP) {
                        return (
                          <circle
                            key={mk.linkId}
                            data-testid={`plot-marker-${mk.linkId}`}
                            data-phase={mk.phaseType}
                            {...markerButton}
                            className={markerClass}
                            style={markerStyle}
                            opacity={dragging ? 0.3 : 1}
                            cx={cx}
                            cy={mk.y}
                            r={DOT_R}
                            fill={fill}
                            stroke={
                              selected
                                ? "var(--foreground)"
                                : "var(--background)"
                            }
                            strokeWidth={selected ? 2.5 : 1.5}
                            onMouseDown={onDown}
                            onContextMenu={onCtx}
                          >
                            <title>{`${lane.thread.name}: ${label}`}</title>
                          </circle>
                        );
                      }
                      // merge の流入先チップは「白抜き」（背景塗り＋スレッド色リング＋色文字）
                      // で描き、合流点であることを拡大時のチップ上でも示す。
                      return (
                        <g
                          key={mk.linkId}
                          data-testid={`plot-marker-${mk.linkId}`}
                          data-phase={mk.phaseType}
                          data-merge-target={isMergeTarget ? "true" : undefined}
                          {...markerButton}
                          className={markerClass}
                          style={markerStyle}
                          opacity={dragging ? 0.3 : 1}
                          onMouseDown={onDown}
                          onContextMenu={onCtx}
                        >
                          <rect
                            x={cx - chipW / 2}
                            y={mk.y - BAND_HEIGHT / 2}
                            width={chipW}
                            height={BAND_HEIGHT}
                            rx={BAND_HEIGHT / 2}
                            fill={
                              isMergeTarget ? "var(--background, white)" : fill
                            }
                            stroke={
                              selected
                                ? "var(--foreground)"
                                : isMergeTarget
                                  ? fill
                                  : "var(--background)"
                            }
                            strokeWidth={
                              selected ? 2.5 : isMergeTarget ? NODE_RING : 1
                            }
                          />
                          <text
                            x={cx}
                            y={mk.y}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fontSize={CHIP_FONT}
                            fill={
                              isMergeTarget ? fill : contrastTextColor(fill)
                            }
                            pointerEvents="none"
                            className="select-none"
                          >
                            {label}
                          </text>
                          <title>{`${lane.thread.name}: ${label}`}</title>
                        </g>
                      );
                    })}
                  </g>
                ))}

              {/* マーカードラッグ中のゴースト（カーソル追従・最前面） */}
              {markerDrag?.moved && (
                <circle
                  ref={markerGhostRef}
                  data-testid="plot-marker-ghost"
                  cx={markerDrag.currentX}
                  cy={markerDrag.currentY}
                  r={DOT_R}
                  fill={markerDrag.color ?? "var(--primary)"}
                  fillOpacity={0.7}
                  stroke="var(--background, white)"
                  strokeWidth={1.5}
                  pointerEvents="none"
                />
              )}

              {/* スレッドヘッダー（左固定のカプセル型ラベル列）。
                横スクロールしても残るよう scrollOffset ぶん平行移動。 */}
              {showThreads && (
                <g
                  transform={`translate(${scrollOffset},0)`}
                  data-testid="separated-labels"
                >
                  <rect
                    data-testid="timeline-thread-label-backdrop"
                    x={0}
                    y={threadsTop - LANE_HEIGHT / 2}
                    width={SUBWAY_LABEL_GUTTER - 12}
                    height={Math.max(
                      0,
                      svgHeight - (threadsTop - LANE_HEIGHT / 2),
                    )}
                    fill="var(--background)"
                    fillOpacity={0.7}
                    pointerEvents="none"
                  />
                  {(() => {
                    // lane.y は既にアニメーション後の displayY（override モデル）。
                    // ドラッグ中のスレッドだけ最後に描画＝最前面に重ねる。
                    const lanes = laneModel.lanes;
                    const draggedId = labelDragActive?.threadId ?? null;
                    const renderOrder = draggedId
                      ? [...lanes].sort(
                          (a, b) =>
                            Number(a.thread.id === draggedId) -
                            Number(b.thread.id === draggedId),
                        )
                      : lanes;
                    return renderOrder.map((lane) => {
                      const name =
                        lane.thread.name || t("plotThread.unnamed", "（無名）");
                      const color = lane.thread.color ?? "var(--primary)";
                      const isDragged = lane.thread.id === draggedId;
                      const cyL = lane.y;
                      // 全角/半角の実幅を見てカプセル内に収める（CJK 名で溢れる回避）。
                      const display = fitLabelToWidth(
                        name,
                        SUBWAY_LABEL_TEXT_WIDTH,
                        11,
                      );
                      const selected = selectedPlotThreadId === lane.thread.id;
                      return (
                        <g
                          key={`label-${lane.thread.id}`}
                          className="cursor-pointer"
                          data-testid={`plot-lane-label-${lane.thread.id}`}
                          data-lane-transform-id={lane.thread.id}
                          style={{
                            opacity: isDragged
                              ? 0.7
                              : hoveredThreadId &&
                                  hoveredThreadId !== lane.thread.id
                                ? DIM_OPACITY
                                : 1,
                            transition: reducedMotion
                              ? undefined
                              : dimTransition,
                          }}
                          onMouseDown={(e) =>
                            handleLabelMouseDown(e, lane.thread.id)
                          }
                          onMouseEnter={() =>
                            setHoveredThreadId(lane.thread.id)
                          }
                          onMouseLeave={() => setHoveredThreadId(null)}
                        >
                          <rect
                            x={6}
                            y={cyL - 13}
                            width={SUBWAY_LABEL_GUTTER - 24}
                            height={26}
                            rx={13}
                            fill="var(--card, var(--background))"
                            fillOpacity={0.84}
                            // 選択中はスレッド色の枠＋発光で強調（foreground 黒は重いため）。
                            stroke={selected ? color : "currentColor"}
                            strokeOpacity={selected ? 0.9 : 0.15}
                            strokeWidth={selected ? 2 : 1}
                            style={{
                              filter: selected
                                ? `drop-shadow(0 0 4px ${color})`
                                : "none",
                              transition: reducedMotion
                                ? undefined
                                : `filter ${CSS_DURATIONS.fast} ${CSS_EASINGS.easeOut}`,
                            }}
                          />
                          <circle cx={22} cy={cyL} r={7} fill={color} />
                          <text
                            x={36}
                            y={cyL}
                            dominantBaseline="central"
                            fontSize={11}
                            fill="currentColor"
                            fillOpacity={0.85}
                            className="select-none"
                          >
                            {display}
                          </text>
                        </g>
                      );
                    });
                  })()}
                </g>
              )}
              {showThreads &&
                shelves.byThread &&
                laneModel.lanes.map((lane) => (
                  <g
                    key={lane.thread.id}
                    data-lane-transform-id={lane.thread.id}
                    style={threadDimStyle(lane.thread.id)}
                  >
                    <TimelinePlanShelf
                      lane={lane}
                      end={totalWidth}
                      plans={shelves.byThread?.get(lane.thread.id) ?? []}
                      onAdd={() => void shelves.add(lane.thread.id)}
                      selection={planSelection}
                      reducedMotion={reducedMotion}
                      isActive={isActive}
                    />
                  </g>
                ))}
            </svg>
          </div>
          <div
            ref={sceneDragLayerRef}
            data-testid="timeline-scene-drag-layer"
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[1] overflow-hidden"
            style={{
              contain: "strict",
              isolation: "isolate",
              transform: "translate3d(0, 0, 0)",
              visibility: "hidden",
              willChange: "transform",
            }}
          >
            <div
              ref={sceneDragUnscheduledHighlightRef}
              data-testid="timeline-scene-drag-unscheduled-highlight"
              className="absolute top-0 left-0 h-10 w-full rounded"
              style={{
                backgroundColor: "currentColor",
                display: showUnscheduledZone ? undefined : "none",
                opacity: 0.05,
                transform: `translate3d(0, ${UNSCHEDULED_Y - 20}px, 0)`,
                willChange: "transform",
              }}
            />
            <div
              ref={sceneDragGhostRef}
              data-testid="timeline-scene-drag-ghost"
              className="absolute top-0 left-0 h-px w-px bg-current"
              style={{
                opacity: 0.35,
                transform: "translate3d(0, 0, 0) scaleX(0)",
                transformOrigin: "0 50%",
                willChange: "transform",
              }}
            />
            <div
              ref={sceneDragMarkerRef}
              data-testid="timeline-scene-drag-marker"
              className="absolute top-0 left-0"
              style={{
                width: DOT_R * 2,
                height: DOT_R * 2,
                transform: "translate3d(0, 0, 0)",
                transformOrigin: "0 0",
                willChange: "transform",
              }}
            >
              <div
                ref={sceneDragActiveRingRef}
                data-testid="timeline-scene-drag-active-ring"
                className="absolute rounded-full border-[1.5px] border-primary"
                style={{
                  display: "none",
                  inset: -3,
                }}
              />
              <div
                ref={sceneDragDotRef}
                data-testid="timeline-scene-drag-dot-preview"
                className="h-full w-full rounded-full border-2"
                style={{
                  backgroundColor: STATUS_FILL.outline,
                  borderColor: "transparent",
                }}
              />
            </div>
          </div>
        </div>

        {contextMenu && (
          <TimelineContextMenu
            node={contextMenu.node}
            x={contextMenu.x}
            y={contextMenu.y}
            onClose={() => setContextMenu(null)}
            axisMode={axisMode}
          />
        )}
        {markerMenu && (
          <PlotMarkerContextMenu
            linkId={markerMenu.linkId}
            phaseType={markerMenu.phaseType}
            nodeId={markerMenu.nodeId}
            threadId={markerMenu.threadId}
            x={markerMenu.x}
            y={markerMenu.y}
            onClose={() => setMarkerMenu(null)}
          />
        )}
      </>
    );
    recordMark(
      "timelineViewport.render",
      performance.now() - __perfStart,
      __perfStart,
    );
    return __renderResult;
  },
);
