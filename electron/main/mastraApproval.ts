import { randomUUID } from "node:crypto";
import {
  AGENT_APPROVAL_FIXED_TEXT_LOCALES,
  AGENT_RUN_FIXED_TEXT_LOCALES,
} from "../shared/agentRunFixedTextLocales.js";
import { AGENT_APPROVAL_LIMIT_TEXT } from "../shared/agentApprovalChannel.js";
import type {
  AgentApprovalBeginResult,
  AgentApprovalGrant,
} from "../shared/agentApprovalWire.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { AGENT_APPROVAL_OBSERVE_BUDGET_MS } from "./agentApprovalLegacyHold.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import {
  MASTRA_APPROVAL_TOOLS,
  mastraApprovalArgsTooLarge,
} from "./agentApprovalProtectedTools.js";
import type {
  AgentApprovalRunCloseReason,
  createAgentApprovalRuns,
} from "./agentApprovalRuns.js";
import type { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import type { ProductAgentRunRecording } from "./agentRunRecordingFactory.js";

export interface MastraApprovalPorts {
  runs: Pick<
    ReturnType<typeof createAgentApprovalRuns>,
    "holdForMain" | "beginFromMain" | "opened" | "close" | "acquireWait"
  >;
  waits: Pick<
    ReturnType<typeof createAgentApprovalWaits>,
    "register" | "get" | "drop"
  >;
  recorder: ProductAgentRunRecording["approvalRecorder"];
}

type Owner = Parameters<typeof createMainAgentApprovalExchange>[0] & {
  turnId: string;
  chatSessionId: string;
  chatMessageId: string;
  senderIsCurrent(): boolean;
};

interface DetachedOptions {
  detached: true;
  beforeApproval?: (expiresAtMs: number) => Promise<void>;
}

interface HeldApproval {
  name: string;
  executionId: string;
  signal?: AbortSignal;
  detached?: {
    beforeApproval?: DetachedOptions["beforeApproval"];
    expiresAtMs?: number;
    recordFailed?: true;
    opened(interactionId?: string): void;
    dropWait?(): void;
    expired?: true;
  };
}

interface ApprovalSettlement<Result = AgentApprovalBeginResult> {
  result: Result;
  stillApproved(): boolean;
  grant: AgentApprovalGrant | undefined;
}

export type DetachedSettlement = ApprovalSettlement<
  AgentApprovalBeginResult | { kind: "expired" }
> & { recordFailed?: true };

interface DetachedApproval {
  /** 回答の受け口を登録した ID。開く前に決着した時は undefined。 */
  opened: Promise<string | undefined>;
  completion: Promise<DetachedSettlement>;
}

export function createMastraApproval(
  { runs, waits, recorder }: MastraApprovalPorts,
  owner: Owner,
) {
  const { projectId, chatSessionId, chatMessageId, turnId } = owner;
  const senderId = owner.sender.id;
  const key = { senderId, projectId, operationId: turnId };
  const held = new Map<string, HeldApproval>();
  let admitted = false;

  async function observe(
    toolUses: readonly {
      id: string;
      name: string;
      input: Record<string, unknown>;
    }[],
    executionId: string,
    model: string | null,
    memoryEnabled = false,
  ) {
    held.clear();
    if (!recorder || !owner.senderIsCurrent()) return;
    const calls = toolUses.filter(
      ({ name, input }) =>
        MASTRA_APPROVAL_TOOLS.has(name) &&
        !(memoryEnabled && mastraApprovalArgsTooLarge(name, input)),
    );
    if (!calls.length) return;
    const run = recorder.resolveRun({ senderId, projectId, executionId });
    if (run.kind !== "recorded") return;
    // 次の応答で held が入れ替わっても、開始済みの待ちは元の交換で扱う。
    const detachedCalls = new Map<string, HeldApproval>();
    const exchange = createMainAgentApprovalExchange(owner, {
      port: recorder,
      acquireWait: runs.acquireWait,
      buildCard: buildAgentApprovalCard,
      newId: randomUUID,
      setTimer(ms, expire) {
        const timer = setTimeout(expire, ms);
        return () => clearTimeout(timer);
      },
      onPending({ interactionId, toolCallId }) {
        const wait = {
          senderId,
          projectId,
          executionId,
          toolCallId,
          conversationId: chatSessionId,
          resolve: exchange.resolve,
          getAwaiting: exchange.getAwaiting,
        };
        if (!waits.register(interactionId, wait))
          throw new Error("AGENT_APPROVAL_WAIT_REGISTRATION_FAILED");
        const entry = detachedCalls.get(toolCallId);
        if (entry?.detached) {
          entry.detached.dropWait = () => {
            if (waits.get(interactionId) === wait) waits.drop(interactionId);
          };
        }
        runs.opened({ senderId, executionId, toolCallId, interactionId });
        if (!entry?.signal?.aborted) entry?.detached?.opened(interactionId);
      },
    });
    // 応答全体で上限を共有する。遅れて完了した読みからは預けない。
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, AGENT_APPROVAL_OBSERVE_BUDGET_MS);
    });
    try {
      for (const block of calls) {
        const { id: toolCallId, name, input } = block;
        const call = { executionId, toolCallId };
        const open = await Promise.race([
          deadline,
          exchange.observeResponse({
            ...call,
            senderId,
            projectId,
            toolName: name,
            modelInput: input,
            model,
            chatMessageId,
          }),
        ]);
        if (open === undefined || !owner.senderIsCurrent() || !run.isCurrent())
          return;
        if (!open) continue;
        const entry: HeldApproval = { name, executionId };
        if (
          runs.holdForMain(key, call, (signal) => {
            entry.signal = signal;
            const { detached } = entry;
            if (!detached) return open(run, signal);
            detachedCalls.set(toolCallId, entry);
            const recordFailure = run.recordDetachedApprovalFailure;
            return open(
              {
                ...run,
                detached: true,
                recordDetachedApprovalFailure:
                  recordFailure &&
                  (() => {
                    detached.recordFailed = true;
                    recordFailure();
                  }),
                async beforeApproval(expiresAtMs) {
                  detached.expiresAtMs = expiresAtMs;
                  await detached.beforeApproval?.(expiresAtMs);
                },
              },
              signal,
            )
              .then((result) => {
                if (result.kind !== "timeout" || !result.expired) return result;
                // 通常の timeout は再開待ち (suspended) になるので渡さない。
                detached.expired = true;
                return { kind: "refused", reason: "unavailable" } as const;
              })
              .finally(() => detachedCalls.delete(toolCallId));
          })
        ) {
          admitted = true;
          held.set(toolCallId, entry);
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function begin(
    name: string,
    executionId: string | undefined,
    toolCallId: string,
  ): Promise<ApprovalSettlement | undefined>;
  async function begin(
    name: string,
    executionId: string | undefined,
    toolCallId: string,
    options: DetachedOptions,
  ): Promise<DetachedApproval | undefined>;
  async function begin(
    name: string,
    executionId: string | undefined,
    toolCallId: string,
    options?: DetachedOptions,
  ): Promise<ApprovalSettlement | DetachedApproval | undefined> {
    const entry = held.get(toolCallId);
    if (!entry || entry.name !== name || entry.executionId !== executionId)
      return;
    held.delete(toolCallId);
    const settle = async () => {
      const result = await runs.beginFromMain({
        senderId,
        executionId,
        toolCallId,
      });
      return {
        result,
        ...(entry.detached?.recordFailed && { recordFailed: true as const }),
        stillApproved: () =>
          entry.signal?.aborted === false &&
          owner.senderIsCurrent() &&
          (entry.detached?.expiresAtMs === undefined ||
            Date.now() < entry.detached.expiresAtMs),
        grant: result.kind === "approved" ? result.grant : undefined,
      };
    };
    if (!options?.detached) return settle();

    const opened = new Promise<string | undefined>((resolve) => {
      entry.detached = {
        opened: resolve,
        beforeApproval: options.beforeApproval,
      };
    });
    const completion = settle()
      .then((settled) =>
        entry.detached?.expired
          ? {
              result: { kind: "expired" as const },
              stillApproved: () => false,
              grant: undefined,
            }
          : settled,
      )
      .finally(() => {
        entry.detached?.opened();
        // 期限切れや拒否には閉じた状態が付かず、通知だけでは登録が残る。
        entry.detached?.dropWait?.();
      });
    return { opened, completion };
  }

  return {
    observe,
    begin,
    close(reason: AgentApprovalRunCloseReason) {
      if (admitted) runs.close(key, reason);
    },
  };
}

export function mastraApprovalText(
  language: string,
  result?:
    | AgentApprovalBeginResult
    | { kind: "expired" | "pending" | "executionFailed" },
) {
  const locale = language.startsWith("ja") ? "ja" : "en";
  const gate = AGENT_APPROVAL_FIXED_TEXT_LOCALES[locale];
  const fixed = AGENT_RUN_FIXED_TEXT_LOCALES[locale];
  if (!result) return gate.notOpened;
  if (result.kind === "pending") return gate.pending;
  if (result.kind === "executionFailed") return fixed.executionFailed;
  if (result.kind === "rejected") return fixed.rejected;
  if (result.kind === "refused") {
    if (result.reason === "too_many_approvals")
      return AGENT_APPROVAL_LIMIT_TEXT;
    if (result.reason === "request_too_large") return gate.tooLarge;
    if (result.reason !== "policy" && result.reason !== "input_unsupported")
      return gate.notOpened;
  }
  return fixed.notExecuted;
}
