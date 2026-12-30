import { useEffect, useMemo, useSyncExternalStore } from "react";
import { create } from "zustand";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import {
  getCurrentWorkspaceIdentity,
  getWorkspaceBindingRevision,
  subscribeCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  addPendingReapply,
  listPendingReapply,
  removePendingReapply,
  type PendingReapply,
  type PendingReapplyKind,
} from "./pendingReapply";

export type { PendingReapply, PendingReapplyKind };

/** 開き直しても同じ控えを使う。開き直しの番号は古い応答の判定だけに使う。 */
export function workspaceKey(projectId: string, path: string): string {
  return JSON.stringify([path, projectId]);
}

function currentKey(projectId: string) {
  const workspace = getCurrentWorkspaceIdentity();
  return workspace ? workspaceKey(projectId, workspace.path) : null;
}

export function captureReapplyScope(projectId: string) {
  const key = currentKey(projectId);
  return key ? { key, ...captureWorkspaceWriteScope(projectId) } : null;
}

type ReapplyScope = NonNullable<ReturnType<typeof captureReapplyScope>>;

/** タブを離れても実行中の印と再試行の控えを作業場・作品ごとに保つ。 */
interface ReapplyLedgerState {
  readonly busy: Readonly<Record<string, boolean>>;
  /** 読み終わる前にも撤回の応答が届くので、控えの有無と読み込み済みの印は分ける。 */
  readonly hydrated: Readonly<Record<string, boolean>>;
  readonly pending: Readonly<Record<string, readonly PendingReapply[]>>;
  /** 見送った控えは再試行できるが、失敗とは知らせない（画面用。作品設定には書かない）。 */
  readonly deferred: Readonly<Record<string, ReadonlySet<string>>>;
  readonly setBusy: (key: string, busy: boolean) => void;
  readonly markFailed: (key: string, revisionId: string) => void;
  readonly hydrate: (projectId: string) => Promise<void>;
  readonly add: (
    scope: ReapplyScope,
    revisionId: string,
    kind: PendingReapplyKind,
  ) => Promise<void>;
  readonly remove: (scope: ReapplyScope, revisionId: string) => Promise<void>;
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

function withoutDeferred(
  { deferred }: ReapplyLedgerState,
  key: string,
  revisionId: string,
) {
  if (!deferred[key]?.has(revisionId)) return deferred;
  const ids = new Set(deferred[key]);
  ids.delete(revisionId);
  return { ...deferred, [key]: ids };
}

export const useReapplyLedgerStore = create<ReapplyLedgerState>()(
  (set, get) => ({
    busy: {},
    hydrated: {},
    pending: {},
    deferred: {},
    setBusy: (key, busy) =>
      set((state) => ({ busy: { ...state.busy, [key]: busy } })),
    markFailed: (key, revisionId) =>
      set((state) => ({ deferred: withoutDeferred(state, key, revisionId) })),
    hydrate: (projectId) => {
      const scope = captureReapplyScope(projectId);
      if (!scope || get().hydrated[scope.key]) return Promise.resolve();
      const { key, isCurrent } = scope;
      const running = hydrating.get(key);
      if (running) {
        // 読み終わる前に開き直した場合は、古い読みを捨てた後で読み直す。
        return running.then(() => {
          if (isCurrent() && !get().hydrated[key])
            return get().hydrate(projectId);
        });
      }
      const task = (async () => {
        let stored: PendingReapply[] = [];
        try {
          stored = await listPendingReapply(projectId);
        } catch {
          // 読めない時は空として扱う（撤回や当て直しは止めない）。
        }
        if (!isCurrent()) return;
        // 読む間に足された分を消さない。
        set((state) => ({
          hydrated: { ...state.hydrated, [key]: true },
          pending: {
            ...state.pending,
            [key]: mergeById(stored, state.pending[key] ?? []),
          },
        }));
      })().finally(() => hydrating.delete(key));
      hydrating.set(key, task);
      return task;
    },
    add: async ({ key, projectId, isCurrent }, revisionId, kind) => {
      set((state) => ({
        // 新しい版は、当て直しの失敗が確定するまで再試行だけを案内する。
        deferred: {
          ...state.deferred,
          [key]: new Set(state.deferred[key]).add(revisionId),
        },
        pending: {
          ...state.pending,
          [key]: mergeById(state.pending[key] ?? [], [
            { id: revisionId, kind },
          ]),
        },
      }));
      // 作業場が替わっていたら、元の作品のメモリ上だけに控える。
      if (!isCurrent()) return;
      try {
        await addPendingReapply(projectId, revisionId, kind);
      } catch {
        // 控えを書けなくても当て直しは続ける（このアプリの間は覚えている）。
      }
    },
    remove: async ({ key, projectId, isCurrent }, revisionId) => {
      set((state) => ({
        deferred: withoutDeferred(state, key, revisionId),
        pending: {
          ...state.pending,
          [key]: (state.pending[key] ?? []).filter(
            (entry) => entry.id !== revisionId,
          ),
        },
      }));
      if (!isCurrent()) return;
      try {
        await removePendingReapply(projectId, revisionId);
      } catch {
        // 消せなくても害は無い（次に呼ぶと、当て直し済みとして 0 件で終わり、そこで消える）。
      }
    },
  }),
);

export function useReapplyBusy(projectId: string) {
  const binding = useSyncExternalStore(
    subscribeCurrentWorkspaceIdentity,
    getWorkspaceBindingRevision,
  );
  const key = currentKey(projectId);
  const busy = useReapplyLedgerStore(
    (state) => key !== null && state.busy[key] === true,
  );
  return { key, busy, binding };
}

export function usePendingReapply(projectId: string, kind: PendingReapplyKind) {
  const { key, busy, binding } = useReapplyBusy(projectId);
  const entries = useReapplyLedgerStore((state) =>
    key ? state.pending[key] : undefined,
  );
  const deferred = useReapplyLedgerStore((state) =>
    key ? state.deferred[key] : undefined,
  );
  const pending = useMemo(
    () => entries?.filter((entry) => entry.kind === kind) ?? [],
    [entries, kind],
  );
  useEffect(() => {
    void useReapplyLedgerStore.getState().hydrate(projectId);
  }, [projectId, binding]);
  return { key, busy, pending, deferred };
}
