import { resolveResumeAnchor } from "../shared/agentRunResumeAnchor.js";
import { parseAgentRunStartW0 } from "../shared/agentRunLifecycleWire.js";
import {
  AGENT_RUN_LEDGER_MAX_BYTES,
  deriveCheckpointByteCap,
} from "../shared/agentRunLimits.js";
import {
  AGENT_RUN_FIXED_TEXT_KEYS,
  FIXED_TEXT_MAX_BYTES,
  isAgentRunReadRecord,
  isAgentRunResumeBatch,
  type AgentRunFixedTexts,
  type AgentRunResumeRequests,
} from "../shared/agentRunResumeWire.js";
import type { NapiBackendLike } from "../shared/ipcContract.js";
import {
  bindAdoptedCreateDigest,
  fixedCreateCallIds,
} from "./agentRunAdoptedCreateDigest.js";
import { readAgentRunInteractionStates } from "./agentRunInteractions.js";
import {
  readInterruptedOrigin,
  readPersistence,
  timedRunReader,
  unavailable,
  type Reader,
  type RunView,
} from "./agentRunInterrupted.js";
import { parseAgentRunLedger } from "./agentRunLedgerRead.js";
import { buildAdoptedBatchCheckpoint } from "./agentRunResumeAdopted.js";
import type {
  assembleBatchResume,
  ResumeSendTargets,
} from "./agentRunResumeAssemble.js";
import type { readResumeCurrent } from "./agentRunResumeNow.js";
import {
  matchFixedTextLocale,
  toBatchFixedTexts,
} from "./agentRunResumeFixedTexts.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

type Request = Pick<
  AgentRunResumeRequests["agent_run_resume"],
  "projectId" | "chatSessionId" | "runId" | "fixedTexts"
>;
type Backend = Pick<NapiBackendLike, "dbExecute" | "agentRunReadInteractions">;
type Checkpoint = Parameters<typeof assembleBatchResume>[1]["checkpoint"];

function stop(
  reason:
    | "missing_fixed_texts"
    | "invalid_fixed_texts"
    | "waiting"
    | "pending"
    | "ineligible_view"
    | "assistant_persisted"
    | "unsupported_checkpoint"
    | "invalid_adopted_checkpoint"
    | "records_incomplete",
) {
  return { kind: "stop" as const, reason, markHidden: false };
}

export async function readBatchResumeCandidate(
  reader: Reader,
  request: Request,
  view: RunView,
  backend: Backend,
) {
  if (!request.fixedTexts) return stop("missing_fixed_texts");
  const texts = matchFixedTextLocale(request.fixedTexts);
  if (!texts) return stop("invalid_fixed_texts");
  return readCandidate(reader, request, view, backend, texts);
}

// 照会専用。上限長で batch と採用 checkpoint の両方を測り、その中身は返さない。
const estimateText = "x".repeat(FIXED_TEXT_MAX_BYTES);
const estimateTexts = Object.fromEntries(
  AGENT_RUN_FIXED_TEXT_KEYS.map((key) => [key, estimateText]),
) as AgentRunFixedTexts;

export async function readBatchResumeStatus(
  reader: Reader,
  scope: Omit<Request, "fixedTexts" | "runId">,
  view: RunView,
  backend: Backend,
): Promise<boolean | "injection_awaiting"> {
  const result = await readBatchResumeBeforeClaim(view, () =>
    readCandidate(
      reader,
      { ...scope, runId: view.runId },
      view,
      backend,
      estimateTexts,
    ),
  );
  if (result.kind === "stop" && result.reason === "injection_awaiting")
    return result.reason;
  return result.kind === "candidate";
}

function currentDeps(
  reader: Pick<Reader, "read" | "check">,
  backend: Pick<Backend, "dbExecute">,
  identity: unknown,
): Parameters<typeof readResumeCurrent>[0] {
  return {
    identity,
    dbExecute: (...args) => reader.read(() => backend.dbExecute(...args)),
    read: async (start) => {
      reader.check();
      try {
        return await start();
      } finally {
        reader.check();
      }
    },
  };
}

async function readCurrent(
  reader: Pick<Reader, "read" | "check">,
  backend: Pick<Backend, "dbExecute">,
  identity: unknown,
  input: Parameters<typeof readResumeCurrent>[1],
) {
  return (await import("./agentRunResumeNow.js")).readResumeCurrent(
    currentDeps(reader, backend, identity),
    input,
  );
}

