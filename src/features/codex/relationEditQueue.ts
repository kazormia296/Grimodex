/**
 * 関係の送信中を数える列。二つに分ける。
 *
 * - 直し（名前・向き・端の入れ替え）は trackRelationEdit。承認の待ちも、適用の待ちも数える。
 * - 判断（承認・却下・保留）は trackDecisionForApply。適用だけが待つ。承認の待ちには入れない。
 *   承認は、ほかの関係の判断の送信が済むのを待たない（待つと、判断の失敗で承認が黙って送られなくなる）。
 *   また、承認が自分の待ちで自分を待つこともない。
 *
 * まとめての適用は、いまの確認の画面（run）で送った直しと判断が全部解決してから、store の値で行う。
 * 待ちには上限があり、上限を超えた時は適用しない（送信中のものは解決するまで残る）。
 * 名前欄の打ちかけ（まだ送っていない分）は、登録された送り口で先に送り出す。
 */

import { useCodexStructureExtractionStore } from "./codexStructureExtractionStore";

/** 待ちの上限（ミリ秒）。試験だけが書き換える。 */
export const relationEditWaitPolicy = { limitMs: 10_000 };

type TrackedEdit = {
  /** 送った時の確認の画面（run）。別の画面で送った分は、いまの画面の待ちの対象にしない。 */
  readonly runId: string | null;
  readonly edit: Promise<boolean>;
};

/** 直し（名前・向き・端の入れ替え）の送信中。承認の待ちと、適用の待ちの両方が数える。 */
const inFlight = new Set<TrackedEdit>();
/** 判断（承認・却下・保留）の送信中。適用だけが待つ（承認の待ちは数えない）。 */
const decisionsInFlight = new Set<TrackedEdit>();
const draftFlushers = new Set<() => RelationDraftFlush>();

function currentRunId(): string | null {
  return useCodexStructureExtractionStore.getState().projection?.runId ?? null;
}

function track(
  set: Set<TrackedEdit>,
  edit: Promise<boolean>,
): Promise<boolean> {
  const tracked: TrackedEdit = { runId: currentRunId(), edit };
  set.add(tracked);
  const forget = () => {
    set.delete(tracked);
  };
  edit.then(forget, forget);
  return edit;
}

/** 送った直し（成功は true、失敗は false）を、解決するまで送信中として数える。 */
export function trackRelationEdit(edit: Promise<boolean>): Promise<boolean> {
  return track(inFlight, edit);
}

/**
 * 判断（承認・却下・保留）を、押した時点から適用だけが待つ対象にする。
 * 承認は、送る前に自分の関係の直しの待ちをする。その待ちはこの印には数えない（自分を待たないため）。
 * 結果が false（送れなかった・失敗した）なら、待っていた適用は行わない。
 */
export function trackDecisionForApply(
  decision: Promise<boolean>,
): Promise<boolean> {
  return track(decisionsInFlight, decision);
}

/**
 * 関係の判断（承認・却下・保留）の一つ。押した時に作る。
 * 送る前（sent が false の間）は、同じ関係の後から押した判断で取り消せる。取り消された判断は送らない。
 * 送ったあとは取り消さない（同じ提案の判断は api が押した順に直列に送るので、後の判断は前の応答のあとに届く）。
 */
export type RelationDecisionToken = {
  /** 送る（呼び出しを始める）と true。ここから先は取り消さない。 */
  sent: boolean;
  /** 後から押した判断で取り消されると true。送らない。 */
  cancelled: boolean;
  /** 取り消された時に解決する（名前の直しの待ちを、すぐ抜けるため）。 */
  readonly cancelledSignal: Promise<void>;
  /** 送る前の判断を取り消す。送ったあとは何もしない。 */
  readonly cancel: () => void;
};

/** 同じ関係（確認の画面ごと）の、いちばん新しい判断。 */
const latestRelationDecision = new Map<string, RelationDecisionToken>();

function relationDecisionKey(proposalId: string): string {
  return `${currentRunId() ?? ""}\u0000${proposalId}`;
}

/**
 * 関係の判断を押した時に作る。同じ関係の前の判断が、まだ送っていなければ取り消す。
 * 別の関係の判断は取り消さない（単位は関係ごと）。
 */
export function beginRelationDecision(
  proposalId: string,
): RelationDecisionToken {
  let resolveCancelled: () => void = () => {};
  const cancelledSignal = new Promise<void>((resolve) => {
    resolveCancelled = resolve;
  });
  const token: RelationDecisionToken = {
    sent: false,
    cancelled: false,
    cancelledSignal,
    cancel: () => {
      if (token.sent || token.cancelled) return;
      token.cancelled = true;
      resolveCancelled();
    },
  };
  const key = relationDecisionKey(proposalId);
  latestRelationDecision.get(key)?.cancel();
  latestRelationDecision.set(key, token);
  return token;
}

/** 判断の送信を始める。ここから先は、後の判断で取り消さない。 */
export function markRelationDecisionSent(token: RelationDecisionToken): void {
  token.sent = true;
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

/** 待ちの範囲。判断も待つのは適用だけ（承認の待ちは直しだけを待つ）。 */
export type RelationEditSettleOptions = {
  /** 承認・却下・保留の送信も待つ（適用が使う）。 */
  readonly includeDecisions?: boolean;
};

/**
 * いまの確認の画面で送った直し（と、includeDecisions なら判断）が全部解決するまで待つ（上限まで）。
 * 待つ間に増えた送信も、解決するまで拾う。
 */
export async function settleRelationEdits(
  options: RelationEditSettleOptions = {},
): Promise<RelationEditSettlement> {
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
      const sets = options.includeDecisions
        ? [inFlight, decisionsInFlight]
        : [inFlight];
      const pending = sets
        .flatMap((set) => [...set])
        .filter((item) => item.runId === runId);
      if (pending.length === 0) return allSaved ? "saved" : "failed";
      const outcome = await Promise.race([
        limit,
        Promise.all(pending.map((item) => item.edit.catch(() => false))),
      ]);
      if (outcome === "timeout") {
        // 上限を超えた。送信中のものは残したまま返す（次に押した適用の待ちで、解決したものを拾う）。
        return "timeout";
      }
      if (outcome.includes(false)) allSaved = false;
    }
  } finally {
    clearTimeout(timer);
  }
}
