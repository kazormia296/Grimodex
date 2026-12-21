/**
 * SessionTasks 段 3：main の読み `get_session_plan`（DR-RB-4、ADR 008 の追補、問 471）。
 *
 * - 道具の定義（AI に渡る説明と、空の入力）と、main の束（binding）を作る。
 *   束は、呼び手（turn owner）が渡す scope（projectId・chatSessionId）だけで、N-API の
 *   `sessionWorkMain`（op `read_plan`）を呼ぶ。AI が渡した引数は一つも使わない（キーが一つでもあれば拒む）。
 * - N-API の結果は形を検査し、AI に渡す欄だけを残す。link の id は残さない（受入れ 14）。形が違えば拒む。
 * - 停止と失効は、呼ぶ前と呼んだ後の両方で確かめる（`assertLive`。受入れ 11 の読み側）。
 * - 段 3 では owner の振り分けと wire の受付を足さない。閉じたままで、段 6 の門と一緒に入れる。
 * - Node／Electron に依存しない。束が使うのは渡された backend だけ。
 */
import type { AgentReadToolDefinition } from "../../shared/agentReadToolDefinitions.js";
import type { NapiBackendLike } from "../../shared/ipcContract.js";
import { SESSION_PLAN_READ_TOOL_NAME } from "../../shared/sessionPlanTools.js";
import type { MastraAgentToolBinding } from "../../shared/agentToolBinding.js";

/** AI に渡す説明（英語。ほかの道具と同じく、説明文は品質の検査の対象）。 */
export const SESSION_PLAN_READ_DESCRIPTION =
  "Read the task plan of this conversation: its active plan's planId and version, and each task's taskId, version, title, criterion, status, statusReason, expectsWrite and doneBy. Read-only. Returns {\"plan\": null} when this conversation has no active plan. Use taskId and version exactly as returned.";

/**
 * 題・条件・理由の上限は、Rust 側（grimodex-db の session_work/write.rs）と同じ値。
 * 結果の大きさを、読む側でも閉じるために置く。ID の長さの上限は読む側だけの健全性の検査（Rust に対応する定数は無い）。
 */
/**
 * 読みの手順の数の上限。書込みの上限（50 件、Rust の MAX_TASKS）は新しく足す操作だけに掛け、
 * 取り消しで手順が 51 件以上になりうるため、読む側は既定の上限を超える件数も読む。
 * ここの上限は、結果の大きさを閉じるための健全性の検査だけ（Rust の読みには件数の上限が無い）。
 */
const MAX_READ_TASKS = 500;
const MAX_ID_LENGTH = 256;
const MAX_TITLE_CODE_POINTS = 200;
const MAX_CRITERION_CODE_POINTS = 500;
const MAX_STATUS_REASON_CODE_POINTS = 200;
/** Rust の WorkTaskStatus と DoneBy の as_str の値。 */
const TASK_STATUSES: readonly string[] = [
  "ready",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
];
const DONE_BY: readonly string[] = ["agent", "author", "main"];

export interface SessionPlanReadTask {
  readonly taskId: string;
  readonly version: number;
  readonly title: string;
  readonly criterion: string | null;
  readonly expectsWrite: boolean;
  readonly status: string;
  readonly statusReason: string | null;
  readonly doneBy: string | null;
}

export interface SessionPlanReadPlan {
  readonly planId: string;
  readonly version: number;
  readonly tasks: readonly SessionPlanReadTask[];
}

export interface SessionPlanReadBindingOptions {
  /** 主の専用の橋（NAPI_COMMANDS には入らない）。 */
  readonly backend: Pick<NapiBackendLike, "sessionWorkMain">;
  /** 呼び手が turn から渡す scope。AI は渡せない。 */
  readonly projectId: string;
  readonly chatSessionId: string;
  /**
   * 呼ぶ前に一度、turn の確認（停止・失効と chat 方針。D42）を行う。
   * 投げたら読まない（送信の前だけでなく、道具の実行の前にも方針を見る）。
   */
  readonly assertAuthority: () => Promise<void>;
  /** 停止・失効なら投げる。N-API の呼出しの後に使う（D14）。 */
  readonly assertLive: () => void;
  readonly countTokens: (text: string) => number;
}

/** legacy の定義には入らない。Mastra の許可一覧と、この定義だけに入る（manifest には入らない）。 */
export function createSessionPlanReadDefinition(): AgentReadToolDefinition {
  return {
    name: SESSION_PLAN_READ_TOOL_NAME,
    description: SESSION_PLAN_READ_DESCRIPTION,
    inputSchema: { type: "object", properties: {}, required: [] },
  };
}

