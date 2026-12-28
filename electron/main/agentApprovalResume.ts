import { randomUUID } from "node:crypto";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import { createMainAgentApprovalExchange } from "./agentApprovalMainReads.js";
import type { createAgentApprovalRuns } from "./agentApprovalRuns.js";
import type {
  AgentApprovalWaitEntry,
  createAgentApprovalWaits,
} from "./agentApprovalWaits.js";
import type {
  AgentRunApprovalPort,
  AgentRunLedgerEntry,
  AgentRunResolver,
  PendingApproval,
} from "./agentRunRecorderPort.js";

type ExchangeOwner = Parameters<typeof createMainAgentApprovalExchange>[0];
type ExchangeOptions = Parameters<typeof createMainAgentApprovalExchange>[1];
type CreateExchange = (
  owner: ExchangeOwner,
  options: ExchangeOptions,
) => Pick<
  ReturnType<typeof createMainAgentApprovalExchange>,
  "reopen" | "resolve" | "getAwaiting"
>;

interface AgentApprovalResumeDependencies {
  backend: ExchangeOwner["backend"];
  profile: ExchangeOwner["profile"];
  recorder: AgentRunResolver & AgentRunApprovalPort;
  runs: Pick<
    ReturnType<typeof createAgentApprovalRuns>,
    "reserve" | "acquireWait"
  >;
  waits: Pick<
    ReturnType<typeof createAgentApprovalWaits>,
    "get" | "register" | "drop"
  >;
  createExchange?: CreateExchange;
  newId?: ExchangeOptions["newId"];
  setTimer?: ExchangeOptions["setTimer"];
  now?: ExchangeOptions["now"];
}

type AgentApprovalResume = (input: {
  sender: ExchangeOwner["sender"];
  callerIdentity: ExchangeOwner["identity"] | undefined;
  senderIsCurrent: () => boolean;
  projectId: string;
  operationId: string;
  runId: string;
  interaction: PendingApproval;
  ledgerEntry: AgentRunLedgerEntry;
}) => Promise<
  | { kind: "opened"; expiresAt: string }
  | { kind: "superseded" }
  | { kind: "unavailable" }
>;

const unavailable = { kind: "unavailable" } as const;

export function createAgentApprovalResume({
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
}: AgentApprovalResumeDependencies): AgentApprovalResume {
  return async (input) => {
    try {
      const {
        sender,
        callerIdentity,
        senderIsCurrent,
        projectId,
        operationId,
        runId,
        interaction,
        ledgerEntry,
      } = input;
      const senderId = sender.id;
      if (
        !callerIdentity?.workspaceId ||
        callerIdentity.senderId !== senderId ||
        sender.isDestroyed() ||
        !senderIsCurrent() ||
        profile.restricted ||
        profile.activating ||
        profile.unavailable ||
        !profile.isIssuedCallerIdentity(callerIdentity)
      )
        return unavailable;

      const { executionId, toolCallId } = ledgerEntry;
      // 回答と満了は、結び直した時点の claim に属する handle を使う。
      const run = recorder.resolveRun({ senderId, projectId, executionId });
      if (run.kind !== "recorded" || run.runId !== runId) return unavailable;

      const { interactionId } = interaction;
      const previous = waits.get(interactionId);
      if (previous) {
        const stillAwaiting =
          "isAwaiting" in previous && typeof previous.isAwaiting === "function"
            ? previous.isAwaiting()
            : previous.getAwaiting({
                senderId: previous.senderId,
                projectId: previous.projectId,
                interactionId,
              }) !== null;
        if (stillAwaiting) return unavailable;
        waits.drop(interactionId);
      }

      const reservation = runs.reserve(
        { senderId, projectId, operationId },
        { executionId, toolCallId },
      );
      if (!reservation) return unavailable;

      let registered: AgentApprovalWaitEntry | undefined;
      let attached = false;
      try {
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
            newId,
            setTimer,
            now,
            onPending(info) {
              const entry = {
                senderId,
                projectId,
                executionId,
                toolCallId,
                resolve: (answer) =>
                  reservation.hasBegun() ? exchange.resolve(answer) : "unknown",
                getAwaiting: (query) =>
                  reservation.hasBegun() ? exchange.getAwaiting(query) : null,
                // 重複の判定では begin より前の待ちも守る。
                isAwaiting: () =>
                  exchange.getAwaiting({
                    senderId,
                    projectId,
                    interactionId,
                  }) !== null,
              } satisfies AgentApprovalWaitEntry & { isAwaiting(): boolean };
              if (
                info.interactionId !== interactionId ||
                reservation.signal.aborted ||
                !waits.register(interactionId, entry)
              )
                throw new Error("AGENT_APPROVAL_WAIT_REGISTRATION_FAILED");
              registered = entry;
            },
          },
        );
        const reopened = await exchange.reopen({
          senderId,
          projectId,
          interaction,
          ledgerEntry,
          run,
          signal: reservation.signal,
        });
        if (reopened.kind === "refused") {
          reservation.refuseLimit();
          return unavailable;
        }
        if (reopened.kind !== "opened") return reopened;
        // onPending から attach までに旧交換の changed が登録を落とす場合がある。
        if (
          !registered ||
          reservation.signal.aborted ||
          (waits.get(interactionId) !== registered &&
            !waits.register(interactionId, registered))
        ) {
          void reopened.completion.catch(() => undefined);
          return unavailable;
        }
        attached = reservation.attach(interactionId, reopened.completion);
        if (!attached) return unavailable;
        // 決着した待ちの登録は外す。自然な終了や拒否には閉じた状態が付かず、
        // changed の掃除では外れない。閉じた状態は上の attach が先に記録する。
        const entry = registered;
        const dropSettled = () => {
          if (waits.get(interactionId) === entry) waits.drop(interactionId);
        };
        void reopened.completion.then(dropSettled, dropSettled);
        return { kind: "opened", expiresAt: reopened.expiresAt };
      } finally {
        if (!attached) {
          reservation.release();
          if (registered && waits.get(interactionId) === registered) {
            waits.drop(interactionId);
          }
        }
      }
    } catch {
      return unavailable;
    }
  };
}
