import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  createAgentApprovalExchange,
  type AgentApprovalExchangeDependencies,
  AGENT_APPROVAL_CAPABILITY_TTL_MS,
  type AgentApprovalRequest,
} from "./agentApprovalExchange.js";
import {
  advanceTreeObservation,
  committedTreeUpdates,
  createAgentApprovalTargetReader,
  type CommittedTreeUpdate,
} from "./agentApprovalTargetReader.js";
import type { AgentApprovalEventPreviewBackend } from "./agentApprovalEventPreview.js";
import {
  createAgentEventDeleteGate,
  type AgentApprovalEventDeleteCheckBackend,
} from "./agentApprovalEventDeleteGate.js";
import {
  isAgentToolPolicyAllowed,
  prepareAgentAuthorityCapability,
  type AgentAuthorityCapabilityGrant,
} from "./ipc.js";
import { agentToolInputDigest } from "./agentToolInputDigest.js";
import { createMainReadDb } from "./mastraRead/db.js";
import { runNativeRead, type MainReadHooks } from "./mastraRead/nativeCall.js";
import type {
  MainIssuedCallerIdentity,
  ProductProfileEgressGate,
} from "./profileEgress.js";

type ToolCall = Pick<
  AgentApprovalRequest,
  "projectId" | "senderId" | "modelInput" | "toolName"
>;

interface ApprovalReadOwner {
  readonly backend: Pick<NapiBackendLike, "dbExecute"> &
    AgentApprovalEventPreviewBackend &
    AgentApprovalEventDeleteCheckBackend;
  readonly profile: Pick<
    ProductProfileEgressGate,
    "isIssuedCallerIdentity" | "restricted" | "activating" | "unavailable"
  >;
  readonly identity: MainIssuedCallerIdentity;
  readonly projectId: string;
  readonly sender: { readonly id: number; isDestroyed(): boolean };
  readonly senderIsCurrent?: () => boolean;
  readonly trackInFlight?: MainReadHooks["trackInFlight"];
}

/** The response observation and both exchange reads belong to the originating Main caller. */
export function createMainAgentApprovalExchange(
  owner: ApprovalReadOwner,
  dependencies: Pick<
    AgentApprovalExchangeDependencies<AgentAuthorityCapabilityGrant>,
    | "port"
    | "acquireWait"
    | "onPending"
    | "newId"
    | "setTimer"
    | "buildCard"
    | "now"
  >,
) {
  const { identity, profile, sender, projectId, backend } = owner;
  const lifetime = new AbortController();
  // 交換は応答ごとに作られる。別の回・応答や再開には引き継がない。
  const treeUpdates = new Map<string, CommittedTreeUpdate[]>();
  const isLive = () => {
    if (
      !identity.workspaceId ||
      sender.id !== identity.senderId ||
      sender.isDestroyed() ||
      owner.senderIsCurrent?.() === false ||
      profile.restricted ||
      profile.activating ||
      profile.unavailable ||
      !profile.isIssuedCallerIdentity(identity)
    ) {
      lifetime.abort();
    }
    return !lifetime.signal.aborted;
  };
  const assertLive = () => {
    if (!isLive()) throw new Error("AGENT_APPROVAL_OWNER_UNAVAILABLE");
  };
  const hooks = { assertLive, trackInFlight: owner.trackInFlight };
  const read = createAgentApprovalTargetReader({
    readDb: createMainReadDb({ backend, identity, ...hooks }),
    eventPreviews: { backend, hooks },
    eventDeleteGate: createAgentEventDeleteGate({ backend, hooks }),
  });
  const owns = (call: Pick<ToolCall, "projectId" | "senderId">) =>
    call.projectId === projectId && call.senderId === identity.senderId;
  const readTarget = async (call: ToolCall) => {
    if (!owns(call)) return null;
    assertLive();
    const target = await read(call);
    assertLive(); // Some targets can be observed without a Native read.
    return target;
  };
  const exchange = createAgentApprovalExchange({
    ...dependencies,
    isOwnerLive: isLive,
    readTarget,
    inputDigest: agentToolInputDigest,
    setTimer(ms, expire) {
      return dependencies.setTimer(ms, () => {
        if (isLive()) expire();
      });
    },
    onPending(info) {
      if (isLive()) dependencies.onPending(info);
    },
    prepareCapability(call, target, humanApproval) {
      assertLive();
      if (!owns(call)) return null;
      const canonicalInputDigest = agentToolInputDigest(
        call.toolName,
        call.modelInput,
      );
      if (!canonicalInputDigest) return null;
      const prepared = prepareAgentAuthorityCapability({
        ...call,
        canonicalInputDigest,
        approvedTarget: target,
        ...(humanApproval ? { humanApproval } : {}),
        origin: "approval-exchange",
        stillApproved: () => !call.signal.aborted && isLive(),
        ttlMs: AGENT_APPROVAL_CAPABILITY_TTL_MS,
      });
      if (!prepared) return null;
      return {
        grant: prepared.grant,
        revoke: () => prepared.revoke(),
        activate(ttlMs: number) {
          assertLive();
          prepared.activate(undefined, ttlMs);
        },
      };
    },
    isPolicyAllowed: (call, requireBodyWrite) =>
      owns(call) &&
      runNativeRead(
        () =>
          isAgentToolPolicyAllowed(
            backend,
            projectId,
            call.toolName,
            identity,
            requireBodyWrite,
          ),
        {
          command: "db_execute",
          timeoutMs: MAIN_READ_CALLER_TIMEOUT_MS.db_execute,
          hooks,
        },
      ),
  });
  return {
    async observeResponse(
      call: Omit<
        AgentApprovalRequest,
        "run" | "signal" | "observed" | "onTreeCommitted"
      >,
    ) {
      if (!owns(call) || !isLive()) return null;
      // The later approval uses this response's arguments and target, even when
      // its caller reuses or modifies the original model-input object.
      try {
        const captured = {
          ...call,
          modelInput: structuredClone(call.modelInput),
        };
        const observed = await readTarget(captured);
        if (!observed) return null;
        return (run: AgentApprovalRequest["run"], signal: AbortSignal) => {
          const request = {
            ...captured,
            run,
            observed,
            signal: AbortSignal.any([signal, lifetime.signal]),
          };
          if (captured.toolName !== "apply_ai_tree_plan")
            return exchange.request(request);
          const key = JSON.stringify([
            run.runId,
            captured.executionId,
            captured.chatMessageId,
          ]);
          const changes = treeUpdates.get(key) ?? [];
          treeUpdates.set(key, changes);
          const expected = changes.length
            ? advanceTreeObservation(captured, observed, changes)
            : observed;
          return exchange.request({
            ...request,
            observed: expected,
            onTreeCommitted(updates, versions) {
              if (expected && !request.signal.aborted && isLive())
                changes.push(
                  ...committedTreeUpdates(expected, updates, versions),
                );
            },
          });
        };
      } catch {
        return null;
      }
    },
    async reopen(input: Parameters<typeof exchange.reopen>[0]) {
      if (!owns(input) || !isLive() || input.signal.aborted)
        return { kind: "unavailable" } as const;
      return exchange.reopen({
        ...input,
        signal: AbortSignal.any([input.signal, lifetime.signal]),
      });
    },
    resolve(input: Parameters<typeof exchange.resolve>[0]) {
      return isLive() ? exchange.resolve(input) : "unknown";
    },
    getAwaiting(query: Parameters<typeof exchange.getAwaiting>[0]) {
      return isLive() ? exchange.getAwaiting(query) : null;
    },
    recordExecution: exchange.recordExecution,
  };
}
