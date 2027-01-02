import { create } from "zustand";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import type { BeatType } from "./beatTypes";
import { toInlineBeats } from "./inlineBeatContent";
import {
  beatDocOfList,
  clearAllUnplacedBeatBases,
  clearUnplacedBeatBasis,
  getUnplacedBeatBasis,
  runningBodySave,
} from "./unplacedBeatBasis";

export interface UnplacedBeat {
  id: string;
  beatType: BeatType;
  pov: string | null;
  collapsed: boolean;
  /** ProseMirror inline content nodes (plain JSON, not PMNode instances). */
  content: { type?: string; text?: string; [key: string]: unknown }[];
}

export type UnplacedBeatSource = "load" | "user" | "sync";

interface UnplacedBeatsState {
  /** Per-scene unplaced beats, keyed by sceneId. */
  sceneBeats: Record<string, UnplacedBeat[]>;

  /**
   * Drop every Project/Workspace-scoped cache and listener without notifying
   * subscribers from the retired scope.
   */
  resetForProject(): void;

  getBeats(sceneId: string): UnplacedBeat[];

  /**
   * Replace the beats array for a scene.
   * source='load' skips subscriber notification (initial hydration).
   */
  setBeats(
    sceneId: string,
    beats: UnplacedBeat[],
    source?: UnplacedBeatSource,
  ): void;

  /** Append a new beat to the end of the list. Notifies subscribers. */
  addBeat(sceneId: string, beat: UnplacedBeat): void;

  /** Remove a beat by ID. Notifies subscribers. */
  removeBeat(sceneId: string, beatId: string): void;

  /** Partially update a beat by ID. Notifies subscribers. */
  updateBeat(
    sceneId: string,
    beatId: string,
    patch: Partial<UnplacedBeat>,
  ): void;

  /** Move beat from fromIdx to toIdx (array-move semantics). Notifies subscribers. */
  reorder(sceneId: string, fromIdx: number, toIdx: number): void;

  /** Remove all beats for a scene (used on scene unload). */
  clearScene(sceneId: string): void;

  /**
   * Subscribe to user-driven changes for a scene.
   * Returns an unsubscribe function.
   */
  subscribe(sceneId: string, cb: () => void): () => void;
}

// 編集（updateBeat）で書かれた内容の順番。DB から読んだ内容には、置き換える前の列に未保存の編集が
// 無い時だけ付く（followLoadedBeats）。巻き戻しで戻った内容は古い順番のまま。欄は、自分が見た後の順番にだけ追いつく。
const editRevisions = new WeakMap<UnplacedBeat["content"], number>();
let latestEditRevision = 0;

// 置き場を丸ごと入れ替えた回数を、場面ごとに数える（読込み・戻し・AI の適用・全消去を含む）。
// 行単位の編集（追加・編集・削除・並べ替え）では増えない。書込みの途中で増えたら、その場面の置き場の中身は
// 書いた内容に行単位の編集を重ねたものとは限らない。作品の切替（resetForProject）は全体の世代を進める。
const wholeListReplacementsByScene = new Map<string, number>();
let projectGeneration = 0;

/** 置き場の入れ替えの印。場面の回数と、作品の世代。 */
export interface UnplacedBeatListMark {
  project: number;
  scene: number;
}

export function unplacedBeatListMark(sceneId: string): UnplacedBeatListMark {
  return {
    project: projectGeneration,
    scene: wholeListReplacementsByScene.get(sceneId) ?? 0,
  };
}

/** 印を取った後に、この場面の置き場が丸ごと入れ替わったか（作品の切替を含む）。 */
export function isUnplacedBeatListReplacedSince(
  sceneId: string,
  mark: UnplacedBeatListMark,
): boolean {
  return (
    mark.project !== projectGeneration ||
    mark.scene !== (wholeListReplacementsByScene.get(sceneId) ?? 0)
  );
}

// 作者が捨てると選んだ時（帯の「再読み込み」、保存せずに閉じる）の、基点と列。次の読込みが、どちらも
// このままの時だけ未保存の編集を置き換えてよい。
const discards = new Map<string, string>();

function beatDiscardMark(sceneId: string): string {
  return JSON.stringify([
    getUnplacedBeatBasis(sceneId)?.doc,
    beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId)),
  ]);
}

export function allowBeatDiscard(sceneId: string): void {
  const rows = () => useUnplacedBeatsStore.getState().sceneBeats[sceneId];
  const allowed = { rows: rows(), mark: beatDiscardMark(sceneId) };
  discards.set(sceneId, allowed.mark);
  // 走っている保存が書けると基点が進む。許しを取り消さず、列も変わっていなければ、進んだ基点で付け直す。
  void runningBodySave(sceneId)?.then(() => {
    if (discards.get(sceneId) === allowed.mark && rows() === allowed.rows) {
      discards.set(sceneId, beatDiscardMark(sceneId));
    }
  });
}

/** すべての画面を保存せずに閉じる時の扱い。開いたままの画面があり得るため、列は次の読込みで差し替える。 */
export function allowAllBeatDiscards(): void {
  const { sceneBeats } = useUnplacedBeatsStore.getState();
  for (const sceneId of Object.keys(sceneBeats)) allowBeatDiscard(sceneId);
}

