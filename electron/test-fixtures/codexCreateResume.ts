// renderer 結合試験の合成台帳。結果、計数、採用、注入は main と同じ関数で保存する。
import type { AgentRunCheckpointCut } from "../shared/agentRunCheckpointWire.js";
import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import { bindAdoptedCreateDigest } from "../main/agentRunAdoptedCreateDigest.js";
import { buildAgentRunAdoptBatch } from "../main/agentRunAdoptBatch.js";
import {
  buildAgentRunCutCheckpoint,
  buildAgentRunResponseCheckpoint,
  buildInitialAgentRunCheckpoint,
} from "../main/agentRunCheckpoint.js";
import type { ApprovalLedgerInput } from "../main/agentRunReconcileApproval.js";
import type { AgentRunLedgerEntry } from "../main/agentRunRecorderPort.js";
import type { Reader, RunView } from "../main/agentRunInterrupted.js";
import { recordResumeAck, type ResumeAck } from "../main/agentRunResumeAck.js";
import { readBatchResumeStatus } from "../main/agentRunResumeBatchCandidate.js";
import { claimBatchResume } from "../main/agentRunResumeClaim.js";
import { resolveAgentRunBinding } from "../main/agentRunStartBinding.js";
import { agentToolInputDigest } from "../main/agentToolInputDigest.js";
import { canonicalJson, sha256Hex } from "../main/mainGrant.js";

import type { CreateResumeFixture } from "./codexCreateResumeDriver.js";