export async function recheckResumeSend(
  backend: Pick<Backend, "dbExecute">,
  identity: unknown,
  checkCurrent: () => void,
  projectId: string,
  runId: string,
  targets: ResumeSendTargets,
) {
  const reader = timedRunReader(checkCurrent);
  const { judgeResumeSnapshot, resumeBasis } =
    await import("./agentRunResumeAssemble.js");
  const { readResumeCurrent, readResumeStamp } =
    await import("./agentRunResumeNow.js");
  const { reads, stripped, treeTargets } = targets;
  const deps = currentDeps(reader, backend, identity);
  const input = {
    projectId,
    runId,
    exposure: targets,
    treeTargets,
    basis: [
      ...resumeBasis(reads),
      ...Array.from(targets.injectedDefinitionIds, (sourceId) => ({
        sourceKind: "codex_detail_definition",
        sourceId,
      })),
    ],
  };
  const seen = new Set<string>();
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = await readResumeStamp(deps, input, "before");
    const snapshot = await readResumeCurrent(deps, input);
    const after = await readResumeStamp(deps, input, "after");
    for (const id of before.ids) seen.add(id);
    for (const id of after.ids) seen.add(id);
    reader.check();
    if (canonicalJson(before) !== canonicalJson(after)) continue;
    const result = judgeResumeSnapshot(
      targets,
      snapshot,
      treeTargets,
      reads,
      targets.entriesWithLaterOutput,
    );
    if (result.kind === "blocked_hidden") return result.kind;
    // after.ids は重複のない seen の部分集合。全試行で見た行が残っていることを確かめる。
    if (seen.size !== after.ids.length) return "unverifiable";
    if (result.kind !== "strip" && result.kind !== "continue")
      return result.kind;
    if (snapshot.kind !== "ok") return "unverifiable";
    for (const id of targets.injectedEntryIds) {
      if (!snapshot.injectedEntryIds?.has(id)) return "unverifiable";
    }
    for (const id of targets.injectedDefinitionIds) {
      if (!snapshot.current.get(`codex_detail_definition:${id}`))
        return "unverifiable";
    }
    if (reads.some((read) => read.unknownSource)) return "unverifiable";
    if (
      result.kind === "strip" &&
      !result.toolCallIds.every((id) => stripped.has(id))
    )
      return "strip";
    return "continue";
  }
  return "unverifiable";
}

