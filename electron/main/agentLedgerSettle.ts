import { randomUUID } from "node:crypto";
import type { CommandArgs, Envelope } from "../shared/ipcContract.js";
import type {
  AgentRunApprovalPort,
  AgentRunResolver,
  AgentRunToolCallKey,
} from "./agentRunRecorderPort.js";
import { isRecord } from "./agentToolInputDigest.js";

const RUN_UNAVAILABLE = "AGENT_LEDGER_RUN_UNAVAILABLE";

type Recorder = AgentRunResolver & Pick<AgentRunApprovalPort, "updateToolCall">;
type Call = AgentRunToolCallKey & {
  readonly senderId: number;
  readonly projectId: string;
  readonly toolName: string;
};
type ConsumedCapability = Call & {
  readonly mainOwnedProvenanceId: string;
  readonly ledgerCall?: AgentLedgerCall;
  readonly origin?: "approval-exchange";
  readonly issuer?: "mastra";
};
export interface AgentLedgerIssuer {
  settle: ReturnType<typeof createAgentLedgerSettle>;
  ownerIsCurrent: () => boolean;
}

export interface AgentLedgerCall {
  issue(provenanceId: string, ownerIsCurrent: () => boolean): Promise<boolean>;
  failBeforeDispatch(provenanceId: string): Promise<void>;
  dispatch(
    provenanceId: string,
    args: CommandArgs,
    assertDispatch: () => void,
    dispatch: () => Promise<Envelope>,
  ): Promise<Envelope>;
}

export function createAgentLedgerSettle(
  recorder: Recorder,
  tools: Readonly<Record<string, { command: string }>>,
  readWorkspaceBinding: () => string | null | undefined,
) {
  const commands = new Set(Object.values(tools).map(({ command }) => command));
  function currentWorkspaceBinding() {
    try {
      return readWorkspaceBinding();
    } catch {
      return null;
    }
  }
  function resolve(call: Call): AgentLedgerCall | undefined {
    if (!Object.hasOwn(tools, call.toolName)) return undefined;
    const { senderId, projectId, executionId, toolCallId, toolName } = call;
    const run = recorder.resolveRun({ senderId, projectId, executionId });
    if (run.kind !== "recorded") return undefined;
    const binding = currentWorkspaceBinding();
    if (!binding) return undefined;
    const isCurrent = () =>
      run.isCurrent() && currentWorkspaceBinding() === binding;
    const key = { executionId, toolCallId };
    const finish = async (
      expectedProvenanceId: string,
      executionState: "committed" | "failed",
    ) => {
      if (!isCurrent()) return;
      try {
        await recorder.updateToolCall(run.runId, key, {
          executionState,
          expectedProvenanceId,
        });
      } catch {
        // 確定の書込みで止まっても、dispatch の応答はそのまま返す。
      }
    };
    return {
      async issue(mainOwnedProvenanceId, ownerIsCurrent) {
        if (!isCurrent() || !ownerIsCurrent()) return false;
        try {
          await recorder.updateToolCall(run.runId, key, {
            capabilityState: "issued",
            mainOwnedProvenanceId,
          });
        } catch {
          return false;
        }
        return isCurrent() && ownerIsCurrent();
      },
      failBeforeDispatch: (provenanceId) => finish(provenanceId, "failed"),
      async dispatch(expectedProvenanceId, args, assertDispatch, dispatch) {
        if (!isCurrent() || !isRecord(args.payload)) {
          throw new Error(RUN_UNAVAILABLE);
        }
        await recorder.updateToolCall(run.runId, key, {
          capabilityState: "consumed",
          expectedProvenanceId,
        });
        try {
          assertDispatch();
        } catch (error) {
          await finish(expectedProvenanceId, "failed");
          throw error;
        }
        const payload = args.payload;
        let eventUid: unknown;
        if (toolName === "apply_ai_tree_plan") {
          // 木構造の writer は provenance を含む入力で冪等結果を照合する。
          eventUid = payload.requestId;
        } else if (toolName !== "propose_scene_body") {
          // 旧 grant の冪等応答と区別するため、既存のイベント ID を main で割り当てる。
          eventUid = payload.eventUid = randomUUID();
        }
        // Native が参照する workspace を、回の owner とともに同期で確かめる。
        if (!isCurrent()) throw new Error(RUN_UNAVAILABLE);
        const result = await dispatch();
        if (result.ok && isRecord(result.value)) {
          // 本文提案はこの呼出しで作った行を返す。本文の適用を表す結果ではない。
          const committed =
            toolName === "propose_scene_body"
              ? result.value.status === "proposed" &&
                typeof result.value.stagingId === "string" &&
                result.value.stagingId.length > 0 &&
                result.value.sceneId === payload.sceneId
              : typeof eventUid === "string" &&
                result.value.changeEventUid === eventUid;
          if (committed) await finish(expectedProvenanceId, "committed");
        }
        return result;
      },
    };
  }
  return {
    resolve,
    beginInvoke(command: string, ownerIsCurrent: () => boolean) {
      if (!commands.has(command)) return undefined;
      let bound: { call: AgentLedgerCall; provenanceId: string } | undefined;
      let mastraIssued = false;
      return {
        bindCapability(capability: ConsumedCapability) {
          // Mastra の画面委譲は legacy の再開台帳に載らない（DR-A3R-31）。
          if (
            capability.issuer === "mastra" &&
            (capability.toolName === "apply_ai_tree_plan" ||
              capability.toolName === "propose_scene_body")
          ) {
            mastraIssued = true;
            return;
          }
          const call =
            capability.ledgerCall ??
            (capability.origin === "approval-exchange"
              ? resolve(capability)
              : undefined);
          if (call)
            bound = { call, provenanceId: capability.mainOwnedProvenanceId };
        },
        assertAdmitted(args: CommandArgs) {
          if (
            !bound &&
            !mastraIssued &&
            !(
              isRecord(args.payload) &&
              args.payload.authorityRoute === "history-replay"
            )
          ) {
            throw new Error(RUN_UNAVAILABLE);
          }
        },
        failBeforeDispatch: () =>
          bound?.call.failBeforeDispatch(bound.provenanceId),
        dispatch(
          args: CommandArgs,
          assertInvoke: () => void,
          dispatch: () => Promise<Envelope>,
        ) {
          return bound
            ? bound.call.dispatch(
                bound.provenanceId,
                args,
                () => {
                  assertInvoke();
                  if (!ownerIsCurrent()) throw new Error(RUN_UNAVAILABLE);
                },
                dispatch,
              )
            : dispatch();
        },
      };
    },
  };
}
