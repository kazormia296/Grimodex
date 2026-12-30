/**
 * SessionTasks：main の書き `update_session_plan`（DR-RB-2・DR-RB-4、判断記録 D36〜D46）。
 *
 * - 道具は 1 本で、`action` で 4 種に分かれる。許す鍵は action ごとに決まり、それ以外は N-API の前に拒む。
 *   identity（projectId・chatSessionId）、`op`、`executionId`、`doneBy`、`actor`、`planId`、作成の `taskId` は
 *   どれも AI から受けない（D5、受入れ 8）。
 * - 作成の planId と task の taskId は main が発行する（D37）。会話に active な plan があれば、その planId を使う。
 * - 文字数はコードポイントで数え、NUL と単独サロゲートを拒む（D39）。件数は N-API の前に見る（D38、受入れ 13）。
 * - 状態の遷移・done・cancel の条件は Rust が強制する（D40）。TS は値の形だけを検査する。AI の done の要求は review に写す（D8b。完了の可否の判定ではない）。
 * - N-API のエラーは固定のコードに写す（D43）。Rust の文面は AI にも UI にも渡さない。
 * - 書込みの前に、turn の確認（停止と chat 方針）を注入された関数で行う。N-API の後に、停止を確かめる（D14、D42）。
 * - 同じ応答の done の規則（受入れ 7）は、応答の全部の呼出しを受けてから判定する `sameResponseDoneRefusals` で行う（D41）。
 *   owner への接続は門と一緒に入れる。ここでは owner の振り分けに足さない。
 * - Node（`randomUUID`）は main の側だけで使う。Mastra の bundle には入れない（ID の発行は注入できる）。
 */
import { randomUUID } from "node:crypto";

import type { NapiBackendLike } from "../../shared/ipcContract.js";
import { SESSION_PLAN_UPDATE_TOOL_NAME } from "../../shared/sessionPlanTools.js";
import type { MastraAgentToolBinding } from "../../shared/agentToolBinding.js";
import {
  parseSessionPlanReadResult,
  type SessionPlanReadPlan,
} from "./sessionPlanRead.js";

/** AI に渡す説明（英語。D46：短く、grimodex-author の点検は PR の前）。 */
export const SESSION_PLAN_UPDATE_DESCRIPTION =
  "Change this conversation's task plan, one action per call. add_tasks adds tasks (title, expectsWrite, optional criterion). set_task_status sets a task's status (taskId, status, expectedTaskVersion = its get_session_plan version; optional statusReason). reorder_tasks reorders the plan (taskIds in the new order; expectedPlanVersion = the plan's version). raise_expects_write sets expectsWrite to true (taskId, expectedTaskVersion). Titles and criteria are fixed; tasks are never deleted. Agents cannot mark a task done. A done request moves a ready or in_progress task to review; other states refuse it. The author completes tasks.";

const ACTIONS = [
  "add_tasks",
  "set_task_status",
  "reorder_tasks",
  "raise_expects_write",
] as const;
type SessionPlanAction = (typeof ACTIONS)[number];

const STATUSES = [
  "ready",
  "in_progress",
  "blocked",
  "review",
  "done",
  "cancelled",
] as const;
type SessionPlanStatus = (typeof STATUSES)[number];

/** action ごとに許す鍵。これ以外の鍵（identity、`op` などを含む）は拒む（D5、受入れ 8）。 */
const ALLOWED_KEYS: Readonly<Record<SessionPlanAction, readonly string[]>> = {
  add_tasks: ["action", "tasks"],
  set_task_status: [
    "action",
    "taskId",
    "expectedTaskVersion",
    "status",
    "statusReason",
  ],
  reorder_tasks: ["action", "taskIds", "expectedPlanVersion"],
  raise_expects_write: ["action", "taskId", "expectedTaskVersion"],
};
const NEW_TASK_KEYS: readonly string[] = ["title", "criterion", "expectsWrite"];

/** Rust（grimodex-db の session_work の write.rs）の上限と同じ値。文字数はコードポイントで数える（D7）。 */
const MAX_TASKS = 50;
const MAX_TITLE = 200;
const MAX_CRITERION = 500;
const MAX_STATUS_REASON = 200;
const MAX_ID = 256;

/** 拒否の固定のコード。AI と UI へは、この文字列だけを出す（D43）。 */
export type SessionPlanRefusalCode =
  | "SESSION_PLAN_INPUT_INVALID"
  | "SESSION_PLAN_LIMIT_EXCEEDED"
  | "SESSION_PLAN_NO_ACTIVE_PLAN"
  | "SESSION_PLAN_VERSION_CONFLICT"
  | "SESSION_PLAN_REFUSED"
  | "SESSION_PLAN_RESULT_INVALID"
  | "SESSION_PLAN_BACKEND_UNAVAILABLE"
  | "SESSION_PLAN_SCOPE_INVALID";

