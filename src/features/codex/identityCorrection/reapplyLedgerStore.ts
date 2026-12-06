import { create } from "zustand";
import {
  addPendingReapply,
  listPendingReapply,
  removePendingReapply,
} from "./pendingReapply";

/** 当て直しが必要になった操作。失敗の知らせの文（撤回しました／覚えました）を分ける。 */
export type PendingReapplyKind = "retire" | "learn";

export interface PendingReapply {
  readonly id: string;
  readonly kind: PendingReapplyKind;
}

/**
 * 撤回のあとの当て直しの、画面をまたぐ状態。
 * - `busy`：当て直しの実行中（作品ごと）。項目の詳細のタブを離れて戻っても、実行中の表示と
 *   押せない状態が続くように、部品の外に置く。
 * - `pending`：当て直しが済んでいない規則の版の ID と種類（作品ごと）。撤回の分だけ作品設定にも
 *   書き、アプリを閉じても残す（書けなくても、このアプリの間は覚えておく）。覚えるの分は、
 *   このアプリの間だけ覚える（アプリを閉じても残すかは、まだ伺っていない）。
 */
interface ReapplyLedgerState {
  readonly busy: Readonly<Record<string, boolean>>;
  /** 読み込み前の作品は載っていない。 */
  readonly pending: Readonly<Record<string, readonly PendingReapply[]>>;
  readonly setBusy: (projectId: string, busy: boolean) => void;
  /** 作品設定から 1 回だけ読む（読み込み済みなら何もしない）。 */
  readonly hydrate: (projectId: string) => Promise<void>;
  readonly add: (
    projectId: string,
    revisionId: string,
    kind: PendingReapplyKind,
  ) => Promise<void>;
  readonly remove: (projectId: string, revisionId: string) => Promise<void>;
}

const hydrating = new Map<string, Promise<void>>();

/** ID が同じものは先に出た方を残し、順序は前、後ろの順にする。 */
function mergeById(
  first: readonly PendingReapply[],
  second: readonly PendingReapply[],
): PendingReapply[] {
  const byId = new Map<string, PendingReapply>();
  for (const entry of [...first, ...second]) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return [...byId.values()];
}

export const useReapplyLedgerStore = create<ReapplyLedgerState>()(
  (set, get) => ({
    busy: {},
    pending: {},
    setBusy: (projectId, busy) =>
      set((state) => ({ busy: { ...state.busy, [projectId]: busy } })),
    hydrate: (projectId) => {
      if (get().pending[projectId]) return Promise.resolve();
      const running = hydrating.get(projectId);
      if (running) return running;
      const task = (async () => {
        let stored: PendingReapply[] = [];
        try {
          stored = (await listPendingReapply(projectId)).map((id) => ({
            id,
            kind: "retire" as const,
          }));
        } catch {
          // 読めない時は空として扱う（撤回や当て直しは止めない）。
        }
        // 読む間に足された分を消さない。
        set((state) => ({
          pending: {
            ...state.pending,
            [projectId]: mergeById(stored, state.pending[projectId] ?? []),
          },
        }));
      })().finally(() => hydrating.delete(projectId));
      hydrating.set(projectId, task);
      return task;
    },
    add: async (projectId, revisionId, kind) => {
      set((state) => ({
        pending: {
          ...state.pending,
          [projectId]: mergeById(state.pending[projectId] ?? [], [
            { id: revisionId, kind },
          ]),
        },
      }));
      if (kind !== "retire") return;
      try {
        await addPendingReapply(projectId, revisionId);
      } catch {
        // 控えを書けなくても当て直しは続ける（このアプリの間は覚えている）。
      }
    },
    remove: async (projectId, revisionId) => {
      const kind = get().pending[projectId]?.find(
        (entry) => entry.id === revisionId,
      )?.kind;
      set((state) => ({
        pending: {
          ...state.pending,
          [projectId]: (state.pending[projectId] ?? []).filter(
            (entry) => entry.id !== revisionId,
          ),
        },
      }));
      if (kind === "learn") return;
      try {
        await removePendingReapply(projectId, revisionId);
      } catch {
        // 消せなくても害は無い（次に呼ぶと、当て直し済みとして 0 件で終わり、そこで消える）。
      }
    },
  }),
);
