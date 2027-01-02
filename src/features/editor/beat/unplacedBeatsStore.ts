import { create } from "zustand";
import type { RetainedBeats } from "../editorSaveRegistry";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import type { BeatType } from "./beatTypes";
import { toInlineBeats } from "./inlineBeatContent";
import {
  beatDocOfList,
  clearAllUnplacedBeatBases,
  clearUnplacedBeatBasis,
  getUnplacedBeatBasis,
  retainedBeatsOf,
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

/** ここまでの編集は、下書きが持つか、作者が捨てると選んだ。その時の列・基点・置き場の印。 */
interface HeldBeatEdits {
  doc: string;
  readDoc: string | undefined;
  mark: UnplacedBeatListMark | undefined;
}

// 作者が捨てると選んだ時の列。次の読込みが、この列のままの時だけ未保存の編集を置き換えてよい。
// 帯の「再読み込み」は、その読込みの間だけ。「保存せずに閉じる」など（kept）は、列を入れ替えるまで持つ。
const discards = new Map<string, HeldBeatEdits & { kept: boolean }>();

export function allowBeatDiscard(sceneId: string, kept = false): void {
  discards.set(sceneId, {
    doc: beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId)),
    readDoc: getUnplacedBeatBasis(sceneId)?.doc,
    mark: unplacedBeatListMark(sceneId),
    kept,
  });
}

/** 「編集中の内容を保持」を選んだ時と、捨てた編集を手元の列から分けた時に取り消す。 */
export function revokeBeatDiscard(sceneId: string): void {
  discards.delete(sceneId);
}

/** 読込みが終わった時（失敗を含む）に、「再読み込み」の許しを取り消す。 */
export function endBeatDiscard(sceneId: string): void {
  if (!discards.get(sceneId)?.kept) discards.delete(sceneId);
}

/** 押した後に打っていれば、列が変わっているので false。 */
export function isBeatDiscardAllowed(sceneId: string): boolean {
  const held = discards.get(sceneId);
  return (
    held !== undefined &&
    held.readDoc === getUnplacedBeatBasis(sceneId)?.doc &&
    held.doc ===
      beatDocOfList(useUnplacedBeatsStore.getState().getBeats(sceneId))
  );
}

/**
 * 画面が外れる時に、下書きの本文と組にする列を取る。その前に付いた捨てる印は、この下書きが引き継ぐ。
 */
export function takeRetainedBeats(sceneId: string): RetainedBeats | null {
  discards.delete(sceneId);
  return retainedBeatsOf(
    sceneId,
    useUnplacedBeatsStore.getState().getBeats(sceneId),
    unplacedBeatListMark(sceneId),
  );
}

/**
 * 手元の列のうち、作者が捨てると選んだか下書きが持つ編集だけを終えた時の列。その後に置き場が丸ごと
 * 入れ替わったか、基点が進んだなら、手元の列はもうその続きではないので undefined。
 */
export function heldBeatDoc(
  sceneId: string,
  draft: RetainedBeats | null | undefined,
): string | undefined {
  const held: (HeldBeatEdits | undefined)[] = [
    discards.get(sceneId),
    draft
      ? {
          doc: beatDocOfList(draft.list),
          readDoc: draft.readDoc,
          mark: draft.mark,
        }
      : undefined,
  ];
  return held.find(
    (edits) =>
      edits?.mark &&
      edits.readDoc === getUnplacedBeatBasis(sceneId)?.doc &&
      !isUnplacedBeatListReplacedSince(sceneId, edits.mark),
  )?.doc;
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