export interface SessionPlanNewTask {
  readonly title: string;
  readonly criterion: string | null;
  readonly expectsWrite: boolean;
}

/** 検査を終えた入力。N-API の payload は、ここから作る（spread しない。D5）。 */
export type SessionPlanUpdateInput =
  | {
      readonly action: "add_tasks";
      readonly tasks: readonly SessionPlanNewTask[];
    }
  | {
      readonly action: "set_task_status";
      readonly taskId: string;
      readonly expectedTaskVersion: number;
      readonly status: SessionPlanStatus;
      readonly statusReason: string | null;
    }
  | {
      readonly action: "reorder_tasks";
      readonly taskIds: readonly string[];
      readonly expectedPlanVersion: number;
    }
  | {
      readonly action: "raise_expects_write";
      readonly taskId: string;
      readonly expectedTaskVersion: number;
    };

export interface SessionPlanUpdateDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface SessionPlanUpdateBindingOptions {
  /** 主の専用の橋（NAPI_COMMANDS には入らない）。 */
  readonly backend: Pick<NapiBackendLike, "sessionWorkMain">;
  /** 呼び手が turn から渡す scope。AI は渡せない。 */
  readonly projectId: string;
  readonly chatSessionId: string;
  /**
   * 書込みの前に、turn の確認（停止・失効と chat 方針）を行う。投げたら書かない（D42）。
   * 読みの前にも呼ぶ（方針が変わった後にプランを読んで AI へ送らない）。
   */
  readonly assertAuthority: () => Promise<void>;
  /** N-API の呼出しの後に使う。停止・失効なら投げる（D14）。 */
  readonly assertLive: () => void;
  readonly countTokens: (text: string) => number;
  /**
   * 1 turn の手順の更新の上限（D54）。呼び手が turn の `maxToolCalls` を渡す（新しい数字は作らない）。
   * 束ねは呼出しを数え、超えた呼出しは固定の拒否で返す。N-API へは送らない。
   */
  readonly maxCallsPerTurn: number;
  /** 作成時の planId と task の taskId を発行する。既定は UUID（D37）。試験では決まった値を注入する。 */
  readonly issueId?: () => string;
}

function refuse(code: SessionPlanRefusalCode): Error {
  return new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAction(value: unknown): value is SessionPlanAction {
  return (
    typeof value === "string" && (ACTIONS as readonly string[]).includes(value)
  );
}

function isStatus(value: unknown): value is SessionPlanStatus {
  return (
    typeof value === "string" && (STATUSES as readonly string[]).includes(value)
  );
}

/** NUL と、対にならないサロゲートを含む文字列は、Rust へ渡さない（D39）。 */
function hasUnsafeCodeUnits(value: string): boolean {
  return value.includes("\u0000") || /[\uD800-\uDFFF]/u.test(value);
}

/** 文字数はコードポイントで数える（Rust の chars().count() と同じ）。超えは上限、型の違いは入力の誤り。 */
function boundedText(value: unknown, min: number, max: number): string {
  if (typeof value !== "string" || hasUnsafeCodeUnits(value)) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  const length = [...value].length;
  if (length > max) throw refuse("SESSION_PLAN_LIMIT_EXCEEDED");
  if (length < min) throw refuse("SESSION_PLAN_INPUT_INVALID");
  return value;
}

/** 省略と空文字は「無し」（null）。Rust も空文字を無しとして扱う。 */
function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = boundedText(value, 0, max);
  return text.length === 0 ? null : text;
}

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  return value;
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
}

function newTasks(value: unknown): SessionPlanNewTask[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  if (value.length > MAX_TASKS) throw refuse("SESSION_PLAN_LIMIT_EXCEEDED");
  return value.map((item: unknown) => {
    if (!isRecord(item)) throw refuse("SESSION_PLAN_INPUT_INVALID");
    assertAllowedKeys(item, NEW_TASK_KEYS);
    if (typeof item.expectsWrite !== "boolean") {
      throw refuse("SESSION_PLAN_INPUT_INVALID");
    }
    return {
      title: boundedText(item.title, 1, MAX_TITLE),
      criterion: optionalText(item.criterion, MAX_CRITERION),
      expectsWrite: item.expectsWrite,
    };
  });
}

