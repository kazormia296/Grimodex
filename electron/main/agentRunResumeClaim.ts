import { isBoundedId } from "../shared/agentRunLifecycleWire.js";
import {
  isAgentRunReadRecord as isRecord,
  isAgentRunResumeResponse,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
} from "../shared/agentRunResumeWire.js";
import type {
  NapiBackendLike,
  SecretsResolver,
} from "../shared/ipcContract.js";
import {
  ReadFailure,
  unavailable,
  type Reader,
} from "./agentRunInterrupted.js";
import {
  allowsAgentRunProvider,
  type CallerGate,
} from "./agentRunLifecycleRoute.js";
import { markAdoptedCheckpointAwaiting } from "./agentRunResumeAdopted.js";
import {
  isSameBatchCandidate,
  readBatchResumeBeforeClaim,
  readBatchResumeCandidate,
} from "./agentRunResumeBatchCandidate.js";
import { readResumeApproval } from "./agentRunResumePendingApproval.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { aiPolicyAllowsChat } from "./mastraChatPolicy.js";

type Request = AgentRunResumeRequests["agent_run_resume"];
type Response = AgentRunResumeResponses["agent_run_resume"];
type View = Awaited<ReturnType<Reader["readView"]>>;

export function revokeAgentRunCapabilities(
  capabilities: Map<string, { executionId: string }>,
  executionIds: ReadonlySet<string>,
): void {
  if (executionIds.size === 0) return;
  for (const [token, record] of capabilities)
    if (executionIds.has(record.executionId)) capabilities.delete(token);
}

export interface AgentRunResumeDeps {
  backend: Pick<
    NapiBackendLike,
    | "getLicenseState"
    | "dbExecute"
    | "getAiSettings"
    | "agentRunReadInteractions"
  > | null;
  secrets?: Pick<SecretsResolver, "resolveApiKeyForRequest">;
  capabilities: Map<string, { executionId: string }>;
}

export async function checkGates(
  request: Request,
  reader: Reader,
  row: unknown,
  gate: CallerGate | undefined,
  { backend, secrets }: AgentRunResumeDeps,
) {
  if (!backend?.getLicenseState || !secrets) return unavailable();
  const { callerIdentity } = reader.context;
  if (!allowsAgentRunProvider(gate, callerIdentity)) return "profile_egress";
  const license = await reader.read(backend.getLicenseState.bind(backend));
  if (
    !isRecord(license) ||
    typeof license.licensingEnabled !== "boolean" ||
    typeof license.status !== "string"
  )
    return unavailable();
  if (
    license.licensingEnabled &&
    (license.status === "trial_expired" || license.status === "revoked")
  )
    return "license_restricted";

  const policy = await reader.read(() =>
    backend.dbExecute(
      "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
      [request.projectId],
      "get",
      JSON.stringify(callerIdentity),
    ),
  );
  if (
    !isRecord(policy) ||
    !Array.isArray(policy.rows) ||
    policy.rows.length !== 1 ||
    !isRecord(policy.rows[0]) ||
    !Object.hasOwn(policy.rows[0], "ai_policy")
  )
    return unavailable();
  if (!aiPolicyAllowsChat(policy.rows[0].ai_policy)) return "ai_policy";

  const settings = await reader.read(() => backend.getAiSettings());
  const binding = resolveAgentRunBinding(settings, request);
  if (
    !binding ||
    !isRecord(row) ||
    !isBoundedId(row.modelProviderId) ||
    !isBoundedId(row.modelId) ||
    !isBoundedId(row.endpointHash)
  )
    return unavailable();
  if (binding.reason !== undefined) return binding.reason;
  if (
    row.modelProviderId !== binding.providerId ||
    row.modelId !== binding.modelId ||
    row.endpointHash !== binding.endpointHash
  )
    return "endpoint_changed";
  try {
    secrets.resolveApiKeyForRequest(
      settings,
      request.provider,
      request.endpointId,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === `No API key configured for ${binding.providerId}`
    )
      return "provider_unavailable";
    return unavailable();
  }
  return { providerId: row.modelProviderId, endpointHash: row.endpointHash };
}

