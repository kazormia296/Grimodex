import { invoke } from "@/lib/tauri";

/** IPC の名前（`electron/shared/ipcContract.ts` の `codex_state_history_list`）。読み取りだけ。 */
export const CODEX_STATE_HISTORY_LIST_COMMAND = "codex_state_history_list";

/** 一覧の 1 頁の件数。IPC は 1〜100 を受け、範囲外は拒む（丸めない）。 */
export const CODEX_STATE_HISTORY_PAGE_SIZE = 50;

const MAX_LIMIT = 100;

/** 状態の値（Rust の `StateValue` を JSON にしたもの）。 */
export type CodexStateValue =
  | { readonly kind: "unknown" }
  | { readonly kind: "ended" }
  | { readonly kind: "text"; readonly text: string };

export type CodexStateHistoryPlacement =
  | { readonly kind: "inReadingOrder"; readonly rank: number }
  | { readonly kind: "outsideReadingOrder" };

export interface CodexStateHistoryChangeItem {
  readonly kind: "change";
  /** 変化の内部 ID。画面の文字には出さない（内部の照合だけに使う）。 */
  readonly changeId: string;
  readonly version: number;
  readonly deleted: boolean;
  readonly facetKey: string;
  /** 場面の内部 ID。画面の文字には出さない（場面名への引き当てだけに使う）。 */
  readonly sceneId: string;
  readonly startUtf16: number;
  readonly placement: CodexStateHistoryPlacement;
  readonly before: CodexStateValue;
  readonly after: CodexStateValue;
}

/** 状態だけ壊れた変化。値も引用も返らない。 */
export interface CodexStateHistoryUnreadableItem {
  readonly kind: "unreadable";
  readonly changeId: string;
}

export type CodexStateHistoryItem =
  | CodexStateHistoryChangeItem
  | CodexStateHistoryUnreadableItem;

export interface CodexStateHistoryPage {
  readonly items: readonly CodexStateHistoryItem[];
  /** 続きの指定。renderer は中身を読まず、そのまま次の要求へ渡す。null は続きが無い。 */
  readonly nextCursor: string | null;
}

/** IPC が返す失敗の理由（N-API の理由の文字列と同じ綴り）。 */
export type CodexStateHistoryFailureReason =
  | "EntryNotFound"
  | "InvalidCursor"
  | "StaleCursor"
  | "Unavailable";

const FAILURE_REASONS: readonly string[] = [
  "EntryNotFound",
  "InvalidCursor",
  "StaleCursor",
  "Unavailable",
];

export interface CodexStateHistoryListRequest {
  readonly projectId: string;
  readonly entryId: string;
  readonly includeDeleted: boolean;
  readonly limit: number;
  readonly cursor: string | null;
}

/**
 * 項目の変化の一覧を 1 頁読む（読み取り専用）。
 *
 * - ここで検査するのは limit だけ（1〜100 の整数。範囲外は IPC と同じく拒み、丸めない）。
 * - projectId・entryId・cursor・includeDeleted の検査の正本は main
 *   （`electron/shared/ipcContract.ts` の `codex_state_history_list`）。ここでは通す。
 *   main が拒んだ引数は `invalid args …` の例外になり、理由の綴りには当たらないので、
 *   store では Unavailable に落ちる（呼び手の誤りと一時の失敗は区別しない）。
 * - 戻りの形が契約と違えば例外にする（壊れた値を画面へ入れない）。
 * - 失敗は IPC の理由の文字列で reject する。分類は `codexStateHistoryFailureReason`。
 *   静止による取り消し（IPC_READ_CANCELLED）は、呼び手が `isIpcLifecycleCancellation` で見分ける。
 */
export async function listCodexStateHistory(
  request: CodexStateHistoryListRequest,
): Promise<CodexStateHistoryPage> {
  if (
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > MAX_LIMIT
  ) {
    throw new RangeError(
      `codex_state_history_list: limit must be an integer from 1 to ${MAX_LIMIT}`,
    );
  }
  const raw = await invoke<unknown>(CODEX_STATE_HISTORY_LIST_COMMAND, {
    projectId: request.projectId,
    entryId: request.entryId,
    includeDeleted: request.includeDeleted,
    limit: request.limit,
    cursor: request.cursor,
  });
  return parseCodexStateHistoryPage(raw);
}

/**
 * 失敗を理由に分類する。IPC の綴りと完全に一致したものだけを理由とし、
 * それ以外（想定外の文字列、例外の型）は Unavailable に落とす。
 */
export function codexStateHistoryFailureReason(
  error: unknown,
): CodexStateHistoryFailureReason {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return FAILURE_REASONS.includes(message)
    ? (message as CodexStateHistoryFailureReason)
    : "Unavailable";
}

/** 戻りの形を検査する。契約どおりでなければ例外（呼び出し側は Unavailable として扱う）。 */
export function parseCodexStateHistoryPage(
  raw: unknown,
): CodexStateHistoryPage {
  if (!isRecord(raw) || !Array.isArray(raw.items)) throw malformed();
  const nextCursor = raw.nextCursor;
  if (nextCursor !== null && typeof nextCursor !== "string") throw malformed();
  return { items: raw.items.map(parseItem), nextCursor };
}

function parseItem(value: unknown): CodexStateHistoryItem {
  if (!isRecord(value)) throw malformed();
  if (value.kind === "unreadable") {
    return { kind: "unreadable", changeId: text(value.changeId) };
  }
  if (value.kind !== "change") throw malformed();
  return {
    kind: "change",
    changeId: text(value.changeId),
    version: safeInteger(value.version),
    deleted: flag(value.deleted),
    facetKey: text(value.facetKey),
    sceneId: text(value.sceneId),
    startUtf16: safeInteger(value.startUtf16),
    placement: parsePlacement(value.placement),
    before: parseStateValue(value.before),
    after: parseStateValue(value.after),
  };
}

function parsePlacement(value: unknown): CodexStateHistoryPlacement {
  if (!isRecord(value)) throw malformed();
  if (value.kind === "inReadingOrder") {
    return { kind: "inReadingOrder", rank: safeInteger(value.rank) };
  }
  if (value.kind === "outsideReadingOrder") {
    return { kind: "outsideReadingOrder" };
  }
  throw malformed();
}

function parseStateValue(value: unknown): CodexStateValue {
  if (!isRecord(value)) throw malformed();
  if (value.kind === "unknown") return { kind: "unknown" };
  if (value.kind === "ended") return { kind: "ended" };
  if (value.kind === "text") return { kind: "text", text: text(value.text) };
  throw malformed();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  if (typeof value !== "string") throw malformed();
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw malformed();
  return value;
}

function safeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw malformed();
  }
  return value;
}

function malformed(): Error {
  return new Error("codex_state_history_list: unexpected response shape");
}
