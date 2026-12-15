import { create } from "zustand";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  getCurrentWorkspaceIdentity,
  subscribeCurrentWorkspaceIdentity,
  type WorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  CODEX_STATE_HISTORY_PAGE_SIZE,
  codexStateHistoryFailureReason,
  listCodexStateHistory,
  type CodexStateHistoryFailureReason,
  type CodexStateHistoryItem,
  type CodexStateHistoryPage,
} from "@/lib/codexStateHistory";

export type CodexStateHistoryStatus = "idle" | "loading" | "ready" | "failed";

interface CodexStateHistoryData {
  /** 開いている項目。作品の切替で null に戻る。 */
  readonly entryId: string | null;
  /** 既定は隠す（問404 案A）。true は「削除した変化を表示」。 */
  readonly includeDeleted: boolean;
  /**
   * 先頭の頁の結果。`ready` は成功（空の頁を含む）、`failed` は失敗（理由は `failure`）。
   * 空の頁と EntryNotFound は別の状態として扱う。
   */
  readonly status: CodexStateHistoryStatus;
  /** 読めた頁の項目を並びの順に連結したもの。 */
  readonly items: readonly CodexStateHistoryItem[];
  /** 続きの指定。null は「これ以上ない」か「続きが使えない」。 */
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  /**
   * 失敗の理由。先頭の頁は EntryNotFound か Unavailable。続きは InvalidCursor と
   * Unavailable も入りうる。成功では null。
   */
  readonly failure: CodexStateHistoryFailureReason | null;
}

export interface CodexStateHistoryState extends CodexStateHistoryData {
  /** 項目を開き、先頭の頁を読む（既定は削除の印を隠す）。 */
  open: (entryId: string) => Promise<void>;
  /** 削除の印を出すかを変え、先頭から読み直す。 */
  setIncludeDeleted: (includeDeleted: boolean) => Promise<void>;
  /** 続きを 1 頁読んで後ろへ足す。 */
  loadMore: () => Promise<void>;
  /** 捨てる（作品の切替でも呼ばれる）。進行中の応答は届いても捨てる。 */
  discard: () => void;
}

const INITIAL_DATA: CodexStateHistoryData = {
  entryId: null,
  includeDeleted: false,
  status: "idle",
  items: [],
  nextCursor: null,
  loadingMore: false,
  failure: null,
};

/** 作品を特定する印。投げた時の作品と、今の作品が同じかを見る。 */
interface Scope {
  readonly projectId: string;
  /** 束縛中の DB の印（`identityKey`）。作品を開いていない間は空。 */
  readonly workspace: string;
}

type Outcome =
  | { readonly ok: true; readonly page: CodexStateHistoryPage }
  | { readonly ok: false; readonly reason: CodexStateHistoryFailureReason };

/** 要求の番号。新しい要求や作品の切替で進み、古い応答はこの番号が合わないので捨てる。 */
let latestTicket = 0;

/** 束縛中の DB の印。path と開いた回数で決まるので、同じ path の開き直しでも変わる。 */
function identityKey(identity: WorkspaceIdentity | null): string {
  return identity ? JSON.stringify([identity.path, identity.openRevision]) : "";
}

function currentScope(): Scope {
  return {
    projectId: getCurrentProjectId(),
    workspace: identityKey(getCurrentWorkspaceIdentity()),
  };
}

function sameScope(a: Scope, b: Scope): boolean {
  return a.projectId === b.projectId && a.workspace === b.workspace;
}

/** 先頭の頁の失敗は EntryNotFound か Unavailable に限る（続きの指定が無いので、他の理由は起きないはず）。 */
function firstPageFailure(
  reason: CodexStateHistoryFailureReason,
): CodexStateHistoryFailureReason {
  return reason === "EntryNotFound" ? "EntryNotFound" : "Unavailable";
}

function firstPageData(outcome: Outcome): Partial<CodexStateHistoryData> {
  return outcome.ok
    ? {
        status: "ready",
        items: outcome.page.items,
        nextCursor: outcome.page.nextCursor,
        loadingMore: false,
        failure: null,
      }
    : {
        status: "failed",
        items: [],
        nextCursor: null,
        loadingMore: false,
        failure: firstPageFailure(outcome.reason),
      };
}

