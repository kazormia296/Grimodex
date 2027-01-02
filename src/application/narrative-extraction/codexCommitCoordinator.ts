import type {
  CodexDomainOperationV1,
  CommitMap,
} from "@/features/codex/extraction/compiler";
import {
  emptyCommitMap,
  registerCreatedBinding,
  registerExistingBinding,
} from "@/features/codex/extraction/compiler";
import { compileSetCodexBaseDetailOperation } from "@/features/codex/extraction/detailCompiler";
import { scheduleMentionBackfill } from "@/features/codex/mentionBackfill";
import {
  compileCreateCodexPhaseOperation,
  compilePatchCodexPhaseOperation,
} from "@/features/codex/extraction/phaseCompiler";
import type { BindCodexPhaseProposal } from "@/features/narrative-extraction/proposals/bindCodexPhaseProposal";
import type { SetCodexBaseDetailProposal } from "@/features/narrative-extraction/proposals/setCodexBaseDetailProposal";
import type { PhaseDetailWrite } from "@/features/codex/details/semanticBindingTypes";

import type {
  ApplyCommitPayload,
  ApplyCommitResult,
  CommitApplicationRef,
  CommitOperation,
  EntityBindingSeed,
  GetCommitStatusResult,
  PrepareCommitPayload,
  PrepareCommitResult,
  UndoCommitPayload,
} from "./nativeApi";
import {
  narrativeExtractionApplyCommit,
  narrativeExtractionGetCommitStatus,
  narrativeExtractionPrepareCommit,
  narrativeExtractionRedoCommit,
  narrativeExtractionUndoCommit,
} from "./nativeApi";
import { computePlanDigest } from "./commitCoordinator";

export interface CommitCodexOperationsInput {
  readonly projectId: string;
  readonly runId: string;
  readonly proposalSetId: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly surface?: string;
  readonly operations: readonly {
    readonly operation: CodexDomainOperationV1;
    readonly proposalId: string;
    readonly revisionId: string;
  }[];
  /** Existing-only bindings (no domain write) used by Relation/Phase/Detail compile / CommitMap. */
  readonly existingBindings?: readonly EntityBindingSeed[];
}

export interface CompilePhaseDetailOpsAfterEntitiesInput {
  readonly commitMap: CommitMap;
  readonly phaseProposals?: readonly {
    readonly proposal: BindCodexPhaseProposal;
    readonly proposalId: string;
    readonly revisionId: string;
    readonly existingOverrides?: readonly {
      readonly definitionId: string;
      readonly value: string | null;
    }[];
  }[];
  readonly baseDetailProposals?: readonly {
    readonly proposal: SetCodexBaseDetailProposal;
    readonly proposalId: string;
    readonly revisionId: string;
    readonly existingVersion?: number;
    readonly detailValueId?: string;
  }[];
  readonly resolveDefinitionId: (definitionRef: string) => string;
  readonly encodeBaseValue: (
    value: SetCodexBaseDetailProposal["payload"]["value"],
  ) => string | null;
  readonly encodePhaseWrite: (
    definitionId: string,
    write: PhaseDetailWrite,
  ) => string | null | undefined;
  readonly resolveAnchorNodeId?: (documentRef: string) => string | null;
}

/**
 * After entity bindings are registered in CommitMap, compile Phase / Base Detail
 * ops so entryId resolution uses created or existing bindings.
 */
export function compilePhaseAndDetailOpsAfterEntities(
  input: CompilePhaseDetailOpsAfterEntitiesInput,
): {
  readonly operation: CodexDomainOperationV1;
  readonly proposalId: string;
  readonly revisionId: string;
}[] {
  const out: {
    operation: CodexDomainOperationV1;
    proposalId: string;
    revisionId: string;
  }[] = [];

  for (const item of input.baseDetailProposals ?? []) {
    out.push({
      proposalId: item.proposalId,
      revisionId: item.revisionId,
      operation: compileSetCodexBaseDetailOperation({
        proposal: item.proposal,
        commitMap: input.commitMap,
        resolveDefinitionId: input.resolveDefinitionId,
        encodeValue: input.encodeBaseValue,
        existingVersion: item.existingVersion,
        detailValueId: item.detailValueId,
      }),
    });
  }

  for (const item of input.phaseProposals ?? []) {
    const binding = item.proposal.payload.binding;
    if (binding.kind === "create-new") {
      out.push({
        proposalId: item.proposalId,
        revisionId: item.revisionId,
        operation: compileCreateCodexPhaseOperation({
          proposal: item.proposal,
          commitMap: input.commitMap,
          resolveDefinitionId: input.resolveDefinitionId,
          encodeWrite: input.encodePhaseWrite,
          resolveAnchorNodeId: input.resolveAnchorNodeId,
        }),
      });
    } else if (binding.kind === "bind-existing") {
      out.push({
        proposalId: item.proposalId,
        revisionId: item.revisionId,
        operation: compilePatchCodexPhaseOperation({
          proposal: item.proposal,
          phaseId: binding.phaseRef,
          baseVersion: binding.expectedVersion,
          existingOverrides: item.existingOverrides ?? [],
          resolveDefinitionId: input.resolveDefinitionId,
          encodeWrite: input.encodePhaseWrite,
        }),
      });
    }
  }

  return out;
}

