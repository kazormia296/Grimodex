/**
 * 提案（`propose_scene_body`）と手順（session plan）の結び付け（D9a・D10・D50〜D53）。
 *
 * 計画の旗が閉じている時は、提案の結び付けも回の開始時の片付けも走らない。
 *
 * - `linkSessionPlanProposal`：同じ会話に active な plan がある時だけ、`in_progress`
 *   で承認待ちでない手順を Native が数える。1 件なら、pending の link（`tool_call`・`stage`・`pending`）を書く。
 *   0 件・2 件以上・書けない時は、提案を送らない（例外で拒む）。plan が無ければ null。
 * - `settleSessionPlanProposal`：提案の結果で、同じ ref の outcome を更新する。
 *
 * 文面は固定にする。Rust の文面は AI に渡さない（D43）。
 */
import type { NapiBackendLike } from "../../shared/ipcContract.js";

/**
 * 提案の道具のうち、stagingId と結び付けを受ける 1 本（D55）。
 * 集合（同じ応答の done を拒む 2 本）とは別に持つ。試験は manifest から両方を導く。
 */
export const SESSION_PLAN_LINKED_PROPOSAL_TOOL_NAME = "propose_scene_body";

/** 1 件でない時の固定の文面（U1）。 */
export const SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL =
  "in_progress の手順を 1 件にしてから提案してください";

/** 結び付けが書けなかった時の固定の文面。 */
export const SESSION_PLAN_PROPOSAL_LINK_REFUSAL =
  "提案を手順に結び付けられなかったため、提案は送りませんでした";

/** 結果の更新が書けなかった時の固定の文面（提案は作成済み、link は pending のまま）。 */
export const SESSION_PLAN_LINK_UNSETTLED_MESSAGE =
  "MASTRA_AGENT_SESSION_PLAN_LINK_UNSETTLED: the proposal is staged, and its task link stays pending";

/** 提案を送らずに止める例外。文面は上の固定のものだけ。 */
export class SessionPlanProposalRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionPlanProposalRefused";
  }
}

type WorkBackend = Pick<NapiBackendLike, "sessionWorkMain">;

export interface SessionPlanLinkInput {
  readonly backend: WorkBackend;
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly stagingId: string;
  /** 停止・失効の確認。読みの後と書込みの後に呼ぶ（D14）。 */
  readonly assertLive: () => void;
}

export interface SessionPlanLinkResult {
  readonly taskId: string;
}

export interface SessionPlanSettleInput {
  readonly backend: WorkBackend;
  readonly projectId: string;
  readonly chatSessionId: string;
  readonly stagingId: string;
  readonly taskId: string;
  readonly outcome: "proposed" | "failed";
}

/** owner に注入する提案の口。 */
export interface SessionPlanProposalPort {
  readonly stagingIdOf: (
    capability: string,
    expected: {
      readonly senderId: number;
      readonly projectId: string;
      readonly toolCallId: string;
      readonly executionId: string;
    },
  ) => string | null;
  readonly link: (
    input: SessionPlanLinkInput,
  ) => Promise<SessionPlanLinkResult | null>;
  readonly settle: (input: SessionPlanSettleInput) => Promise<void>;
}

function isWorkId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    !value.includes("\0") &&
    [...value].length <= 256
  );
}

/** 読み・書きの呼出し。失敗は、Rust の文面を持たない固定の例外にする。 */
async function callWorkMain(
  backend: WorkBackend,
  payload: Record<string, unknown>,
  onFailure: () => Error,
): Promise<unknown> {
  if (
    !isWorkId(payload.projectId) ||
    !isWorkId(payload.chatSessionId) ||
    typeof backend.sessionWorkMain !== "function"
  )
    throw onFailure();
  try {
    const raw = await backend.sessionWorkMain(payload);
    if (typeof raw !== "string") throw new TypeError();
    return JSON.parse(raw);
  } catch {
    throw onFailure();
  }
}

/** 回の持ち主が確定した会話だけを渡す。計画や結び付きを呼び手には選ばせない。 */
export async function resolveStaleApprovalLinks({
  backend,
  projectId,
  chatSessionId,
}: Pick<
  SessionPlanLinkInput,
  "backend" | "projectId" | "chatSessionId"
>): Promise<void> {
  const failed = () => new Error("MASTRA_AGENT_TURN_FAILED");
  const count = await callWorkMain(
    backend,
    { projectId, chatSessionId, op: "resolve_stale_approval_links" },
    failed,
  );
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0)
    throw failed();
}

/**
 * 提案を手順に結び付ける。plan が無い会話では null（従来どおり手順に結ばない）。
 * 承認待ちを除いて候補が 1 件なら、pending の link を書いて、その手順を返す。
 */
export async function linkSessionPlanProposal(
  input: SessionPlanLinkInput,
): Promise<SessionPlanLinkResult | null> {
  const scope = {
    projectId: input.projectId,
    chatSessionId: input.chatSessionId,
  };
  const refuse = () =>
    new SessionPlanProposalRefused(SESSION_PLAN_PROPOSAL_LINK_REFUSAL);
  const candidate = await callWorkMain(
    input.backend,
    { ...scope, op: "proposal_candidate" },
    refuse,
  );
  input.assertLive();
  if (candidate === null) return null;
  if (typeof candidate !== "object" || !("taskId" in candidate)) throw refuse();
  const { taskId } = candidate;
  if (taskId === null) {
    throw new SessionPlanProposalRefused(
      SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
    );
  }
  if (!isWorkId(taskId)) throw refuse();
  const written = await callWorkMain(
    input.backend,
    {
      ...scope,
      op: "record_task_link",
      taskId,
      kind: "tool_call",
      refId: input.stagingId,
      effect: "stage",
      outcome: "pending",
    },
    refuse,
  );
  if (!isLinkWritten(written)) throw refuse();
  try {
    input.assertLive();
  } catch (error) {
    // taskId をまだ owner に返していないので、ここで同じ提案を閉じる。
    try {
      await settleSessionPlanProposal({
        ...scope,
        backend: input.backend,
        stagingId: input.stagingId,
        taskId,
        outcome: "failed",
      });
    } catch {
      console.warn("MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED");
    }
    throw error;
  }
  return { taskId };
}

/** 提案の結果で、同じ link の outcome を更新する（同じ ref の再記録）。 */
export async function settleSessionPlanProposal(
  input: SessionPlanSettleInput,
): Promise<void> {
  const unsettled = () => new Error(SESSION_PLAN_LINK_UNSETTLED_MESSAGE);
  const written = await callWorkMain(
    input.backend,
    {
      projectId: input.projectId,
      chatSessionId: input.chatSessionId,
      op: "record_task_link",
      taskId: input.taskId,
      kind: "tool_call",
      refId: input.stagingId,
      effect: "stage",
      outcome: input.outcome,
    },
    unsettled,
  );
  if (!isLinkWritten(written)) throw unsettled();
}

function isLinkWritten(value: unknown): boolean {
  return value === "recorded" || value === "unchanged";
}