/** 「編集中の内容を保持」を選んだ時と、読込みが終わった時（失敗を含む）に取り消す。 */
export function revokeBeatDiscard(sceneId: string): void {
  discards.delete(sceneId);
}

/** 押した後に打っていれば、列が変わっているので false。 */
export function isBeatDiscardAllowed(sceneId: string): boolean {
  return discards.get(sceneId) === beatDiscardMark(sceneId);
}

/**
 * DB から読んだ行（か、作者が戻すと選んだ下書きの行）に順番を付けて、欄を追いつかせる。置き場へ
 * 入れる直前に呼ぶ。
 * 未保存の編集がある列（unsaved）では、作者が「再読み込み」を選んだ時だけ付ける。
 */
export function followLoadedBeats(
  sceneId: string,
  rows: UnplacedBeat[],
  unsaved: boolean,
): void {
  const replaceable = !unsaved || isBeatDiscardAllowed(sceneId);
  discards.delete(sceneId);
  if (!replaceable) return;
  for (const { content } of rows)
    if (Array.isArray(content))
      editRevisions.set(content, ++latestEditRevision);
}

function countWholeListReplacement(sceneId: string): void {
  wholeListReplacementsByScene.set(
    sceneId,
    (wholeListReplacementsByScene.get(sceneId) ?? 0) + 1,
  );
}

export function unplacedBeatEditRevision(
  content: UnplacedBeat["content"],
): number {
  return editRevisions.get(content) ?? 0;
}

// Subscribers stored outside Zustand state to avoid serialisation issues.
const subscribers = new Map<string, Set<() => void>>();

function notify(sceneId: string) {
  const cbs = subscribers.get(sceneId);
  if (cbs) {
    for (const cb of cbs) cb();
  }
}

function arrayMove<T>(arr: T[], fromIdx: number, toIdx: number): T[] {
  const result = [...arr];
  const clamped = Math.max(0, Math.min(toIdx, result.length - 1));
  const [item] = result.splice(fromIdx, 1);
  result.splice(clamped, 0, item);
  return result;
}

export const useUnplacedBeatsStore = create<UnplacedBeatsState>()(
  (set, get) => ({
    sceneBeats: {},

    resetForProject() {
      projectGeneration += 1;
      subscribers.clear();
      discards.clear();
      clearAllUnplacedBeatBases();
      set({ sceneBeats: {} });
    },

    getBeats(sceneId) {
      return get().sceneBeats[sceneId] ?? [];
    },

    setBeats(sceneId, beats, source = "user") {
      countWholeListReplacement(sceneId);
      // 保存済みの中身は、読み込む所で欄の形に直す。
      const next = source === "load" ? toInlineBeats(beats) : beats;
      set((state) => ({
        sceneBeats: { ...state.sceneBeats, [sceneId]: next },
      }));
      if (source !== "load") {
        notify(sceneId);
      }
    },

    addBeat(sceneId, beat) {
      if (blockUnplacedBeatEditing(sceneId)) return;
      set((state) => ({
        sceneBeats: {
          ...state.sceneBeats,
          [sceneId]: [...(state.sceneBeats[sceneId] ?? []), beat],
        },
      }));
      notify(sceneId);
    },

    removeBeat(sceneId, beatId) {
      if (blockUnplacedBeatEditing(sceneId)) return;
      set((state) => ({
        sceneBeats: {
          ...state.sceneBeats,
          [sceneId]: (state.sceneBeats[sceneId] ?? []).filter(
            (b) => b.id !== beatId,
          ),
        },
      }));
      notify(sceneId);
    },

    updateBeat(sceneId, beatId, patch) {
      if (blockUnplacedBeatEditing(sceneId)) return;
      if (patch.content) editRevisions.set(patch.content, ++latestEditRevision);
      set((state) => ({
        sceneBeats: {
          ...state.sceneBeats,
          [sceneId]: (state.sceneBeats[sceneId] ?? []).map((b) =>
            b.id === beatId ? { ...b, ...patch } : b,
          ),
        },
      }));
      notify(sceneId);
    },

    reorder(sceneId, fromIdx, toIdx) {
      if (blockUnplacedBeatEditing(sceneId)) return;
      const current = get().sceneBeats[sceneId] ?? [];
      if (fromIdx < 0 || fromIdx >= current.length) return;
      set((state) => ({
        sceneBeats: {
          ...state.sceneBeats,
          [sceneId]: arrayMove(state.sceneBeats[sceneId] ?? [], fromIdx, toIdx),
        },
      }));
      notify(sceneId);
    },

    clearScene(sceneId) {
      countWholeListReplacement(sceneId);
      clearUnplacedBeatBasis(sceneId);
      set((state) => {
        const next = { ...state.sceneBeats };
        delete next[sceneId];
        return { sceneBeats: next };
      });
    },

    subscribe(sceneId, cb) {
      if (!subscribers.has(sceneId)) {
        subscribers.set(sceneId, new Set());
      }
      subscribers.get(sceneId)!.add(cb);
      return () => {
        subscribers.get(sceneId)?.delete(cb);
      };
    },
  }),
);
