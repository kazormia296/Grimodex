/**
 * 提案（`propose_scene_body`）と手順（session plan）の結び付け（D9a・D10・D50〜D53）。
 *
 * owner は、この口を注入された時だけ使う。注入しない既定では使わない（本番の配線は、門と
 * 旗と一緒に入れる、未接続）。注入しない既定では、ここの読みも書きも走らない。
 *
 * - `linkSessionPlanProposal`：同じ会話に active な plan がある時だけ、`in_progress`
 *   の手順を数える。1 件なら、pending の link（`tool_call`・`stage`・`pending`）を書く。
 *   0 件・2 件以上・書けない時は、提案を送らない（例外で拒む）。plan が無ければ null。
 * - `settleSessionPlanProposal`：提案の結果で、同じ ref の outcome を更新する。
 *
 * 文面は固定にする。Rust の文面は AI に渡さない（D43）。
 */
import type { NapiBackendLike } from "../../shared/ipcContract.js";
import { parseSessionPlanReadResult } from "./sessionPlanRead.js";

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

/** owner に注入する口。いまはどこからも注入しない（未接続）。 */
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

/** 読み・書きの呼出し。失敗は、Rust の文面を持たない固定の例外にする。 */
async function callWorkMain(
  backend: WorkBackend,
  payload: Record<string, unknown>,
  onFailure: () => Error,
): Promise<string> {
  if (typeof backend.sessionWorkMain !== "function") throw onFailure();
  try {
    return await backend.sessionWorkMain(payload);
  } catch {
    throw onFailure();
  }
}

/**
 * 提案を手順に結び付ける。plan が無い会話では null（従来どおり手順に結ばない）。
 * 1 件の `in_progress` 手順があれば、pending の link を書いて、その手順を返す。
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
  const planText = await callWorkMain(
    input.backend,
    { ...scope, op: "read_plan" },
    refuse,
  );
  let plan: ReturnType<typeof parseSessionPlanReadResult>;
  try {
    plan = parseSessionPlanReadResult(planText);
  } catch {
    throw refuse();
  }
  input.assertLive();
  if (plan === null) return null;
  const inProgress = plan.tasks.filter((task) => task.status === "in_progress");
  const [task] = inProgress;
  if (inProgress.length !== 1 || task === undefined) {
    throw new SessionPlanProposalRefused(
      SESSION_PLAN_PROPOSAL_IN_PROGRESS_REFUSAL,
    );
  }
  const written = await callWorkMain(
    input.backend,
    {
      ...scope,
      op: "record_task_link",
      taskId: task.taskId,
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
        taskId: task.taskId,
        outcome: "failed",
      });
    } catch {
      console.warn("MASTRA_AGENT_SESSION_PLAN_LINK_SETTLE_FAILED");
    }
    throw error;
  }
  return { taskId: task.taskId };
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

/** N-API の結果（JSON の文字列）が「記録された」「変わらなかった」かを見る。 */
function isLinkWritten(raw: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  return value === "recorded" || value === "unchanged";
}