export const createResumeFixture: CreateResumeFixture = (
  projectId,
  assistantMessageId,
) => {
  const createdAt = "2026-12-04T00:00:00.000Z";
  const initial = buildInitialAgentRunCheckpoint({
    userMessageId: "user",
    userMessage: "依頼",
    assistantMessageId,
    w0: {
      userCreatedAt: createdAt,
      assistantCreatedAt: createdAt,
      turn: {
        activeSceneId: null,
        effectiveSceneId: null,
        mentionedCodexIds: [],
        mentionedSceneIds: [],
        commandInstruction: null,
      },
      limits: { tokenBudget: 4000, maxToolCalls: 12, maxUserQuestions: 8 },
    },
  })!;
  let checkpoint = initial.checkpoint;
  let digest = initial.digest;
  let adoptedCalls: readonly string[] = [];
  const persist = (next: typeof initial) => {
    checkpoint = structuredClone(next.checkpoint);
    digest = bindAdoptedCreateDigest(next.digest, "run", adoptedCalls);
  };
  const ledger: AgentRunLedgerEntry[] = [];
  const interactions = new Map<
    string,
    ApprovalLedgerInput["interactionState"]
  >();
  const cut = (cut: AgentRunCheckpointCut) => {
    const next = buildAgentRunCutCheckpoint(
      checkpoint,
      buildAgentRunAdoptBatch(checkpoint, ledger),
      cut,
    );
    if (!next || typeof next === "string")
      throw new Error("cut を保存できません");
    persist(next);
  };
  cut({ kind: "injection", items: [], unrecorded: false });
  return {
    get checkpoint() {
      return checkpoint;
    },
    cut,
    interaction(id, state) {
      interactions.set(id, state);
    },
    commit(id) {
      const index = ledger.findIndex((row) => row.toolCallId === id);
      if (index < 0 || interactions.get(id) !== "approved")
        throw new Error("未承認");
      ledger[index] = {
        ...ledger[index],
        capabilityState: "consumed",
        executionState: "committed",
      };
    },
    response(
      executionId: string,
      toolUses: { id: string; name: string; input: Record<string, unknown> }[],
    ) {
      persist(
        buildAgentRunResponseCheckpoint(checkpoint, { executionId, toolUses })!,
      );
      for (const { id, name, input } of toolUses)
        ledger.push({
          executionId,
          toolCallId: id,
          name,
          canonicalArgs: input,
          chatMessageId: assistantMessageId,
          model: "model",
          argsDigest: agentToolInputDigest(name, input) ?? "read",
          mainOwnedProvenanceId: "",
          capabilityState: "not_issued",
          executionState: "pending",
        });
    },
    async resume(
      locale: keyof typeof AGENT_RUN_FIXED_TEXT_LOCALES,
      generation: number,
    ) {
      const scope = { projectId, chatSessionId: "s", runId: "run" };
      const settings = { provider: "openai", model: "model" };
      const binding = resolveAgentRunBinding(settings, settings)!;
      const pending = ledger.find(
        (row) => interactions.get(row.toolCallId) === "pending",
      );
      const view: RunView = {
        ...scope,
        turnId: "original",
        status: "interrupted",
        version: generation - 1,
        route: "legacy",
        ownedByCaller: true,
        originUserMessageId: "user",
        originAssistantMessageId: assistantMessageId,
        resumable: true,
        notResumableReason: null,
        interruptReason: "renderer_lost",
        resumeBlockDetail: null,
        finalizingTargetStatus: null,
        finalizingTargetReason: null,
        checkpointBytes: Buffer.byteLength(JSON.stringify(checkpoint)),
        checkpointStep: generation,
        ledgerEntryCount: ledger.length,
        waitingFor: pending ? "approval" : null,
        pendingId: pending?.toolCallId ?? null,
        pendingVersion: pending ? 1 : null,
      };
      const current = {
        view,
        activityAt: undefined,
        raw: { modelProviderId: binding.providerId, ...binding },
      };
      let adopted: typeof checkpoint | undefined;
      const ack: ResumeAck = { deadlineAt: performance.now() + 5000 };
      const port: Pick<
        Reader["port"],
        "claim" | "adoptResume" | "setResumeSendTargets" | "interruptClaim"
      > = {
        claim: async () => {
          view.status = pending ? "waiting_approval" : "running";
          view.version++;
          return { ...view };
        },
        adoptResume: (input, _fingerprint, saved) => {
          adopted = saved.value;
          adoptedCalls = saved.adoptedCreateIds ?? [];
          ack.approval = input.approval;
        },
        setResumeSendTargets(runId, targets, binding) {
          if (
            !adopted ||
            runId !== scope.runId ||
            binding !== "workspace" ||
            !targets.updateTargetIds.length
          )
            throw new Error("再開の送信対象が一致しません");
        },
        interruptClaim: async () => {},
      };
      const reader = {
        binding: "workspace",
        check: () => {},
        context: { callerIdentity: { senderId: 1 } },
        port,
        read: async (start: () => Promise<string>) => JSON.parse(await start()),
        readView: async () => current,
        native: async (method: string) => {
          if (method === "agentRunReadTurnPersistence")
            return {
              userMessageComplete: false,
              assistantMessageComplete: false,
              assistantContentPresent: false,
            };
          if (method === "agentRunReadResumeState")
            return {
              ...view,
              checkpoint,
              ledger,
              checkpointDigest: digest,
            };
          if (method === "agentRunGetPendingApproval" && pending)
            return {
              interactionId: pending.toolCallId,
              interactionVersion: 1,
              executionId: pending.executionId,
              toolCallId: pending.toolCallId,
              toolName: pending.name,
              argsDigest: pending.argsDigest,
              targetBasis: null,
            };
          throw new Error(method);
        },
      } as unknown as Reader;
      const backend = {
        agentRunReadInteractions: async () =>
          JSON.stringify(
            [...interactions].map(([id, state]) => ({
              interactionId: id,
              toolCallId: id,
              kind: "approval",
              status: state === "pending" ? "pending" : "resolved",
              version: 1,
              resolution: state === "pending" ? null : state,
            })),
          ),
        getLicenseState: async () =>
          JSON.stringify({ licensingEnabled: false, status: "licensed" }),
        getAiSettings: async () => JSON.stringify(settings),
        dbExecute: async (sql: string, params: unknown[]) => {
          if (sql.includes("SELECT ai_policy"))
            return '{"rows":[{"ai_policy":null}]}';
          if (sql.includes("FROM codex_entries"))
            return JSON.stringify({
              rows: params.slice(1).map((id) => ({
                id,
                version: 1,
                context_mode: "mentioned",
                summary_present: null,
              })),
            });
          if (
            sql.includes("FROM codex_entry_phases") ||
            sql.includes("FROM tree_nodes")
          )
            return '{"rows":[]}';
          if (sql.includes("phase_resolution_mode"))
            return '{"rows":[{"phase_resolution_mode":"reading"}]}';
          throw new Error("想定外の読み取り");
        },
      };
      if ((await readBatchResumeStatus(reader, scope, view, backend)) !== true)
        throw new Error("候補なし");
      const request = {
        ...scope,
        ...settings,
        expectedWorkspacePath: "/work",
        expectedVersion: view.version,
        operationId: `op-${generation}`,
        requestId: `request-${generation}`,
        fixedTexts: AGENT_RUN_FIXED_TEXT_LOCALES[locale],
      };
      const result = await claimBatchResume({
        request,
        reader,
        current,
        claim: request,
        adoption: { ...request, senderId: 1 },
        check: reader.check,
        fingerprint: canonicalJson(request),
        gate: undefined,
        deps: {
          backend,
          secrets: { resolveApiKeyForRequest: () => "fixture" },
          capabilities: new Map(),
        },
      });
      if (result.status !== "claimed" || !result.bundle.batch)
        throw new Error(result.status);
      const recorded = await recordResumeAck({
        ack,
        runId: scope.runId,
        canAcknowledge: () => !!adopted,
        enqueue: (work) => work(),
        registerExecution: () => {},
        openApproval: async () => ({ kind: "opened" }),
        closeApproval: () => {},
        interrupt: async () => {},
        persist: async () => {
          persist({
            checkpoint: adopted!,
            digest: sha256Hex(canonicalJson(adopted)),
          });
          return true;
        },
      });
      if (!recorded || checkpoint.injection?.awaiting !== generation)
        throw new Error("ACK 未保存");
      cut({ kind: "injection", items: [], unrecorded: false, generation });
      return result.bundle.batch;
    },
  };
};
