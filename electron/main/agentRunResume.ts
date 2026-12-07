import {
  isBoundedId,
  parseAgentRunStartW0,
} from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_RESUME_COMMANDS,
  isAgentRunReadRecord as isRecord,
  isAgentRunReadVersion as isVersion,
  type AgentRunResumeRequests,
  type AgentRunResumeResponses,
} from "../shared/agentRunResumeWire.js";
import type {
  NapiBackendLike,
  SecretsResolver,
} from "../shared/ipcContract.js";
import { buildSceneTimeIndex } from "../shared/readDomain/features/codex/context/sceneTimeIndex.js";
import { buildInitialAgentRunCheckpoint } from "./agentRunCheckpoint.js";
import {
  failureValue,
  nativeErrorCode,
  readInterruptedOrigin,
  readPersistence,
  ReadFailure,
  readyRead,
  unavailable,
} from "./agentRunInterrupted.js";
import {
  allowsAgentRunProvider,
  pendingOperations,
  trackAgentRunOperation,
  type AgentRunLifecycle,
  type CallerGate,
} from "./agentRunLifecycleRoute.js";
import type { SenderLike } from "./agentRunRecording.js";
import { resolveAgentRunBinding } from "./agentRunStartBinding.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";
import type { MastraAgentTurnInvokeContext } from "./mastraAgentTurnGate.js";
import { aiPolicyAllowsChat } from "./mastraChatPolicy.js";

const { resume } = AGENT_RUN_RESUME_COMMANDS;
type Request = AgentRunResumeRequests[typeof resume];
type Response = AgentRunResumeResponses[typeof resume];
type Reader = ReturnType<typeof readyRead>;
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
    "getLicenseState" | "dbExecute" | "getAiSettings"
  > | null;
  secrets?: Pick<SecretsResolver, "resolveApiKeyForRequest">;
  capabilities: Map<string, { executionId: string }>;
}