function taskIdList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  if (value.length > MAX_TASKS) throw refuse("SESSION_PLAN_LIMIT_EXCEEDED");
  const ids = value.map((id: unknown) => boundedText(id, 1, MAX_ID));
  if (new Set(ids).size !== ids.length) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  return ids;
}

/**
 * AI の引数を検査して、N-API に入れてよい形にする。鍵と値の形だけを見る。
 * 状態の遷移や done の条件は見ない（Rust が強制する。D40）。done の写像（review）は D8b による。
 */
export function parseSessionPlanUpdateInput(
  args: unknown,
): SessionPlanUpdateInput {
  if (!isRecord(args) || !isAction(args.action)) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  const action = args.action;
  assertAllowedKeys(args, ALLOWED_KEYS[action]);
  if (action === "add_tasks") {
    return { action, tasks: newTasks(args.tasks) };
  }
  if (action === "set_task_status") {
    if (!isStatus(args.status)) throw refuse("SESSION_PLAN_INPUT_INVALID");
    return {
      action,
      taskId: boundedText(args.taskId, 1, MAX_ID),
      expectedTaskVersion: nonNegativeInteger(args.expectedTaskVersion),
      status: args.status,
      statusReason: optionalText(args.statusReason, MAX_STATUS_REASON),
    };
  }
  if (action === "reorder_tasks") {
    return {
      action,
      taskIds: taskIdList(args.taskIds),
      expectedPlanVersion: nonNegativeInteger(args.expectedPlanVersion),
    };
  }
  return {
    action,
    taskId: boundedText(args.taskId, 1, MAX_ID),
    expectedTaskVersion: nonNegativeInteger(args.expectedTaskVersion),
  };
}

/** N-API の失敗を固定のコードに写す。Rust の文面は外へ出さない（D43）。 */
function mapBackendError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return refuse(
    message === "version-conflict"
      ? "SESSION_PLAN_VERSION_CONFLICT"
      : "SESSION_PLAN_REFUSED",
  );
}

export function createSessionPlanUpdateDefinition(): SessionPlanUpdateDefinition {
  return {
    name: SESSION_PLAN_UPDATE_TOOL_NAME,
    description: SESSION_PLAN_UPDATE_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        tasks: {
          type: "array",
          maxItems: MAX_TASKS,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              criterion: { type: "string" },
              expectsWrite: { type: "boolean" },
            },
            required: ["title", "expectsWrite"],
            additionalProperties: false,
          },
        },
        taskId: { type: "string" },
        expectedTaskVersion: { type: "integer", minimum: 0 },
        status: { type: "string", enum: [...STATUSES] },
        statusReason: { type: "string" },
        taskIds: {
          type: "array",
          maxItems: MAX_TASKS,
          items: { type: "string" },
        },
        expectedPlanVersion: { type: "integer", minimum: 0 },
      },
      required: ["action"],
      additionalProperties: false,
    },
  };
}

/** 提案の道具（D41）。本文の提案と設定の提案の両方を数える（保守側の判断）。 */
export const SESSION_PLAN_PROPOSAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "propose_scene_body",
  "propose_setting_change",
  "show_figure",
  "show_page",
]);

/**
 * 応答の全部の呼出し（名前と引数）を受けてから判定する（D41、受入れ 7）。
 * 提案と同じ応答にある done の呼出しの位置を返す。拒むのは done だけで、ほかの呼出しは変えない。
 */
export function sameResponseDoneRefusals(
  calls: readonly { readonly name: string; readonly args: unknown }[],
): readonly number[] {
  const hasProposal = calls.some((call) =>
    SESSION_PLAN_PROPOSAL_TOOL_NAMES.has(call.name),
  );
  if (!hasProposal) return [];
  return calls.flatMap((call, index) =>
    call.name === SESSION_PLAN_UPDATE_TOOL_NAME &&
    isRecord(call.args) &&
    call.args.status === "done"
      ? [index]
      : [],
  );
}

interface PlannedWrite {
  readonly payload: Record<string, unknown>;
  readonly summary: string;
  readonly taskIds: readonly string[];
}

