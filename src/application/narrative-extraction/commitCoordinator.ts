import type { CreateChronicleEventOperationV1 } from "@/features/chronicle/extraction/compiler";

import type {
  ApplyCommitPayload,
  ApplyCommitResult,
  CommitApplicationRef,
  CommitOperation,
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

export interface CommitChronicleOperationsInput {
  readonly projectId: string;
  readonly runId: string;
  readonly proposalSetId: string;
  readonly requestId: string;
  readonly sessionId: string;
  readonly surface?: string;
  readonly operations: readonly {
    readonly operation: CreateChronicleEventOperationV1;
    readonly proposalId: string;
    readonly revisionId: string;
  }[];
  readonly expectedTailOrdinal?: string | null;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => left.localeCompare(right),
    );
    return Object.fromEntries(
      entries.map(([key, child]) => [key, canonicalize(child)]),
    );
  }
  return value;
}

export async function computePlanDigest(
  operations: readonly CommitOperation[],
  expectedTailOrdinal: string | null | undefined,
  entityBindings?:
    | readonly {
        narrativeEntityId: string;
        codexEntryId: string;
        source?: string;
      }[]
    | null,
): Promise<string> {
  const bindings = [...(entityBindings ?? [])].sort((left, right) =>
    left.narrativeEntityId.localeCompare(right.narrativeEntityId),
  );
  const plan = canonicalize({
    expectedTailOrdinal: expectedTailOrdinal ?? null,
    operations,
    // Omit empty bindings so digests stay compatible with pre-binding Chronicle plans.
    ...(bindings.length > 0 ? { entityBindings: bindings } : {}),
  });
  return sha256Hex(JSON.stringify(plan));
}

function toPrepareWire(
  input: CommitChronicleOperationsInput,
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
    expectedTailOrdinal: input.expectedTailOrdinal ?? null,
  };
}

function toApplyWire(
  input: CommitChronicleOperationsInput,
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

export async function prepareChronicleCommit(
  input: CommitChronicleOperationsInput,
): Promise<PrepareCommitResult & { planDigest: string }> {
  const operations: CommitOperation[] = input.operations.map((item) => ({
    kind: item.operation.kind,
    payload: item.operation.payload as unknown as Record<string, unknown>,
    proposalId: item.proposalId,
    revisionId: item.revisionId,
  }));
  const planDigest = await computePlanDigest(
    operations,
    input.expectedTailOrdinal,
  );
  const prepared = await narrativeExtractionPrepareCommit(
    toPrepareWire(input, planDigest),
  );
  return { ...prepared, planDigest: prepared.planDigest };
}

export async function applyChronicleCommit(
  input: CommitChronicleOperationsInput,
  prepared: Pick<PrepareCommitResult, "preparedCommitId" | "version">,
): Promise<ApplyCommitResult> {
  return narrativeExtractionApplyCommit(toApplyWire(input, prepared));
}

export async function prepareAndApplyChronicleCommit(
  input: CommitChronicleOperationsInput,
): Promise<{
  readonly prepared: PrepareCommitResult;
  readonly applied: ApplyCommitResult;
  readonly status: GetCommitStatusResult;
}> {
  const prepared = await prepareChronicleCommit(input);
  const applied = await applyChronicleCommit(input, prepared);
  const status = await narrativeExtractionGetCommitStatus({
    projectId: input.projectId,
    requestId: input.requestId,
  });
  return { prepared, applied, status };
}

// 筋と印は承認した版からネイティブ側で組み立てる。画面から命令を渡さない。
export async function applyPlotCandidate(
  source: Pick<PrepareCommitPayload, "projectId" | "runId" | "proposalSetId">,
  application: CommitApplicationRef,
  current: () => boolean,
) {
  const requestId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const prepared = await narrativeExtractionPrepareCommit({
    ...source,
    sessionId,
    requestId,
    operations: [],
    applications: [application],
    planDigest: "",
  });
  if (
    !current() ||
    !prepared.ok ||
    prepared.requestId !== requestId ||
    prepared.operationCount !== 1 ||
    !prepared.preparedCommitId ||
    prepared.version === undefined
  )
    throw new Error("NEX_D4_REVIEW_INCOMPLETE");
  const { projectId } = source;
  const applied = await narrativeExtractionApplyCommit({
    projectId,
    sessionId,
    requestId,
    preparedCommitId: prepared.preparedCommitId,
    expectedVersion: prepared.version,
  });
  if (
    applied.status !== "applied" ||
    applied.commitId !== prepared.preparedCommitId
  )
    throw new Error("NEX_D4_REVIEW_INCOMPLETE");
  // 再開した別の版や別の取り込みを対象にしない。
  const commitId = applied.commitId;
  const undoRequestId = crypto.randomUUID();
  return {
    async undo() {
      if (!current()) throw new Error("NEX_D4_REVIEW_INCOMPLETE");
      const result = await narrativeExtractionUndoCommit({
        projectId,
        sessionId,
        commitId,
        requestId: undoRequestId,
      });
      if (result.commitId !== commitId || result.status !== "undone")
        throw new Error("NEX_D4_REVIEW_INCOMPLETE");
    },
  };
}

export async function undoChronicleCommit(
  payload: UndoCommitPayload,
): Promise<ApplyCommitResult> {
  return narrativeExtractionUndoCommit(payload);
}

export async function redoChronicleCommit(
  payload: UndoCommitPayload,
): Promise<ApplyCommitResult> {
  return narrativeExtractionRedoCommit(payload);
}
