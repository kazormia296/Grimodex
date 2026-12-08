import type {
  AgentApprovalBeginResult,
  AgentApprovalClosedState,
} from "../shared/agentApprovalWire.js";

export const AGENT_APPROVAL_OPEN_RUN_LIMIT = 64;
export const AGENT_APPROVAL_HELD_CALL_LIMIT = 512;
export const AGENT_APPROVAL_CLOSED_RUN_LIMIT = 256;

export interface AgentApprovalRunKey {
  readonly senderId: number;
  readonly operationId: string;
  readonly projectId: string;
}

export interface AgentApprovalCallKey {
  readonly senderId: number;
  readonly executionId: string;
  readonly toolCallId: string;
}

export type AgentApprovalRunCloseReason =
  | "stopped"
  | "interrupted"
  | "finished";
export type AgentApprovalOpen = (
  signal: AbortSignal,
) => Promise<AgentApprovalBeginResult>;

export interface AgentApprovalRunsChange {
  readonly senderId: number;
  readonly projectId: string;
  readonly interactionId: string;
}

interface RunRecord {
  readonly key: AgentApprovalRunKey;
  controller?: AbortController;
  closeReason?: AgentApprovalRunCloseReason;
  latest?: { interactionId: string; state: AgentApprovalClosedState };
}

interface HeldCall {
  readonly run: RunRecord;
  readonly open: AgentApprovalOpen;
  started: boolean;
  interactionId?: string;
}

function runId({
  senderId,
  operationId,
  projectId,
}: AgentApprovalRunKey): string {
  return JSON.stringify([senderId, operationId, projectId]);
}

function callId({
  senderId,
  executionId,
  toolCallId,
}: AgentApprovalCallKey): string {
  return JSON.stringify([senderId, executionId, toolCallId]);
}

function resultState(
  result: AgentApprovalBeginResult,
  reason: AgentApprovalRunCloseReason | undefined,
): AgentApprovalClosedState | undefined {
  switch (result.kind) {
    case "approved":
    case "rejected":
    case "superseded":
      return result.kind;
    case "timeout":
      return "suspended";
    case "aborted":
      if (reason === "stopped") return "cancelled";
      if (reason === "interrupted") return "suspended";
      return undefined;
    case "refused":
      return undefined;
  }
}

