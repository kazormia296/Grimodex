// Gate A2 の承認の待ちを持つ側へ、停止と中断を届ける口（DR-A2W-10・12）。
// 実体は組み立てが渡す。型は構造で合わせ、渡されなければ何もしない。

export type AgentRunApprovalCloseReason =
  | "stopped"
  | "interrupted"
  | "finished";

export interface AgentRunApprovalWaits {
  close(
    run: {
      readonly senderId: number;
      readonly operationId: string;
      readonly projectId: string;
    },
    reason: AgentRunApprovalCloseReason,
  ): void;
  closeSender(senderId: number): void;
  closeAll(): void;
}

/** 理由は、その語で保存される承認の行の行き先に合わせる。 */
export function approvalCloseReason(stop: {
  readonly kind: "terminal" | "interrupt";
  readonly reason: string;
}): AgentRunApprovalCloseReason {
  if (stop.kind === "interrupt") return "interrupted";
  return stop.reason === "user_stop" ? "stopped" : "finished";
}

/** 口が投げても、記録の側の状態の変更は止めない。 */
export function releaseApprovalWaits(release: () => void): void {
  try {
    release();
  } catch {
    console.warn("AGENT_RUN_APPROVAL_RELEASE_FAILED");
  }
}