async function fetchPage(
  scope: Scope,
  entryId: string,
  includeDeleted: boolean,
  cursor: string | null,
): Promise<Outcome> {
  try {
    const page = await listCodexStateHistory({
      projectId: scope.projectId,
      entryId,
      includeDeleted,
      limit: CODEX_STATE_HISTORY_PAGE_SIZE,
      cursor,
    });
    return { ok: true, page };
  } catch (error) {
    return { ok: false, reason: codexStateHistoryFailureReason(error) };
  }
}

export const useCodexStateHistoryStore = create<CodexStateHistoryState>()((
  set,
  get,
) => {
  const accepts = (ticket: number, scope: Scope): boolean =>
    ticket === latestTicket && sameScope(scope, currentScope());

  // 先頭から読む（項目を開く・削除の印を変える）。
  const readFirstPage = async (
    entryId: string,
    includeDeleted: boolean,
  ): Promise<void> => {
    const ticket = ++latestTicket;
    const scope = currentScope();
    set({
      entryId,
      includeDeleted,
      status: "loading",
      items: [],
      nextCursor: null,
      loadingMore: false,
      failure: null,
    });
    const outcome = await fetchPage(scope, entryId, includeDeleted, null);
    if (!accepts(ticket, scope)) return;
    set(firstPageData(outcome));
  };

  // 続きの版が変わった（StaleCursor）：先頭から 1 回だけ読み直す（問403 (a)）。
  // 読み直しの応答が続けて失敗しても、もう読み直さない（止めて表示する）。
  const rereadFirstPageOnce = async (
    scope: Scope,
    entryId: string,
    includeDeleted: boolean,
  ): Promise<void> => {
    const ticket = ++latestTicket;
    const outcome = await fetchPage(scope, entryId, includeDeleted, null);
    if (!accepts(ticket, scope)) return;
    set(firstPageData(outcome));
  };

  return {
    ...INITIAL_DATA,

    open: (entryId) => readFirstPage(entryId, false),

    setIncludeDeleted: async (includeDeleted) => {
      const { entryId, includeDeleted: current } = get();
      if (entryId === null || current === includeDeleted) return;
      await readFirstPage(entryId, includeDeleted);
    },

    loadMore: async () => {
      const { entryId, includeDeleted, status, nextCursor, loadingMore } =
        get();
      if (
        entryId === null ||
        status !== "ready" ||
        nextCursor === null ||
        loadingMore
      ) {
        return;
      }
      const ticket = ++latestTicket;
      const scope = currentScope();
      set({ loadingMore: true, failure: null });
      const outcome = await fetchPage(
        scope,
        entryId,
        includeDeleted,
        nextCursor,
      );
      if (!accepts(ticket, scope)) return;

      if (outcome.ok) {
        set({
          items: [...get().items, ...outcome.page.items],
          nextCursor: outcome.page.nextCursor,
          loadingMore: false,
          failure: null,
        });
        return;
      }
      if (outcome.reason === "StaleCursor") {
        await rereadFirstPageOnce(scope, entryId, includeDeleted);
        return;
      }
      if (outcome.reason === "EntryNotFound") {
        set({
          status: "failed",
          items: [],
          nextCursor: null,
          loadingMore: false,
          failure: "EntryNotFound",
        });
        return;
      }
      // 読んだ頁は残す。InvalidCursor は続きが使えないので止め、
      // Unavailable は同じ続きをもう一度読める。
      set({
        loadingMore: false,
        failure: outcome.reason,
        nextCursor: outcome.reason === "InvalidCursor" ? null : nextCursor,
      });
    },

    discard: () => {
      latestTicket += 1;
      set({ ...INITIAL_DATA });
    },
  };
});

// 作品の切替（DB の開き直しを含む）で、前の作品の頁・カーソル・項目を捨てる。
// 束縛の印は作品を開く経路が書く（切替の途中は空になる）。同じ印の再通知では捨てない。
let observedWorkspace = identityKey(getCurrentWorkspaceIdentity());
subscribeCurrentWorkspaceIdentity((identity) => {
  const next = identityKey(identity);
  if (next === observedWorkspace) return;
  observedWorkspace = next;
  useCodexStateHistoryStore.getState().discard();
});
