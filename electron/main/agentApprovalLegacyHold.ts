import { randomUUID } from "node:crypto";
import { IPC_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import type { CommandArgs, NapiBackendLike } from "../shared/ipcContract.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import { AGENT_APPROVAL_PROTECTED_TOOLS } from "./agentApprovalProtectedTools.js";
import type { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import type { createAgentApprovalWaits } from "./agentApprovalWaits.js";
import type {
  AgentRunApprovalPort,
  AgentRunResolver,
} from "./agentRunRecorderPort.js";
import { isRecord } from "./agentToolInputDigest.js";

export const AGENT_APPROVAL_OBSERVE_BUDGET_MS = IPC_TIMEOUT_MS;

type ExchangeOwner = Parameters<typeof createMainAgentApprovalExchange>[0];
type ExchangeOptions = Parameters<typeof createMainAgentApprovalExchange>[1];
// この呼び手は、中断した承認の出し直し（reopen）を使わない。
type CreateExchange = (
  owner: ExchangeOwner,
  options: ExchangeOptions,
) => Pick<
  ReturnType<typeof createMainAgentApprovalExchange>,
  "observeResponse" | "resolve" | "getAwaiting" | "recordExecution"
>;

export type LegacyAgentApprovalHold = (input: {
  sender: ExchangeOwner["sender"];
  callerIdentity: ExchangeOwner["identity"] | undefined;
  args: CommandArgs;
  response: unknown;
  model: unknown;
  senderIsCurrent: () => boolean;
}) => Promise<void>;

interface LegacyAgentApprovalHoldDependencies {
  backend: Pick<NapiBackendLike, "dbExecute">;
  profile: ExchangeOwner["profile"];
  recorder: AgentRunResolver & AgentRunApprovalPort;
  runs: Pick<
    ReturnType<typeof createAgentApprovalRuns>,
    "hold" | "opened" | "acquireWait"
  >;
  waits: Pick<ReturnType<typeof createAgentApprovalWaits>, "register">;
  createExchange?: CreateExchange;
  newId?: ExchangeOptions["newId"];
  setTimer?: ExchangeOptions["setTimer"];
  now?: ExchangeOptions["now"];
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function createLegacyAgentApprovalHold({
  backend,
  profile,
  recorder,
  runs,
  waits,
  createExchange = createMainAgentApprovalExchange,
  newId = randomUUID,
  setTimer = (ms, expire) => {
    const timer = setTimeout(expire, ms);
    return () => clearTimeout(timer);
  },
  now,
}: LegacyAgentApprovalHoldDependencies): LegacyAgentApprovalHold {
  const profileOpen = () =>
    !profile.restricted && !profile.activating && !profile.unavailable;

  return async (input) => {
    try {
      const { sender, callerIdentity, args, response, model, senderIsCurrent } =
        input;
      const audit = args.auditContext;
      if (!isRecord(audit) || audit.pathId !== "chat_agent_main") return;
      const { operationId, projectId, executionId } = audit;
      const { chatMessageId } = args;
      if (
        !nonEmptyString(operationId) ||
        !nonEmptyString(projectId) ||
        !nonEmptyString(executionId) ||
        !nonEmptyString(chatMessageId) ||
        !callerIdentity ||
        !profileOpen() ||
        !senderIsCurrent() ||
        !isRecord(response) ||
        !Array.isArray(response.blocks)
      )
        return;

      const toolCalls = [];
      for (const block of response.blocks) {
        if (!isRecord(block) || block.type !== "tool_use") continue;
        const { id, name, input, inputUnreadable } = block;
        if (
          inputUnreadable !== true &&
          nonEmptyString(id) &&
          typeof name === "string" &&
          AGENT_APPROVAL_PROTECTED_TOOLS.has(name) &&
          isPlainObject(input)
        )
          toolCalls.push({ toolCallId: id, toolName: name, modelInput: input });
      }
      if (toolCalls.length === 0) return;

      const senderId = sender.id;
      const run = recorder.resolveRun({ senderId, projectId, executionId });
      if (run.kind !== "recorded") return;

      const exchange = createExchange(
        {
          backend,
          profile,
          identity: callerIdentity,
          projectId,
          sender,
          senderIsCurrent,
        },
        {
          port: recorder,
          acquireWait: runs.acquireWait,
          buildCard: buildAgentApprovalCard,
          now,
          newId,
          setTimer,
          onPending({ interactionId, toolCallId }) {
            if (
              !waits.register(interactionId, {
                senderId,
                projectId,
                executionId,
                toolCallId,
                resolve: exchange.resolve,
                getAwaiting: exchange.getAwaiting,
              })
            )
              throw new Error("AGENT_APPROVAL_WAIT_REGISTRATION_FAILED");
            runs.opened({ senderId, executionId, toolCallId, interactionId });
          },
        },
      );
      let expireObservation!: () => void;
      const deadline = new Promise<void>((resolve) => {
        expireObservation = resolve;
      });
      let expired = false;
      const cancelObservationTimer = setTimer(
        AGENT_APPROVAL_OBSERVE_BUDGET_MS,
        () => {
          expired = true;
          expireObservation();
        },
      );
      try {
        for (const call of toolCalls) {
          if (expired) return;
          let open;
          try {
            open = await Promise.race([
              deadline,
              exchange.observeResponse({
                ...call,
                senderId,
                projectId,
                executionId,
                chatMessageId,
                model: typeof model === "string" ? model : null,
              }),
            ]);
          } catch {
            open = null;
          }
          if (
            expired ||
            !senderIsCurrent() ||
            !run.isCurrent() ||
            !profileOpen()
          )
            return;
          if (!open) continue;
          const openApproval = open;
          runs.hold(
            { senderId, operationId, projectId },
            { executionId, toolCallId: call.toolCallId },
            (signal) => openApproval(run, signal),
          );
        }
      } finally {
        cancelObservationTimer();
      }
    } catch {
      // 預かれない場合も送信済みの応答を返す。
    }
  };
}
