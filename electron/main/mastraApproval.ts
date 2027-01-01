import { randomUUID } from "node:crypto";
import {
  AGENT_APPROVAL_FIXED_TEXT_LOCALES,
  AGENT_RUN_FIXED_TEXT_LOCALES,
} from "../shared/agentRunFixedTextLocales.js";
import { AGENT_APPROVAL_LIMIT_TEXT } from "../shared/agentApprovalChannel.js";
import type { AgentApprovalBeginResult } from "../shared/agentApprovalWire.js";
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
  waits: Pick<ReturnType<typeof createAgentApprovalWaits>, "register">;
  recorder: ProductAgentRunRecording["approvalRecorder"];
}

type Owner = Parameters<typeof createMainAgentApprovalExchange>[0] & {
  turnId: string;
  chatSessionId: string;
  chatMessageId: string;
  senderIsCurrent(): boolean;
};

interface HeldApproval {
  name: string;
  executionId: string;
  signal?: AbortSignal;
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
        if (
          !waits.register(interactionId, {
            senderId,
            projectId,
            executionId,
            toolCallId,
            conversationId: chatSessionId,
            resolve: exchange.resolve,
            getAwaiting: exchange.getAwaiting,
          })
        )
          throw new Error("AGENT_APPROVAL_WAIT_REGISTRATION_FAILED");
        runs.opened({ senderId, executionId, toolCallId, interactionId });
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
            return open(run, signal);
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

  return {
    observe,
    async begin(
      name: string,
      executionId: string | undefined,
      toolCallId: string,
    ) {
      const entry = held.get(toolCallId);
      if (!entry || entry.name !== name || entry.executionId !== executionId)
        return;
      held.delete(toolCallId);
      const result = await runs.beginFromMain({
        senderId,
        executionId,
        toolCallId,
      });
      const stillApproved = () =>
        entry.signal?.aborted === false && owner.senderIsCurrent();
      return {
        result,
        stillApproved,
        grant: result.kind === "approved" ? result.grant : undefined,
      };
    },
    close(reason: AgentApprovalRunCloseReason) {
      if (admitted) runs.close(key, reason);
    },
  };
}

export function mastraApprovalText(
  language: string,
  result?: AgentApprovalBeginResult,
) {
  const locale = language.startsWith("ja") ? "ja" : "en";
  const gate = AGENT_APPROVAL_FIXED_TEXT_LOCALES[locale];
  const fixed = AGENT_RUN_FIXED_TEXT_LOCALES[locale];
  if (!result) return gate.notOpened;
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