function invalidResult(): Error {
  return new Error("SESSION_PLAN_RESULT_INVALID");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** ID の長さは code point で数える（書きと Rust と同じ。UTF-16 で数えると astral の文字で食い違う）。 */
function isId(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  // 1 つの code point は UTF-16 の 1〜2 単位なので、数える前に長すぎるものを落とす。
  if (value.length > MAX_ID_LENGTH * 2) return false;
  return [...value].length <= MAX_ID_LENGTH;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 文字の数は、Rust と同じく code point で数える。 */
function isBoundedText(
  value: unknown,
  min: number,
  max: number,
): value is string {
  if (typeof value !== "string") return false;
  const length = [...value].length;
  return length >= min && length <= max;
}

function parseTask(value: unknown): SessionPlanReadTask {
  if (!isRecord(value)) throw invalidResult();
  const {
    taskId,
    version,
    title,
    criterion,
    expectsWrite,
    status,
    statusReason,
    doneBy,
  } = value;
  if (
    !isId(taskId) ||
    !isCount(version) ||
    !isBoundedText(title, 1, MAX_TITLE_CODE_POINTS) ||
    !(
      criterion === null ||
      isBoundedText(criterion, 0, MAX_CRITERION_CODE_POINTS)
    ) ||
    typeof expectsWrite !== "boolean" ||
    typeof status !== "string" ||
    !TASK_STATUSES.includes(status) ||
    !(
      statusReason === null ||
      isBoundedText(statusReason, 0, MAX_STATUS_REASON_CODE_POINTS)
    ) ||
    !(
      doneBy === null ||
      (typeof doneBy === "string" && DONE_BY.includes(doneBy))
    )
  ) {
    throw invalidResult();
  }
  // 残すのは AI に渡す欄だけ。link の id などは、この時点で落ちる。
  return {
    taskId,
    version,
    title,
    criterion,
    expectsWrite,
    status,
    statusReason,
    doneBy,
  };
}

/**
 * N-API の `sessionWorkMain(read_plan)` の結果（JSON の文字列）を読む。
 * 有効な手順が無ければ null。形が違えば投げる（閉じた側へ倒す）。
 */
export function parseSessionPlanReadResult(
  text: unknown,
): SessionPlanReadPlan | null {
  if (typeof text !== "string") throw invalidResult();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalidResult();
  }
  if (value === null) return null;
  if (!isRecord(value)) throw invalidResult();
  const { planId, version, tasks } = value;
  if (
    !isId(planId) ||
    !isCount(version) ||
    !Array.isArray(tasks) ||
    tasks.length > MAX_READ_TASKS
  ) {
    throw invalidResult();
  }
  return { planId, version, tasks: tasks.map(parseTask) };
}

function summaryOf(plan: SessionPlanReadPlan | null): string {
  return plan === null
    ? "no active plan"
    : `active plan with ${plan.tasks.length} task(s)`;
}

/** AI が引数を渡していれば拒む。scope を AI から受け取らない（受入れ 8）。 */
function assertNoModelInput(args: unknown): void {
  if (args === undefined || args === null) return;
  if (isRecord(args) && Object.keys(args).length === 0) return;
  throw new Error("SESSION_PLAN_INPUT_INVALID");
}

export function createSessionPlanReadBinding(
  options: SessionPlanReadBindingOptions,
): MastraAgentToolBinding {
  const {
    backend,
    projectId,
    chatSessionId,
    assertAuthority,
    assertLive,
    countTokens,
  } = options;
  if (!isId(projectId) || !isId(chatSessionId)) {
    throw new Error("SESSION_PLAN_SCOPE_INVALID");
  }
  return {
    name: SESSION_PLAN_READ_TOOL_NAME,
    description: SESSION_PLAN_READ_DESCRIPTION,
    execute: async (args: unknown) => {
      assertNoModelInput(args);
      await assertAuthority();
      if (typeof backend.sessionWorkMain !== "function") {
        throw new Error("SESSION_PLAN_BACKEND_UNAVAILABLE");
      }
      // N-API の失敗は固定のコードに写す。Rust の文面（panic や DB の文）は AI と UI へ出さない（D43）。
      let raw: string;
      try {
        raw = await backend.sessionWorkMain({
          projectId,
          chatSessionId,
          op: "read_plan",
        });
      } catch {
        throw new Error("SESSION_PLAN_REFUSED");
      }
      assertLive();
      const plan = parseSessionPlanReadResult(raw);
      const text = JSON.stringify({ plan });
      return { text, tokensUsed: countTokens(text), summary: summaryOf(plan) };
    },
  };
}