export async function claimBatchResume({
  request,
  reader,
  current,
  check,
  claim,
  adoption,
  fingerprint,
  gate,
  deps,
}: {
  request: Request;
  reader: Reader;
  current: View;
  check: () => void;
  claim: Parameters<Reader["port"]["claim"]>[0];
  adoption: Parameters<Reader["port"]["adoptResume"]>[0];
  fingerprint: string;
  gate: CallerGate | undefined;
  deps: AgentRunResumeDeps;
}): Promise<Response> {
  if (!request.fixedTexts) return { status: "not_resumable" };
  const { backend, capabilities } = deps;

  const { runId, expectedVersion } = claim;
  const readCandidate = (view: View["view"]) =>
    readBatchResumeCandidate(reader, request, view, backend ?? unavailable());
  const acceptCandidate = async (
    status: Parameters<Reader["port"]["markHidden"]>[1],
    candidate: Awaited<ReturnType<typeof readBatchResumeCandidate>>,
  ) => {
    check();
    if (candidate.kind === "candidate") return candidate;
    if (candidate.markHidden) {
      await reader.port.markHidden(runId, status);
      check();
    }
  };

  const result = await readBatchResumeBeforeClaim(current.view, () => {
    check();
    return readCandidate(current.view);
  });
  if (result.kind === "stop" && result.reason === "waiting")
    return { status: "not_resumable" };
  const before = await acceptCandidate("interrupted", result);
  check();
  if (!before) return { status: "not_resumable" };
  const gateBeforeClaim = await checkGates(
    request,
    reader,
    current.raw,
    gate,
    deps,
  );
  check();
  if (typeof gateBeforeClaim === "string") {
    const result = await reader.port.claim(claim, {
      kind: "blocked",
      detail: gateBeforeClaim,
    });
    check();
    if (result !== null) return unavailable();
    return { status: "blocked", reason: gateBeforeClaim };
  }

  let adopted = false;
  const expectedStatus =
    current.view.waitingFor === "approval" ? "waiting_approval" : "running";
  try {
    const state = await reader.port.claim(claim, { kind: "allowed" });
    const claimAt = performance.now();
    check();
    if (
      !isRecord(state) ||
      state.runId !== runId ||
      state.version !== expectedVersion + 1 ||
      state.status !== expectedStatus
    )
      return unavailable();
    const after = await reader.readView(runId);
    check();
    if (
      !after.view.ownedByCaller ||
      after.view.version !== state.version ||
      after.view.status !== state.status
    )
      throw new ReadFailure("conflict");
    const reread = await acceptCandidate(
      expectedStatus,
      await readCandidate(after.view),
    );
    check();
    if (!reread) return { status: "not_resumable" };
    if (!isSameBatchCandidate(before, reread)) return unavailable();
    const approval =
      expectedStatus === "waiting_approval"
        ? await readResumeApproval(reader, runId, reread)
        : undefined;
    check();

    const gateAfterClaim = await checkGates(
      request,
      reader,
      after.raw,
      gate,
      deps,
    );
    check();
    if (typeof gateAfterClaim === "string")
      return { status: "blocked", reason: gateAfterClaim };
    const latest = await reader.readView(runId);
    check();
    if (
      !latest.view.ownedByCaller ||
      latest.view.version !== state.version ||
      latest.view.status !== state.status
    )
      throw new ReadFailure("conflict");
    if (!allowsAgentRunProvider(gate, reader.context.callerIdentity))
      return { status: "blocked", reason: "profile_egress" };

    const { adopted: checkpoint, batch, hasReissueCard, ledger, step } = reread;
    const { origin, turn } = checkpoint;
    const response = {
      status: "claimed",
      runId,
      version: state.version,
      bundle: {
        userMessage: origin.user,
        assistantMessage: origin.assistant,
        turn,
        batch,
      },
    } satisfies Response;
    if (!isAgentRunResumeResponse("agent_run_resume", response))
      return unavailable();
    const executionId = hasReissueCard
      ? batch.turns.at(-1)?.executionId
      : undefined;
    revokeAgentRunCapabilities(
      capabilities,
      new Set(batch.turns.map(({ executionId }) => executionId)),
    );
    reader.port.adoptResume(
      { ...adoption, status: expectedStatus, ...(approval && { approval }) },
      fingerprint,
      {
        value: markAdoptedCheckpointAwaiting(checkpoint, state.version),
        step,
        adoptedCreateIds: reread.adoptedCreateIds,
      },
      claimAt,
      gateAfterClaim,
      ledger,
      executionId,
    );
    if (reread.sendTargets)
      reader.port.setResumeSendTargets(
        runId,
        reread.sendTargets,
        reader.binding,
      );
    adopted = true;
    return response;
  } finally {
    if (!adopted)
      await reader.port.interruptClaim(adoption, reader.sameWorkspace);
  }
}