function toEntityBindingSeeds(commitMap: CommitMap): EntityBindingSeed[] {
  return Object.values(commitMap.entityBindings).map((binding) => ({
    narrativeEntityId: binding.narrativeEntityId,
    codexEntryId: binding.codexEntryId,
    source: binding.source,
  }));
}

function buildCommitMap(input: CommitCodexOperationsInput): CommitMap {
  let commitMap = emptyCommitMap();
  for (const seed of input.existingBindings ?? []) {
    commitMap = registerExistingBinding(
      commitMap,
      seed.narrativeEntityId,
      seed.codexEntryId,
    );
  }
  for (const item of input.operations) {
    if (item.operation.kind === "codex.entry.create") {
      commitMap = registerCreatedBinding(
        commitMap,
        item.operation.payload.narrativeEntityId,
        item.operation.payload.entryId,
      );
    } else if (item.operation.kind === "codex.entry.patch") {
      commitMap = registerExistingBinding(
        commitMap,
        item.operation.payload.narrativeEntityId,
        item.operation.payload.entryId,
      );
    } else if (item.operation.kind === "codex.entity.bind-existing") {
      commitMap = registerExistingBinding(
        commitMap,
        item.operation.payload.narrativeEntityId,
        item.operation.payload.entryId,
      );
    }
  }
  return commitMap;
}

function toPrepareWire(
  input: CommitCodexOperationsInput,
  planDigest: string,
): PrepareCommitPayload {
  const operations: CommitOperation[] = input.operations.map((item) => ({
    kind: item.operation.kind,
    payload: item.operation.payload as unknown as Record<string, unknown>,
    proposalId: item.proposalId,
    revisionId: item.revisionId,
  }));
  const applications: CommitApplicationRef[] = input.operations.map((item) => ({
    proposalId: item.proposalId,
    revisionId: item.revisionId,
  }));
  const commitMap = buildCommitMap(input);
  return {
    projectId: input.projectId,
    runId: input.runId,
    proposalSetId: input.proposalSetId,
    requestId: input.requestId,
    planDigest,
    sessionId: input.sessionId,
    surface: input.surface,
    operations,
    applications,
    expectedTailOrdinal: null,
    entityBindings: toEntityBindingSeeds(commitMap).filter(
      (seed) => seed.source === "existing",
    ),
  };
}

function toApplyWire(
  input: CommitCodexOperationsInput,
  prepared: Pick<PrepareCommitResult, "preparedCommitId" | "version">,
): ApplyCommitPayload {
  return {
    projectId: input.projectId,
    preparedCommitId: prepared.preparedCommitId,
    requestId: input.requestId,
    sessionId: input.sessionId,
    expectedVersion: prepared.version,
  };
}

function toWireOperations(
  input: CommitCodexOperationsInput,
): CommitOperation[] {
  return input.operations.map((item) => ({
    kind: item.operation.kind,
    payload: item.operation.payload as unknown as Record<string, unknown>,
    proposalId: item.proposalId,
    revisionId: item.revisionId,
  }));
}

async function resolvePlanDigest(
  input: CommitCodexOperationsInput,
): Promise<{ readonly planDigest: string; readonly commitMap: CommitMap }> {
  const commitMap = buildCommitMap(input);
  const planDigest = await computePlanDigest(
    toWireOperations(input),
    null,
    toEntityBindingSeeds(commitMap),
  );
  return { planDigest, commitMap };
}

function receiptFromStatus(
  status: GetCommitStatusResult,
  planDigest: string,
): ApplyCommitResult {
  if (status.receipt) {
    return {
      ...status.receipt,
      status: status.status ?? status.receipt.status,
      idempotentReplay: true,
    };
  }
  return {
    commitId: status.commitId ?? "",
    requestId: status.requestId ?? "",
    planDigest: status.planDigest ?? planDigest,
    status: status.status ?? "applied",
    idempotentReplay: true,
  };
}