export function createAgentApprovalRuns(options: {
  onChanged(change: AgentApprovalRunsChange): void;
}): {
  hold(
    run: AgentApprovalRunKey,
    call: { readonly executionId: string; readonly toolCallId: string },
    open: AgentApprovalOpen,
  ): boolean;
  begin(call: AgentApprovalCallKey): Promise<AgentApprovalBeginResult>;
  opened(call: AgentApprovalCallKey & { readonly interactionId: string }): void;
  closedState(
    query: AgentApprovalRunsChange,
  ): AgentApprovalClosedState | undefined;
  /** 開いた承認の begin が、まだ結果を返していないか（持ち主の窓と作品に限る）。 */
  isUnsettled(query: AgentApprovalRunsChange): boolean;
  close(run: AgentApprovalRunKey, reason: AgentApprovalRunCloseReason): void;
  closeSender(senderId: number): void;
  closeAll(): void;
} {
  const openRuns = new Map<string, RunRecord>();
  const closedRuns = new Map<string, RunRecord>();
  const calls = new Map<string, HeldCall>();
  // まとめて閉じる間に abort の listener が預けた回が、閉じ残らないようにする。
  let closingMany = false;

  function notify(
    { senderId, projectId }: AgentApprovalRunKey,
    interactionId: string,
  ): void {
    try {
      options.onChanged({ senderId, projectId, interactionId });
    } catch {
      // Notification delivery does not affect approval.
    }
  }

  function close(
    key: AgentApprovalRunKey,
    reason: AgentApprovalRunCloseReason,
  ): void {
    const id = runId(key);
    const record: RunRecord = openRuns.get(id) ??
      closedRuns.get(id) ?? { key: { ...key } };
    // 最初の理由が残る。停止の後に届く自然な終わりの通知で、結果を失わない。
    if (record.closeReason !== undefined) return;
    record.closeReason = reason;
    const { controller } = record;
    if (controller) {
      delete record.controller;
      controller.abort();
      for (const [heldId, call] of calls) {
        if (call.run === record && !call.started) calls.delete(heldId);
      }
      openRuns.delete(id);
    }
    closedRuns.set(id, record);
    if (closedRuns.size > AGENT_APPROVAL_CLOSED_RUN_LIMIT) {
      const oldest = closedRuns.keys().next();
      if (!oldest.done) closedRuns.delete(oldest.value);
    }
  }

  function closeMany(matches: (key: AgentApprovalRunKey) => boolean): void {
    const wasClosingMany = closingMany;
    closingMany = true;
    try {
      for (const { key } of [...openRuns.values()]) {
        if (matches(key)) close(key, "interrupted");
      }
    } finally {
      closingMany = wasClosingMany;
    }
  }

  return {
    hold(key, call, open) {
      const id = runId(key);
      const heldId = callId({ ...call, senderId: key.senderId });
      let run = openRuns.get(id);
      if (
        closingMany ||
        run?.closeReason !== undefined ||
        closedRuns.has(id) ||
        calls.has(heldId) ||
        calls.size >= AGENT_APPROVAL_HELD_CALL_LIMIT
      ) {
        return false;
      }
      if (!run) {
        if (openRuns.size >= AGENT_APPROVAL_OPEN_RUN_LIMIT) return false;
        run = { key: { ...key }, controller: new AbortController() };
        openRuns.set(id, run);
      }
      calls.set(heldId, { run, open, started: false });
      return true;
    },
    async begin(key) {
      const id = callId(key);
      const call = calls.get(id);
      const signal = call?.run.controller?.signal;
      // まとめて閉じる間は、まだ閉じていない回の開始も通さない。
      if (!call || call.started || !signal || closingMany) {
        return { kind: "refused", reason: "unavailable" };
      }
      call.started = true;
      const { run } = call;
      let result: AgentApprovalBeginResult;
      try {
        result = await call.open(signal);
      } catch {
        result = signal.aborted
          ? { kind: "aborted" }
          : { kind: "refused", reason: "unavailable" };
      } finally {
        calls.delete(id);
      }
      const interactionId =
        call.interactionId ??
        (result.kind === "approved" ? result.interactionId : undefined);
      if (result.kind === "approved" && signal.aborted)
        result = { kind: "aborted" };
      if (interactionId !== undefined) {
        const state = resultState(result, run.closeReason);
        if (state !== undefined) run.latest = { interactionId, state };
        notify(run.key, interactionId);
      }
      return result.kind === "approved" && signal.aborted
        ? { kind: "aborted" }
        : result;
    },
    opened(key) {
      const call = calls.get(callId(key));
      if (!call?.started) return;
      call.interactionId = key.interactionId;
      notify(call.run.key, key.interactionId);
    },
    closedState({ senderId, projectId, interactionId }) {
      for (const runs of [openRuns, closedRuns]) {
        for (const { key, latest } of runs.values()) {
          if (
            key.senderId === senderId &&
            key.projectId === projectId &&
            latest?.interactionId === interactionId
          ) {
            return latest.state;
          }
        }
      }
      return undefined;
    },
    isUnsettled({ senderId, projectId, interactionId }) {
      // 預かりは begin の finally で外れるので、どの結末でも残らない。
      for (const { run, interactionId: openedId } of calls.values()) {
        if (
          openedId === interactionId &&
          run.key.senderId === senderId &&
          run.key.projectId === projectId
        ) {
          return true;
        }
      }
      return false;
    },
    close,
    closeSender(senderId) {
      closeMany((key) => key.senderId === senderId);
    },
    closeAll() {
      closeMany(() => true);
    },
  };
}
