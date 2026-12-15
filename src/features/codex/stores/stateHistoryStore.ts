import { create } from "zustand";
import {
  getCurrentProjectId,
  subscribeCurrentProjectChange,
} from "@/application/project/currentProjectAuthority";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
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

/**
 * 項目の状態の履歴の読み取り store（I3-1。画面はまだ無い）。
 *
 * 契約（I3-2 の呼び手が守る前提）:
 * - 作品の切替と作業場の切替では、頁・カーソル・項目を捨てる（購読で自動に行う）。
 *   同じ作品・同じ作業場の再読込みでは通知されない。項目を変えた時と画面を外す時は、
 *   呼び手が `discard` か `open` を呼ぶ。
 * - 進行中の応答は、投げた時の作品・作業場と要求の番号が今と一致する時だけ反映する。
 * - 静止による取り消し（IPC_READ_CANCELLED）は失敗として確定しない。
 * - 空の頁（ready）と EntryNotFound（failed）は別の状態として扱う。
 */
export type CodexStateHistoryStatus = "idle" | "loading" | "ready" | "failed";

interface CodexStateHistoryData {
  /**
   * 開いている項目。作品・作業場が変わると null に戻る。
   * 読みが取り消されたときは残すので、`reload` で同じ項目を読み直せる。
   */
  readonly entryId: string | null;
  /** 既定は隠す（問404 案A）。true は「削除した変化を表示」。 */
  readonly includeDeleted: boolean;
  /**
   * 先頭の頁の結果。`idle` は未読、または静止で読めなかった（項目は空）。
   * `ready` は成功（空の頁を含む）、`failed` は失敗（理由は `failure`）。
   */
  readonly status: CodexStateHistoryStatus;
  /** 読めた頁の項目を並びの順に連結したもの。 */
  readonly items: readonly CodexStateHistoryItem[];
  /** 続きの指定。null は「これ以上ない」か「続きが使えない」。 */
  readonly nextCursor: string | null;
  readonly loadingMore: boolean;
  /**
   * 失敗の理由。先頭の頁は EntryNotFound か Unavailable。続きは InvalidCursor と
   * Unavailable も入りうる。成功と取り消しでは null。
   */
  readonly failure: CodexStateHistoryFailureReason | null;
}

export interface CodexStateHistoryState extends CodexStateHistoryData {
  /** 項目を開き、先頭の頁を読む（既定は削除の印を隠す）。 */
  open: (entryId: string) => Promise<void>;
  /** 削除の印を出すかを変え、先頭から読み直す。 */
  setIncludeDeleted: (includeDeleted: boolean) => Promise<void>;
  /** 削除の印の設定を保ったまま、先頭から読み直す（再試行・再読込み）。項目を開いていなければ何もしない。 */
  reload: () => Promise<void>;
  /** 続きを 1 頁読んで後ろへ足す。読み込み中か続きが無い時は何もしない。 */
  loadMore: () => Promise<void>;
  /** 捨てる。進行中の応答は届いても反映しない。 */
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

/** 1 回の読みの結果。取り消しは失敗ではないので、失敗とは別の形にする。 */
type Outcome =
  | { readonly kind: "page"; readonly page: CodexStateHistoryPage }
  | { readonly kind: "failed"; readonly reason: CodexStateHistoryFailureReason }
  | { readonly kind: "cancelled" };

/** 要求の番号。新しい要求・作品の切替・捨てる で進み、古い応答はこの番号が合わないので捨てる。 */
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
  if (outcome.kind === "page") {
    return {
      status: "ready",
      items: outcome.page.items,
      nextCursor: outcome.page.nextCursor,
      loadingMore: false,
      failure: null,
    };
  }
  if (outcome.kind === "cancelled") {
    return {
      status: "idle",
      items: [],
      nextCursor: null,
      loadingMore: false,
      failure: null,
    };
  }
  return {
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
    return { kind: "page", page };
  } catch (error) {
    // 静止（作品・作業場の切替、終了）で読みが取り消されたのは失敗ではない。
    if (isIpcLifecycleCancellation(error)) return { kind: "cancelled" };
    return { kind: "failed", reason: codexStateHistoryFailureReason(error) };
  }
}

export const useCodexStateHistoryStore = create<CodexStateHistoryState>()((
  set,
  get,
) => {
  const accepts = (ticket: number, scope: Scope): boolean =>
    ticket === latestTicket && sameScope(scope, currentScope());

  // 先頭から読む（項目を開く・削除の印を変える・再読込みする）。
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

    reload: async () => {
      const { entryId, includeDeleted } = get();
      if (entryId === null) return;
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

      if (outcome.kind === "page") {
        set({
          items: [...get().items, ...outcome.page.items],
          nextCursor: outcome.page.nextCursor,
          loadingMore: false,
          failure: null,
        });
        return;
      }
      if (outcome.kind === "cancelled") {
        // 続きは読めなかっただけ。読んだ頁と続きの指定は残し、読み込み中の印だけ戻す。
        set({ loadingMore: false });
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

// 作品の切替で、前の作品の頁・カーソル・項目を捨てる。通知は作品が変わった時だけ来る
// （同じ作品の再読込みでは来ない。I3-2 は項目の変更と画面を外す時に discard か open を呼ぶ）。
subscribeCurrentProjectChange(() => {
  useCodexStateHistoryStore.getState().discard();
});

// 作業場の切替（DB の開き直しを含む）でも捨てる。束縛の印は作品を開く経路が書く
// （切替の途中は空になる）。同じ印の再通知では捨てない。
let observedWorkspace = identityKey(getCurrentWorkspaceIdentity());
subscribeCurrentWorkspaceIdentity((identity) => {
  const next = identityKey(identity);
  if (next === observedWorkspace) return;
  observedWorkspace = next;
  useCodexStateHistoryStore.getState().discard();
});
