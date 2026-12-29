import type {
  AgentApprovalGetRequest,
  AgentApprovalGetResult,
} from "../shared/agentApprovalWire.js";
import {
  AGENT_APPROVAL_WAIT_TIMEOUT_MS,
  type createAgentApprovalExchange,
} from "./agentApprovalExchange.js";

export interface AgentApprovalWaitEntry {
  readonly senderId: number;
  readonly projectId: string;
  readonly conversationId?: string;
  // 画面は changed を取りこぼすと呼び出しで引き直すので、鍵も控える。
  readonly executionId: string;
  readonly toolCallId: string;
  resolve: ReturnType<typeof createAgentApprovalExchange>["resolve"];
  getAwaiting(
    query: AgentApprovalGetRequest & { readonly senderId: number },
  ): Extract<AgentApprovalGetResult, { kind: "awaiting" }> | null;
}

export function createAgentApprovalWaits(
  options: { now?: () => number; max?: number; ttlMs?: number } = {},
) {
  const { now = Date.now, ttlMs = AGENT_APPROVAL_WAIT_TIMEOUT_MS + 60_000 } =
    options;
  const max = Math.floor(options.max ?? 1024);
  const entries = new Map<
    string,
    { entry: AgentApprovalWaitEntry; registeredAt: number }
  >();

  function sweepExpired(): number | undefined {
    let time: number;
    try {
      time = now();
    } catch {
      return undefined;
    }
    if (!Number.isFinite(time)) return undefined;
    for (const [id, { registeredAt }] of entries) {
      if (time - registeredAt >= ttlMs) entries.delete(id);
    }
    return time;
  }

  return {
    register(interactionId: string, entry: AgentApprovalWaitEntry): boolean {
      const registeredAt = sweepExpired();
      if (
        registeredAt === undefined ||
        !Number.isFinite(max) ||
        max < 1 ||
        !Number.isFinite(ttlMs) ||
        ttlMs <= 0 ||
        entries.has(interactionId)
      ) {
        return false;
      }
      if (entries.size >= max) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      entries.set(interactionId, { entry, registeredAt });
      return true;
    },
    get(interactionId: string): AgentApprovalWaitEntry | undefined {
      if (sweepExpired() === undefined) return undefined;
      return entries.get(interactionId)?.entry;
    },
    findByCall(call: {
      senderId: number;
      projectId: string;
      executionId: string;
      toolCallId: string;
    }): AgentApprovalWaitEntry | undefined {
      if (sweepExpired() === undefined) return undefined;
      let match: AgentApprovalWaitEntry | undefined;
      for (const { entry } of entries.values()) {
        if (
          entry.senderId !== call.senderId ||
          entry.projectId !== call.projectId ||
          entry.executionId !== call.executionId ||
          entry.toolCallId !== call.toolCallId
        ) {
          continue;
        }
        // 2 件一致は持ち主が決まらないので、どちらも返さない。
        if (match) return undefined;
        match = entry;
      }
      return match;
    },
    drop(interactionId: string): void {
      entries.delete(interactionId);
    },
    sweep(): void {
      sweepExpired();
    },
    get size(): number {
      return entries.size;
    },
  };
}