async function readCandidate(
  reader: Reader,
  request: Omit<Request, "fixedTexts">,
  view: RunView,
  backend: Backend,
  texts: AgentRunFixedTexts,
) {
  // 状態は view の run、承認の状態は要求の run から読むので、食い違いは読まずに拒む。
  if (view.runId !== request.runId) return unavailable();
  if (
    !view.resumable ||
    view.route !== "legacy" ||
    view.checkpointStep < 1 ||
    view.finalizingTargetStatus !== null ||
    view.ledgerEntryCount <= 0 ||
    (view.waitingFor !== null && view.waitingFor !== "approval")
  )
    return stop("ineligible_view");

  const saved = await readPersistence(reader, request, view);
  // 満了・再開中の部分保存は batch_resume で続けられる（DR-A3R-26）。
  if (saved.assistantMessageComplete) return stop("assistant_persisted");
  const state = await readInterruptedOrigin(reader, view);
  if (!state.checkpoint) return unavailable();
  const { origin, checkpoint, digest } = state;
  if (
    (checkpoint.phase !== "awaiting_response" &&
      checkpoint.phase !== "batch" &&
      checkpoint.phase !== "approval") ||
    checkpoint.question !== null
  )
    return stop("unsupported_checkpoint");

  const w0 = parseAgentRunStartW0({
    userCreatedAt: origin.user.createdAt,
    assistantCreatedAt: origin.assistant.createdAt,
    turn: checkpoint.turn,
    limits: checkpoint.limits,
  });
  if (!w0) return unavailable();
  const ledger = parseAgentRunLedger(state.ledger);
  if (!ledger) return unavailable();

  // 固定文の形だけでは出所が分からない。採用行があれば run とその call も digest に照合する。
  const verifiedCheckpoint = checkpoint as Checkpoint;
  const calls = fixedCreateCallIds(verifiedCheckpoint, ledger);
  const plainDigest = sha256Hex(canonicalJson(checkpoint));
  if (bindAdoptedCreateDigest(plainDigest, request.runId, calls) !== digest) {
    if (calls.length && plainDigest === digest)
      return stop("records_incomplete");
    return unavailable();
  }
  let anchor = resolveResumeAnchor(w0.turn);
  if (!anchor) {
    const result = await reader.read(() =>
      backend.dbExecute(
        "SELECT node_id, codex_anchor_id, snippet_anchor_id FROM chat_sessions WHERE id = ? AND project_id = ?",
        [request.chatSessionId, request.projectId],
        "all",
        JSON.stringify(reader.context.callerIdentity),
      ),
    );
    if (
      !isAgentRunReadRecord(result) ||
      !Array.isArray(result.rows) ||
      result.rows.length !== 1
    )
      return unavailable();
    const row: unknown = result.rows[0];
    if (!isAgentRunReadRecord(row)) return unavailable();
    anchor = resolveResumeAnchor(w0.turn, {
      nodeId: row.node_id,
      codexAnchorId: row.codex_anchor_id,
      snippetAnchorId: row.snippet_anchor_id,
    });
    if (!anchor) return unavailable();
  }
  let interactionStateOf:
    | Awaited<ReturnType<typeof readAgentRunInteractionStates>>
    | undefined;
  // 組み立てと現在値の読み口は、読み取り道具の依存（Temporal など）を持つ。起動時の
  // main に含めないよう、使う時に読み込む（mastraTurnOwner.bundle.test.ts の守り）。
  const { assembleBatchResume: assemble } =
    await import("./agentRunResumeAssemble.js");
  const assembled = await assemble(
    {
      readCurrent: (input) =>
        readCurrent(reader, backend, reader.context.callerIdentity, input),
      readInteractionStates: async () =>
        (interactionStateOf = await readAgentRunInteractionStates(
          {
            agentRunReadInteractions: async (scope) =>
              JSON.stringify(
                await reader.read(() => {
                  if (!backend.agentRunReadInteractions) return unavailable();
                  return backend.agentRunReadInteractions(scope);
                }),
              ),
          },
          request,
        )),
    },
    {
      projectId: request.projectId,
      checkpoint: verifiedCheckpoint,
      anchor,
      adoptedCreateIds: new Set(calls),
      ledger,
      fixedTexts: toBatchFixedTexts(texts),
      maxBytes:
        deriveCheckpointByteCap(w0.limits.tokenBudget) +
        AGENT_RUN_LEDGER_MAX_BYTES,
    },
  );
  if (assembled.kind === "stop") return assembled;
  // claim の前に main で形を確かめる（DR-A3R-13 の 3）。
  if (!isAgentRunResumeBatch(assembled.batch)) return unavailable();
  // 承認の決着は書込みの実行順が来てから。それより前の子送信は waiting_approval では許されない。
  const last = assembled.batch.turns.at(-1);
  if (view.waitingFor === "approval" && last) {
    const done = new Set(last.results.map(({ toolUseId }) => toolUseId));
    for (const { id, name } of last.toolUses) {
      if (id === assembled.reissueCardToolCallId) break;
      if (name === "run_research" && !done.has(id)) return stop("pending");
    }
  }
  const adopted = buildAdoptedBatchCheckpoint(
    verifiedCheckpoint,
    assembled.batch,
    assembled.emptyExposureToolCallIds,
  );
  if (!adopted) return stop("invalid_adopted_checkpoint");
  if (!interactionStateOf) return unavailable();
  const states = interactionStateOf;
  return {
    kind: "candidate" as const,
    adopted,
    ledger,
    step: view.checkpointStep,
    // execute と reissue_card はどちらも batch に結果を残さないので、承認の状態は別に持つ。
    interactionStates: ledger.map(({ toolCallId }) => states(toolCallId)),
    pending: [view.pendingId, view.pendingVersion] as const,
    digest,
    batch: assembled.batch,
    sendTargets: assembled.sendTargets,
    adoptedCreateIds: assembled.adoptedCreateIds,
    hasReissueCard: assembled.hasReissueCard,
    reissueCardToolCallId: assembled.reissueCardToolCallId,
    strippedToolCallIds: assembled.strippedToolCallIds,
  };
}

export type BatchResumeCandidate = Extract<
  Awaited<ReturnType<typeof readBatchResumeCandidate>>,
  { kind: "candidate" }
>;

export async function readBatchResumeBeforeClaim(
  view: RunView,
  readCandidate: () => ReturnType<typeof readBatchResumeCandidate>,
) {
  if (view.waitingFor !== null && view.waitingFor !== "approval")
    return stop("waiting");
  const result = await readCandidate();
  if (result.kind !== "candidate") return result;
  const [id, version] = result.pending;
  const matches =
    view.waitingFor === "approval"
      ? result.hasReissueCard &&
        result.reissueCardToolCallId !== null &&
        id !== null &&
        version !== null
      : id === null && version === null;
  return matches ? result : stop("pending");
}

export function isSameBatchCandidate(
  a: BatchResumeCandidate,
  b: BatchResumeCandidate,
): boolean {
  const aStrips = new Set(a.strippedToolCallIds);
  const bStrips = new Set(b.strippedToolCallIds);
  return (
    a.step === b.step &&
    a.digest === b.digest &&
    a.hasReissueCard === b.hasReissueCard &&
    a.reissueCardToolCallId === b.reissueCardToolCallId &&
    canonicalJson(a.batch) === canonicalJson(b.batch) &&
    canonicalJson(a.adopted) === canonicalJson(b.adopted) &&
    canonicalJson(a.adoptedCreateIds) === canonicalJson(b.adoptedCreateIds) &&
    canonicalJson(a.ledger) === canonicalJson(b.ledger) &&
    canonicalJson(a.interactionStates) === canonicalJson(b.interactionStates) &&
    canonicalJson(a.pending) === canonicalJson(b.pending) &&
    aStrips.size === bStrips.size &&
    [...aStrips].every((id) => bStrips.has(id))
  );
}