export async function prepareCodexCommit(
  input: CommitCodexOperationsInput,
): Promise<PrepareCommitResult & { planDigest: string; commitMap: CommitMap }> {
  const { planDigest, commitMap } = await resolvePlanDigest(input);
  const prepared = await narrativeExtractionPrepareCommit(
    toPrepareWire(input, planDigest),
  );
  return { ...prepared, planDigest: prepared.planDigest, commitMap };
}

export async function applyCodexCommit(
  input: CommitCodexOperationsInput,
  prepared: Pick<PrepareCommitResult, "preparedCommitId" | "version">,
): Promise<ApplyCommitResult> {
  const applied = await narrativeExtractionApplyCommit(
    toApplyWire(input, prepared),
  );
  // 確定・取り消し・やり直しは、項目の作成と別名の追加を含み得る。
  scheduleMentionBackfill(input.projectId);
  return applied;
}

/** `isCurrent` が false になったので、その先の書き込みを送らなかった。 */
export class CodexCommitScopeChangedError extends Error {}

/**
 * Idempotent prepare→apply for Codex commits.
 * Status is checked BEFORE prepare so a lost apply response can replay via
 * Native receipt without hitting NEX_PROPOSAL_ALREADY_APPLIED in prepare.
 */
export async function prepareAndApplyCodexCommit(
  input: CommitCodexOperationsInput,
  options?: {
    /** prepare と apply を送る直前（間の待ちの後）に見る。 */
    readonly isCurrent?: () => boolean;
  },
): Promise<{
  readonly prepared: PrepareCommitResult;
  readonly applied: ApplyCommitResult;
  readonly status: GetCommitStatusResult;
  readonly commitMap: CommitMap;
}> {
  const assertCurrent = () => {
    if (options?.isCurrent && !options.isCurrent()) {
      throw new CodexCommitScopeChangedError();
    }
  };
  const { planDigest, commitMap } = await resolvePlanDigest(input);

  const existing = await narrativeExtractionGetCommitStatus({
    projectId: input.projectId,
    requestId: input.requestId,
  });

  if (existing.found) {
    if (existing.planDigest != null && existing.planDigest !== planDigest) {
      throw new Error(
        "NEX_COMMIT_IDEMPOTENCY_CONFLICT: request id reused with different planDigest",
      );
    }
    const commitStatus = existing.status ?? "unknown";
    if (
      commitStatus === "applied" ||
      commitStatus === "redone" ||
      commitStatus === "undone"
    ) {
      // 書けた後に応答を受け取れなかった回の分も、ここで補う。
      scheduleMentionBackfill(input.projectId);
      const applied = receiptFromStatus(existing, planDigest);
      return {
        prepared: {
          ok: true,
          preparedCommitId: existing.commitId ?? "",
          requestId: input.requestId,
          planDigest,
          operationCount: input.operations.length,
        },
        applied,
        status: existing,
        commitMap,
      };
    }
    if (commitStatus === "prepared") {
      assertCurrent();
      const applied = await applyCodexCommit(input, {
        preparedCommitId: existing.commitId ?? "",
        version: existing.version,
      });
      return {
        prepared: {
          ok: true,
          preparedCommitId: existing.commitId ?? "",
          requestId: input.requestId,
          planDigest: existing.planDigest ?? planDigest,
          operationCount: input.operations.length,
          status: "prepared",
          version: existing.version,
        },
        applied,
        status: await narrativeExtractionGetCommitStatus({
          projectId: input.projectId,
          requestId: input.requestId,
        }),
        commitMap,
      };
    }
    if (commitStatus === "failed") {
      throw new Error(
        existing.errorMessage ??
          `NEX_COMMIT_FAILED: request '${input.requestId}' previously failed`,
      );
    }
    if (commitStatus === "pending") {
      throw new Error(
        `NEX_COMMIT_PENDING: request '${input.requestId}' is still pending`,
      );
    }
  }

  assertCurrent();
  const prepared = await narrativeExtractionPrepareCommit(
    toPrepareWire(input, planDigest),
  );
  assertCurrent();
  const applied = await applyCodexCommit(input, prepared);
  const status = await narrativeExtractionGetCommitStatus({
    projectId: input.projectId,
    requestId: input.requestId,
  });
  return {
    prepared,
    applied,
    status,
    commitMap,
  };
}

export async function undoCodexCommit(
  payload: UndoCommitPayload,
): Promise<ApplyCommitResult> {
  const applied = await narrativeExtractionUndoCommit(payload);
  scheduleMentionBackfill(payload.projectId);
  return applied;
}

export async function redoCodexCommit(
  payload: UndoCommitPayload,
): Promise<ApplyCommitResult> {
  const applied = await narrativeExtractionRedoCommit(payload);
  scheduleMentionBackfill(payload.projectId);
  return applied;
}