/** 検査を終えた入力から、N-API の payload を作る。scope は呼び手が渡したものだけを使う。 */
function planWrite(
  input: SessionPlanUpdateInput,
  scope: { readonly projectId: string; readonly chatSessionId: string },
  active: SessionPlanReadPlan | null,
  issueId: () => string,
): PlannedWrite {
  const { projectId, chatSessionId } = scope;
  if (input.action === "add_tasks") {
    if (active && active.tasks.length + input.tasks.length > MAX_TASKS) {
      // 取消し済みの手順も数える。Rust の件数と同じ数え方（D38）。
      throw refuse("SESSION_PLAN_LIMIT_EXCEEDED");
    }
    const planId = active ? active.planId : issueId();
    const taskIds: string[] = [];
    const tasks = input.tasks.map((task) => {
      const taskId = issueId();
      taskIds.push(taskId);
      return {
        taskId,
        title: task.title,
        criterion: task.criterion,
        expectsWrite: task.expectsWrite,
      };
    });
    return {
      payload: {
        projectId,
        chatSessionId,
        op: "update_plan_agent",
        update: { kind: "add_tasks", planId, tasks },
      },
      summary: "tasks added",
      taskIds,
    };
  }
  if (input.action === "set_task_status") {
    return {
      payload: {
        projectId,
        chatSessionId,
        op: "set_task_status_agent",
        taskId: input.taskId,
        expectedTaskVersion: input.expectedTaskVersion,
        // 完了は作者だけが押す。AI の完了は確認待ちへ入れる。
        status: input.status === "done" ? "review" : input.status,
        statusReason: input.statusReason,
      },
      summary: "task status set",
      taskIds: [],
    };
  }
  if (input.action === "reorder_tasks") {
    if (!active) throw refuse("SESSION_PLAN_NO_ACTIVE_PLAN");
    return {
      payload: {
        projectId,
        chatSessionId,
        op: "update_plan_agent",
        update: {
          kind: "reorder_tasks",
          planId: active.planId,
          expectedPlanVersion: input.expectedPlanVersion,
          taskIds: [...input.taskIds],
        },
      },
      summary: "tasks reordered",
      taskIds: [],
    };
  }
  return {
    payload: {
      projectId,
      chatSessionId,
      op: "update_plan_agent",
      update: {
        kind: "raise_expects_write",
        taskId: input.taskId,
        expectedTaskVersion: input.expectedTaskVersion,
      },
    },
    summary: "expects-write raised",
    taskIds: [],
  };
}

export function createSessionPlanUpdateBinding(
  options: SessionPlanUpdateBindingOptions,
): MastraAgentToolBinding {
  const { backend, projectId, chatSessionId, assertAuthority, assertLive } =
    options;
  const countTokens = options.countTokens;
  const issueId = options.issueId ?? (() => randomUUID());
  if (
    typeof projectId !== "string" ||
    typeof chatSessionId !== "string" ||
    projectId.length === 0 ||
    chatSessionId.length === 0
  ) {
    throw refuse("SESSION_PLAN_SCOPE_INVALID");
  }
  const maxCallsPerTurn = options.maxCallsPerTurn;
  if (!Number.isSafeInteger(maxCallsPerTurn) || maxCallsPerTurn < 0) {
    throw refuse("SESSION_PLAN_INPUT_INVALID");
  }
  // 束ねは turn の中で数える（D54）。binding は turn ごとに作られる。
  let calls = 0;
  const send = async (payload: unknown): Promise<unknown> => {
    if (typeof backend.sessionWorkMain !== "function") {
      throw refuse("SESSION_PLAN_BACKEND_UNAVAILABLE");
    }
    try {
      return await backend.sessionWorkMain(payload);
    } catch (error) {
      throw mapBackendError(error);
    }
  };
  return {
    name: SESSION_PLAN_UPDATE_TOOL_NAME,
    description: SESSION_PLAN_UPDATE_DESCRIPTION,
    execute: async (args: unknown) => {
      // 上限は検査より前に数える（D54）。拒む呼出しも数え、超えた呼出しは外へ出ない。
      calls += 1;
      if (calls > maxCallsPerTurn) throw refuse("SESSION_PLAN_LIMIT_EXCEEDED");
      // 検査は、確認と N-API の前に行う。拒む入力は一度も外へ出ない。
      const input = parseSessionPlanUpdateInput(args);
      await assertAuthority();
      let active: SessionPlanReadPlan | null = null;
      if (input.action === "add_tasks" || input.action === "reorder_tasks") {
        active = parseSessionPlanReadResult(
          await send({ projectId, chatSessionId, op: "read_plan" }),
        );
        assertLive();
      }
      const planned = planWrite(
        input,
        { projectId, chatSessionId },
        active,
        issueId,
      );
      const raw = await send(planned.payload);
      assertLive();
      if (raw !== "null") throw refuse("SESSION_PLAN_RESULT_INVALID");
      const text = JSON.stringify(
        input.action === "add_tasks"
          ? { ok: true, taskIds: planned.taskIds }
          : { ok: true },
      );
      return { text, tokensUsed: countTokens(text), summary: planned.summary };
    },
  };
}
