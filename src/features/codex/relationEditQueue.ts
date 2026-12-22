/**
 * 関係の直し（名前・向き・端の入れ替え）の送信中を数える列。
 *
 * 適用（関係の個別の承認・まとめての適用）は、いまの確認の画面（run）で送った直しが全部解決してから、
 * store の値で行う。待ちには上限があり、上限を超えた時は適用しない（送信中の直しは解決するまで残る）。
 * 名前欄の打ちかけ（まだ送っていない分）は、登録された送り口で先に送り出す。
 *
 * 呼び方は「送り出す → 待つ → 適用する」の順。
 */

import { useCodexStructureExtractionStore } from "./codexStructureExtractionStore";

/** 待ちの上限（ミリ秒）。試験だけが書き換える。 */
export const relationEditWaitPolicy = { limitMs: 10_000 };

type TrackedEdit = {
  /** 送った時の確認の画面（run）。別の画面で送った分は、いまの画面の待ちの対象にしない。 */
  readonly runId: string | null;
  readonly edit: Promise<boolean>;
};

const inFlight = new Set<TrackedEdit>();
const draftFlushers = new Set<() => RelationDraftFlush>();

function currentRunId(): string | null {
  return useCodexStructureExtractionStore.getState().projection?.runId ?? null;
}

/** 送った直し（成功は true、失敗は false）を、解決するまで送信中として数える。 */
export function trackRelationEdit(edit: Promise<boolean>): Promise<boolean> {
  const tracked: TrackedEdit = { runId: currentRunId(), edit };
  inFlight.add(tracked);
  const forget = () => {
    inFlight.delete(tracked);
  };
  edit.then(forget, forget);
  return edit;
}

/**
 * 打ちかけを送り出した結果。composing は変換中で、まだ送っていない（変換が終わった時に送られる）。
 * 変換中の承認・適用は、送っていない打ちかけを残したまま進めない。
 */
export type RelationDraftFlush = "sent" | "composing";

/** 名前欄などの打ちかけを送り出す口を登録する。戻り値で登録を外す。 */
export function registerRelationDraftFlusher(
  flush: () => RelationDraftFlush,
): () => void {
  draftFlushers.add(flush);
  return () => {
    draftFlushers.delete(flush);
  };
}

/**
 * 登録された打ちかけを、すべて送り出す（送っていない分だけ送られる）。
 * 一つでも変換中なら composing を返す（送れた分は送られている）。
 */
export function flushRelationDrafts(): RelationDraftFlush {
  let result: RelationDraftFlush = "sent";
  for (const flush of [...draftFlushers]) {
    if (flush() === "composing") result = "composing";
  }
  return result;
}

/**
 * 待ちの結果。saved は全部済んだ、failed は一つ以上が失敗した（知らせは送った時に出ている）、
 * timeout は上限を超えた（知らせは呼び手が出す）。
 */
export type RelationEditSettlement = "saved" | "failed" | "timeout";

/**
 * いまの確認の画面で送った直しが全部解決するまで待つ（上限まで）。
 */
export async function settleRelationEdits(): Promise<RelationEditSettlement> {
  const runId = currentRunId();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<"timeout">((resolve) => {
    timer = setTimeout(
      () => resolve("timeout"),
      relationEditWaitPolicy.limitMs,
    );
  });
  try {
    let allSaved = true;
    for (;;) {
      const pending = [...inFlight].filter((item) => item.runId === runId);
      if (pending.length === 0) return allSaved ? "saved" : "failed";
      const outcome = await Promise.race([
        limit,
        Promise.all(pending.map((item) => item.edit.catch(() => false))),
      ]);
      if (outcome === "timeout") {
        // 送信中の直しは残す。解決するまで、押し直した適用も上限まで待ってから止まる。
        return "timeout";
      }
      if (outcome.includes(false)) allSaved = false;
    }
  } finally {
    clearTimeout(timer);
  }
}