async function checkGates(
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

async function hasResponseAudit(
  reader: Reader,
  { projectId, chatSessionId }: Request,
  { view }: View,
  backend: NonNullable<AgentRunResumeDeps["backend"]>,
) {
  // tool がなくても W1 より先に監査 ID が保存される。
  const result = await reader.read(() =>
    backend.dbExecute(
      `SELECT json_array_length(audit_execution_ids) AS audit_count
         FROM agent_runs
        WHERE run_id = ? AND project_id = ? AND chat_session_id = ?
          AND version = ? AND status = ?`,
      [view.runId, projectId, chatSessionId, view.version, view.status],
      "get",
      JSON.stringify(reader.context.callerIdentity),
    ),
  );
  if (
    !isRecord(result) ||
    !Array.isArray(result.rows) ||
    result.rows.length !== 1 ||
    !isRecord(result.rows[0]) ||
    !isVersion(result.rows[0].audit_count)
  )
    return unavailable();
  return result.rows[0].audit_count > 0;
}

async function beforeResponse(
  reader: Reader,
  request: Request,
  { view }: View,
) {
  if (
    !view.resumable ||
    view.route !== "legacy" ||
    view.checkpointStep < 1 ||
    view.finalizingTargetStatus !== null ||
    view.ledgerEntryCount !== 0 ||
    view.waitingFor !== null
  )
    return;
  const saved = await readPersistence(reader, request, view);
  if (saved.assistantMessageComplete || saved.assistantPartial) return;
  const state = await readInterruptedOrigin(reader, view);
  if (!state.beforeResponse) {
    if (state.missing) return unavailable();
    return;
  }
  const { origin, checkpoint, digest } = state;
  const w0 = parseAgentRunStartW0({
    userCreatedAt: origin.user.createdAt,
    assistantCreatedAt: origin.assistant.createdAt,
    turn: checkpoint.turn,
    limits: checkpoint.limits,
  });
  const initial =
    w0 &&
    buildInitialAgentRunCheckpoint({
      userMessage: origin.user.content,
      userMessageId: origin.user.id,
      assistantMessageId: origin.assistant.id,
      w0,
    });
  // W0 だけを採用する。応答前の注入の記録は派生した内容が無いので、照合から外し引き継がない。
  const w0Only: Record<string, unknown> = { ...checkpoint };
  delete w0Only.injection;
  if (
    !initial ||
    initial.digest !== sha256Hex(canonicalJson(w0Only)) ||
    sha256Hex(canonicalJson(checkpoint)) !== digest
  )
    return unavailable();
  return { value: initial.checkpoint, step: view.checkpointStep, digest };
}

async function checkVisibility(
  reader: Reader,
  { view }: View,
  checkpoint: NonNullable<Awaited<ReturnType<typeof beforeResponse>>>,
) {
  const { judgeResume } = await import("../shared/agentRunResumeJudge.js");
  reader.check();
  // 照合済み W0 の束に、過去の注入や tool の結果は含まれない。
  const judgement = judgeResume(
    {
      anchorSceneId: checkpoint.value.turn.effectiveSceneId,
      complete: true,
      items: [],
    },
    {
      entries: [],
      phases: [],
      resolutionMode: { kind: "unresolved" },
      sceneTimeIndex: buildSceneTimeIndex([]),
    },
  );
  if (judgement.kind === "unavailable") return unavailable();
  if (judgement.kind === "blocked_hidden")
    await reader.port.markHidden(
      view.runId,
      view.status === "running" ? "running" : "interrupted",
    );
  return judgement.kind === "continue";
}

export async function resumeInterruptedRun(
  request: Request,
  lifecycle: AgentRunLifecycle,
  getContext: () => MastraAgentTurnInvokeContext & { sender: SenderLike },
  gate: CallerGate | undefined,
  deps: AgentRunResumeDeps,
): Promise<Response> {
  try {
    const reader = readyRead(resume, request, lifecycle, getContext, gate);
    const senderIsCurrent = lifecycle.watchSender?.(reader.context.sender);
    if (!senderIsCurrent) return unavailable();
    const check = () => {
      reader.check();
      if (!senderIsCurrent()) throw new ReadFailure("refused");
    };
    const { runId, expectedVersion, requestId, operationId } = request;
    if (!Number.isSafeInteger(expectedVersion + 1))
      return { status: "conflict" };
    const claim = { runId, expectedVersion, requestId };
    const adoption = { ...request, senderId: reader.context.sender.id };
    const fingerprint = canonicalJson(request);
    const key = JSON.stringify([adoption.senderId, operationId]);
    const pending = pendingOperations(lifecycle);
    const work = (pending.get(key) ?? Promise.resolve()).then(() => {
      check();
      return reader.port.enqueueResume(runId, async (): Promise<Response> => {
        check();
        const current = await reader.readView(runId);
        const { view } = current;
        const operation = reader.port.resumeOperation(adoption, fingerprint);
        if (operation === "conflict") return { status: "conflict" };
        const replay = operation === "replay";
        if (
          view.turnId === operationId ||
          (replay
            ? !view.ownedByCaller ||
              view.status !== "running" ||
              view.version !== expectedVersion + 1
            : view.status !== "interrupted" || view.version !== expectedVersion)
        )
          return { status: "conflict" };
        const before = await beforeResponse(reader, request, current);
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
          if (!replay) {
            const result = await reader.port.claim(claim, {
              kind: "blocked",
              detail: gateBeforeClaim,
            });
            check();
            if (result !== null) return unavailable();
          }
          return { status: "blocked", reason: gateBeforeClaim };
        }
        if (!deps.backend) return unavailable();
        if (await hasResponseAudit(reader, request, current, deps.backend))
          return { status: "not_resumable" };
        if (!(await checkVisibility(reader, current, before)))
          return { status: "not_resumable" };
        check();

        let adopted = replay;
        let checkpoint = before;
        try {
          if (!replay) {
            const state = await reader.port.claim(claim, { kind: "allowed" });
            const claimAt = performance.now();
            check();
            if (
              !isRecord(state) ||
              state.runId !== runId ||
              state.version !== expectedVersion + 1 ||
              state.status !== "running"
            )
              return unavailable();
            const after = await reader.readView(runId);
            if (
              !after.view.ownedByCaller ||
              after.view.version !== state.version ||
              after.view.status !== state.status
            )
              throw new ReadFailure("conflict");
            const reread = await beforeResponse(reader, request, after);
            if (!reread || !(await checkVisibility(reader, after, reread)))
              return { status: "not_resumable" };
            if (before.step !== reread.step || before.digest !== reread.digest)
              return unavailable();
            const gateAfterClaim = await checkGates(
              request,
              reader,
              after.raw,
              gate,
              deps,
            );
            if (typeof gateAfterClaim === "string")
              return { status: "blocked", reason: gateAfterClaim };
            if (await hasResponseAudit(reader, request, after, deps.backend))
              return { status: "not_resumable" };
            checkpoint = reread;
            check();
            if (!allowsAgentRunProvider(gate, reader.context.callerIdentity))
              return { status: "blocked", reason: "profile_egress" };
            // 第 2 段は台帳が空の回だけなので、失効集合も空になる。
            revokeAgentRunCapabilities(deps.capabilities, new Set());
            reader.port.adoptResume(
              adoption,
              fingerprint,
              checkpoint,
              claimAt,
              gateAfterClaim,
            );
            adopted = true;
          }
          const { origin, turn } = checkpoint.value;
          return {
            status: "claimed",
            runId,
            version: expectedVersion + 1,
            bundle: {
              userMessage: origin.user,
              assistantMessage: origin.assistant,
              turn,
            },
          };
        } finally {
          if (!adopted)
            await reader.port.interruptClaim(adoption, reader.sameWorkspace);
        }
      });
    });
    // 呼び手への期限が切れた後も、後着した claim の中断まで同じ列で待つ。
    trackAgentRunOperation(pending, key, work);
    return await reader.waitBeforeDeadline(work);
  } catch (error) {
    if (error instanceof Error && error.message === "AGENT_RUN_QUIESCING")
      return { status: "conflict" };
    switch (nativeErrorCode(error)) {
      case "AGENT_RUN_NOT_RESUMABLE":
        return { status: "not_resumable" };
      case "AGENT_RUN_ACTIVE_SESSION_EXISTS":
      case "AGENT_RUN_CLAIM_IDEMPOTENCY_CONFLICT":
      case "AGENT_RUN_CLAIM_REPLAY_STALE":
        return { status: "conflict" };
    }
    return failureValue(error, true);
  }
}
