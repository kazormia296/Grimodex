import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import { blockUnplacedBeatEditing } from "../inlineAi/inlineAiPeerGuard";
import type { BeatType } from "./beatTypes";
import { toInlineBeats } from "./inlineBeatContent";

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

// 編集（updateBeat）で書かれた内容の順番。読込みで入った内容には付かず、巻き戻しで戻った内容は
// 古い順番のまま。欄は、自分が見た後の編集にだけ追いつく。
const editRevisions = new WeakMap<UnplacedBeat["content"], number>();
let latestEditRevision = 0;

export function unplacedBeatEditRevision(
  content: UnplacedBeat["content"],
): number {
  return editRevisions.get(content) ?? 0;
}

const loading = new Map<string, { count: number; ids: Set<string> }>();

function addedBeats(sceneId: string, loaded: UnplacedBeat[]) {
  const ids = loading.get(sceneId)?.ids;
  if (!ids?.size) return [];
  const seen = new Set(loaded.map((beat) => beat.id));
  return useUnplacedBeatsStore
    .getState()
    .getBeats(sceneId)
    .filter((beat) => {
      if (!ids.has(beat.id) || seen.has(beat.id)) return false;
      seen.add(beat.id);
      return true;
    });
}

/** 同じ場面の再読込みでは次の試行に引き継ぎ、画面を離れたら応答を待たずに解く。 */
export function useHoldAddedBeats(sceneId: string | null, scopeKey: string) {
  const current = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => current.current?.(), [sceneId, scopeKey]);

  return useCallback(() => {
    if (!sceneId) return;
    const hold = loading.get(sceneId) ?? { count: 0, ids: new Set<string>() };
    loading.set(sceneId, hold);
    hold.count++;
    current.current?.();
    const release = () => {
      if (current.current !== release) return;
      current.current = undefined;
      if (--hold.count === 0 && loading.get(sceneId) === hold) {
        loading.delete(sceneId);
      }
    };
    current.current = release;
    return release;
  }, [sceneId]);
}

/** 列の反映後も帰属や下書きを待つので、追加が残ったかは読込み成功時に判定する。 */
export function loadUnplacedBeats(sceneId: string, raw: string | undefined) {
  const store = useUnplacedBeatsStore.getState();
  const hold = loading.get(sceneId);
  let loaded: UnplacedBeat[];
  try {
    loaded = JSON.parse(raw ?? "[]");
    store.setBeats(sceneId, loaded, "load");
  } catch {
    loaded = [];
    store.setBeats(sceneId, loaded, "load");
  }
  return () =>
    loading.get(sceneId) === hold && addedBeats(sceneId, loaded).length > 0;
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
      loading.clear();
      subscribers.clear();
      set({ sceneBeats: {} });
    },

    getBeats(sceneId) {
      return get().sceneBeats[sceneId] ?? [];
    },

    setBeats(sceneId, beats, source = "user") {
      // 保存済みの中身は、読み込む所で欄の形に直す。
      let next = source === "load" ? toInlineBeats(beats) : beats;
      if (source === "load") {
        const added = addedBeats(sceneId, next);
        if (added.length) next = [...next, ...added];
      }
      set((state) => ({
        sceneBeats: { ...state.sceneBeats, [sceneId]: next },
      }));
      if (source !== "load") {
        notify(sceneId);
      }
    },

    addBeat(sceneId, beat) {
      if (blockUnplacedBeatEditing(sceneId)) return;
      loading.get(sceneId)?.ids.add(beat.id);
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
