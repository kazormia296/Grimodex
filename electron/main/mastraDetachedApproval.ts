import { isBoundedId } from "../shared/agentRunLifecycleWire.js";
import { parseSessionPlanReadResult } from "./sessionWork/sessionPlanRead.js";

type Work = (operation: Record<string, unknown>) => Promise<string>;

/** 候補と独立に進められる手順は、同じ会話の計画からだけ選ぶ。 */
export async function detachedApprovalTask(work: Work) {
  try {
    const candidate: unknown = JSON.parse(
      await work({ op: "proposal_candidate" }),
    );
    if (!candidate || typeof candidate !== "object" || !("taskId" in candidate))
      return;
    const { taskId } = candidate;
    if (!isBoundedId(taskId)) return;
    const plan = parseSessionPlanReadResult(await work({ op: "read_plan" }));
    if (
      plan?.tasks.some(
        (task) => task.taskId === taskId && task.status === "in_progress",
      ) &&
      plan.tasks.some(
        (task) =>
          task.taskId !== taskId &&
          (task.status === "ready" || task.status === "in_progress"),
      )
    )
      return taskId;
  } catch {
    // 計画を確かめられない時は、従来どおり道具の中で待つ。
  }
}

export type ApprovalLinkOutcome =
  | "confirmed"
  | "rejected"
  | "failed"
  | "unknown";

/** Native の取引内で断る符号・版検査の形式だけを認める。冪等性の衝突は前回の結果が分からない。 */
export function detachedNativeFailure(
  command: string,
  error: unknown,
): "failed" | "unknown" {
  if (!(error instanceof Error)) return "unknown";
  const message = error.message;
  if (command === "agent_event_delete") {
    if (
      /^(?:agent_event_delete: )?(?:NEX_FIELD_AUTHORITY_DENIED|EVENT_AUTHOR_REVEAL_DELETE_DENIED)(?::|$)/.test(
        message,
      ) ||
      /^event '[^']+' version conflict: expected -?\d+(?:, found -?\d+)?$/.test(
        message,
      ) ||
      /^event '[^']+' not found in project '[^']+'$/.test(message) ||
      /^event version conflict: (?:participants(?:, scene links)?(?:, relations)?|scene links(?:, relations)?|relations)$/.test(
        message,
      )
    )
      return "failed";
  } else if (command === "agent_event_relation_remove") {
    if (
      /^(?:agent_event_relation_remove: )?NEX_FIELD_AUTHORITY_DENIED(?::|$)/.test(
        message,
      ) ||
      /^event relation version conflict: expected cause\/effect versions -?\d+\/-?\d+, related (?:true|false); found -?\d+\/-?\d+, related (?:true|false)$/.test(
        message,
      ) ||
      message === "self-loop event relation forbidden"
    )
      return "failed";
  }
  return "unknown";
}

export function approvalLink(
  work: Work,
  name: string,
  taskId: string,
  refId: string,
) {
  return async (outcome: "pending_approval" | ApprovalLinkOutcome) => {
    const written: unknown = JSON.parse(
      await work({
        op: "record_task_link",
        kind: "tool_call",
        taskId,
        refId,
        effect:
          name === "delete_event" || name === "remove_event_relation"
            ? "destructive"
            : "mutate",
        outcome,
      }),
    );
    if (written !== "recorded" && written !== "unchanged")
      throw new Error("MASTRA_AGENT_SESSION_PLAN_LINK_FAILED");
  };
}
