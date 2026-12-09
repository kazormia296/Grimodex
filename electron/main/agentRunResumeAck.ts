import { AGENT_RUN_RESUME_ACK_REPLY_MS } from "../shared/agentRunLimits.js";
import type { AgentRunStatus } from "../shared/agentRunTypes.js";
import { releaseApprovalWaits } from "./agentRunApprovalWaits.js";
import type {
  OpenResumeApproval,
  ResumeApproval,
} from "./agentRunRecorderPort.js";

export function isResumeAckStatus(status: AgentRunStatus): boolean {
  return status === "running" || status === "waiting_approval";
}

export interface ResumeAck {
  deadlineAt: number;
  timer?: ReturnType<typeof setTimeout>;
  executionId?: string;
  approval?: ResumeApproval;
  pending?: Promise<boolean>;
  result?: boolean;
}

export async function recordResumeAck({
  ack,
  runId,
  routeDeadlineAt,
  openApproval,
  canAcknowledge,
  enqueue,
  registerExecution,
  persist,
  closeApproval,
  interrupt,
}: {
  ack: ResumeAck;
  runId: string;
  routeDeadlineAt?: number;
  openApproval?: OpenResumeApproval;
  canAcknowledge(): boolean;
  enqueue<T>(work: () => Promise<T>): Promise<T>;
  registerExecution(): void;
  persist(): Promise<boolean>;
  closeApproval(): void;
  interrupt(): Promise<void>;
}): Promise<boolean> {
  // 返事の期限は画面が待つ時間より短い。過ぎた保存は成立させず、中断に戻す。
  const replyBy = Math.min(
    ack.deadlineAt,
    performance.now() + AGENT_RUN_RESUME_ACK_REPLY_MS,
    routeDeadlineAt ?? Infinity,
  );
  const canRecord = () => canAcknowledge() && performance.now() < replyBy;
  let opened = false;
  try {
    const registered = await enqueue(async () => {
      if (!canRecord()) return false;
      registerExecution();
      return true;
    });
    if (registered) {
      const { approval } = ack;
      // 段 8 は Run の列に処理を積めるので、列の外で待つ。
      if (approval && canRecord()) {
        const result = await openApproval?.({ ...approval, runId });
        opened = result?.kind === "opened";
      }
      if (!approval || opened) {
        const recorded = await enqueue(async () => {
          if (!canRecord() || !(await persist()) || !canRecord()) return false;
          clearTimeout(ack.timer);
          ack.timer = undefined;
          return true;
        });
        if (recorded) return true;
      }
    }
  } catch {
    // 口や列が失敗した時も、開いた待ちと Run を掃除する。
  }
  if (opened) releaseApprovalWaits(closeApproval);
  await interrupt().catch(() => undefined);
  return false;
}
