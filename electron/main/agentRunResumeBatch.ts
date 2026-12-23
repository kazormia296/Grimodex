import type { AgentRunCheckpointCut } from "../shared/agentRunCheckpointWire.js";
import { readRequiredFields } from "../shared/agentRunLifecycleWire.js";
import { AGENT_RUN_START_LIMIT_CEILINGS } from "../shared/agentRunLimits.js";
import type { ResumeJudgement } from "../shared/agentRunResumeJudge.js";
import { isAgentRunReadRecord } from "../shared/agentRunResumeWire.js";
import { AGENT_RUN_TOOL_EXPOSURE } from "../shared/agentRunToolExposure.js";
import {
  isAlreadyExecuted,
  isCodexEntryWrite,
  isCommittedWrite,
} from "./agentRunAdoptedCreateDigest.js";
import { agentAuthorityRequestId } from "./agentAuthorityRequestId.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import type { ApprovalLedgerAction } from "./agentRunReconcileApproval.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";

type SavedResult = Omit<
  Extract<AgentRunCheckpointCut, { kind: "tool_result" }>,
  "kind"
>;
// renderer は判定しない（main が済ませた）ので、basis と露出は renderer に渡さない。
type BatchResult = Omit<SavedResult, "basis" | "exposure">;
export type FixedResultKey =
  | Extract<ApprovalLedgerAction, `fixed_${string}`>
  | "stripped";
type Checkpoint = Pick<
  AgentRunCheckpointV1,
  "conversation" | "counters" | "limits"
> & { phase: AgentRunCheckpointV1["phase"] | "approval" };

export interface AgentRunResumeBatch {
  turns: {
    /** 応答の executionId。再開した loop が最後の応答の道具を実行する時、台帳の鍵 (executionId, toolCallId) に使う。 */
    executionId: string;
    text: string;
    thinkingBlocks: { thinking: string; signature: string }[];
    toolUses: { id: string; name: string; input: Record<string, unknown> }[];
    results: BatchResult[];
  }[];
  counters: Checkpoint["counters"];
  phase: "awaiting_response" | "batch";
  savedLimits: Checkpoint["limits"];
}

type FoldStopReason =
  | "stop_and_show"
  | "blocked"
  | "ledger_mismatch"
  | "ambiguous_id"
  | "malformed"
  | "unverifiable_result"
  | "too_large";

export type FoldedBatchResult =
  | {
      kind: "ok";
      batch: AgentRunResumeBatch;
      hasReissueCard: boolean;
      adoptedCreateIds: string[];
      emptyExposureToolCallIds: ReadonlySet<string>;
    }
  | { kind: "stop"; reason: FoldStopReason };

const stop = (reason: FoldStopReason): FoldedBatchResult => ({
  kind: "stop",
  reason,
});

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasValidCounters(value: unknown): boolean {
  const counters = readRequiredFields(value, [
    "totalCalls",
    "userQuestionCalls",
    "totalTokens",
    "limitMessageInserted",
    "limitReason",
    "research",
    "uiOperations",
    "ir",
    "tokensIn",
    "tokensOut",
    "cost",
  ]);
  if (!counters) return false;
  const { limitReason, tokensIn, tokensOut, cost } = counters;
  const research = readRequiredFields(counters.research, ["callCount"]);
  const uiOperations = readRequiredFields(counters.uiOperations, ["attempts"]);
  const ir = readRequiredFields(counters.ir, ["calls", "chars"]);
  return (
    [
      counters.totalCalls,
      counters.userQuestionCalls,
      counters.totalTokens,
      research?.callCount,
      uiOperations?.attempts,
      ir?.calls,
      ir?.chars,
    ].every(isCount) &&
    typeof counters.limitMessageInserted === "boolean" &&
    (limitReason === null ||
      limitReason === "limit_calls" ||
      limitReason === "limit_tokens" ||
      limitReason === "limit_questions") &&
    (tokensIn === null || isCount(tokensIn)) &&
    (tokensOut === null || isCount(tokensOut)) &&
    (cost === null ||
      (typeof cost === "number" && Number.isFinite(cost) && cost >= 0))
  );
}

function hasValidLimits(value: unknown): boolean {
  const ceilings = Object.entries(AGENT_RUN_START_LIMIT_CEILINGS);
  const limits = readRequiredFields(
    value,
    ceilings.map(([key]) => key),
  );
  return (
    limits !== undefined &&
    ceilings.every(([key, ceiling]) => {
      const limit = limits[key];
      return isCount(limit) && limit > 0 && limit <= ceiling;
    })
  );
}

export function isUnissuedCodexWrite(row: AgentRunLedgerEntry): boolean {
  return (
    isCodexEntryWrite(row.name) &&
    (row.capabilityState === "not_issued" ||
      row.capabilityState === "awaiting_approval") &&
    (row.executionState === "pending" || row.executionState === "failed")
  );
}

export function resumeWriteRequestId(
  projectId: string,
  row: AgentRunLedgerEntry,
) {
  return agentAuthorityRequestId({
    projectId,
    executionId: row.executionId,
    toolCallId: row.toolCallId,
    toolName: row.name,
  });
}

export function resumeUpdateId(args: Record<string, unknown>): string {
  try {
    return String(args.id ?? "").trim();
  } catch {
    return "";
  }
}

function canResumeCodexWrite(
  projectId: string,
  row: AgentRunLedgerEntry,
  args: Record<string, unknown>,
  action: ApprovalLedgerAction,
  adopted: boolean,
  saved: Checkpoint["conversation"][number]["results"][number] | undefined,
): boolean {
  if (
    saved &&
    (Object.hasOwn(saved, "basis") ||
      Object.hasOwn(saved, "contentOmitted") ||
      (Object.hasOwn(saved, "exposure") &&
        (!Array.isArray(saved.exposure) || saved.exposure.length !== 0)))
  )
    return false;
  if (action === "fixed_rejected" || action === "fixed_superseded")
    return isUnissuedCodexWrite(row);
  if (!saved && action !== "fixed_executed") return true;
  if (!isCommittedWrite(row) || (saved && !Array.isArray(saved.exposure)))
    return false;
  const update = row.name === "update_codex_entry";
  const target = update ? resumeUpdateId(args) : "";
  const name = typeof args.name === "string" && args.name.trim();
  const type = typeof args.type === "string" && args.type.trim();
  if (update ? !target || !target.isWellFormed() : !name || !type) return false;
  if (!saved) return true;
  if (
    (action !== "reuse_result" && action !== "fixed_executed") ||
    saved.isError !== false ||
    !isCount(saved.tokensUsed)
  )
    return false;
  if (
    action === "fixed_executed" &&
    saved.tokensUsed === 0 &&
    saved.content === saved.summary &&
    adopted &&
    isAlreadyExecuted(saved.content)
  )
    return true;

  if (update) {
    return (
      saved.content === JSON.stringify({ id: target }) &&
      saved.summary === `Updated codex entry ${target}`
    );
  }
  const id = `codex-entry:${resumeWriteRequestId(projectId, row)}`;
  return (
    saved.content === JSON.stringify({ id, name, type }) &&
    saved.summary === `Created codex entry '${name}' (${type})` &&
    saved.summary.isWellFormed()
  );
}

export function foldBatchResume(input: {
  projectId: string;
  checkpoint: Checkpoint;
  adoptedCreateIds?: ReadonlySet<string>;
  ledger: readonly AgentRunLedgerEntry[];
  actions: readonly { toolCallId: string; action: ApprovalLedgerAction }[];
  judgement: ResumeJudgement;
  fixedTexts: Readonly<Record<FixedResultKey, string>>;
  maxBytes: number;
}): FoldedBatchResult {
  try {
    const {
      checkpoint,
      ledger,
      actions,
      projectId,
      judgement,
      fixedTexts,
      maxBytes,
    } = input;
    const { counters, limits, conversation } = checkpoint;
    if (judgement.kind !== "continue" && judgement.kind !== "strip") {
      return stop("blocked");
    }
    if (actions.some(({ action }) => action === "stop_and_show")) {
      return stop("stop_and_show");
    }
    const phase = checkpoint.phase === "approval" ? "batch" : checkpoint.phase;
    if (
      (phase !== "awaiting_response" && phase !== "batch") ||
      (phase === "batch" && conversation.length === 0) ||
      !hasValidCounters(counters) ||
      !hasValidLimits(limits) ||
      !isCount(maxBytes)
    ) {
      return stop("malformed");
    }

    const stripIds = new Set(
      judgement.kind === "strip" ? judgement.toolCallIds : [],
    );
    const seenIds = new Set<string>();
    const actionById = new Map(
      actions.map(({ toolCallId, action }) => [toolCallId, action]),
    );
    if (actionById.size !== actions.length) return stop("malformed");
    const turns: AgentRunResumeBatch["turns"] = [];
    const adoptedCreateIds: string[] = [];
    const emptyExposureToolCallIds = new Set<string>();
    let hasReissueCard = false;
    for (const [index, response] of conversation.entries()) {
      const { executionId, text, toolUseIds } = response;
      const pending = phase === "batch" && index === conversation.length - 1;
      const savedResults = new Map(
        response.results.map((result) => [result.toolUseId, result]),
      );
      if (
        savedResults.size !== response.results.length ||
        typeof text !== "string"
      ) {
        return stop("malformed");
      }
      const thinkingBlocks = response.thinkingBlocks
        .filter(
          (
            block,
          ): block is {
            type: "thinking";
            content: string;
            signature: string;
          } =>
            block.type === "thinking" &&
            typeof block.signature === "string" &&
            block.signature.length > 0 &&
            typeof block.content === "string",
        )
        .map(({ content, signature }) => ({ thinking: content, signature }));
      const turn: AgentRunResumeBatch["turns"][number] = {
        executionId,
        text,
        thinkingBlocks,
        toolUses: [],
        results: [],
      };
      for (const id of toolUseIds) {
        if (seenIds.has(id)) return stop("ambiguous_id");
        seenIds.add(id);
        const matches = ledger.filter(
          (row) => row.executionId === executionId && row.toolCallId === id,
        );
        if (matches.length !== 1) return stop("ledger_mismatch");
        const { name, canonicalArgs } = matches[0];
        if (
          typeof name !== "string" ||
          name.trim() === "" ||
          !isAgentRunReadRecord(canonicalArgs)
        ) {
          return stop("ledger_mismatch");
        }
        turn.toolUses.push({ id, name, input: canonicalArgs });

        const reconciled = actionById.get(id);
        if (!reconciled) return stop("malformed");
        const recorded = savedResults.get(id);
        // 履歴の再利用でも固定文への置換でも、保存済みの受領を先に検証する。
        const codexWrite = isCodexEntryWrite(name);
        if (
          codexWrite &&
          (stripIds.has(id) ||
            !canResumeCodexWrite(
              projectId,
              matches[0],
              canonicalArgs,
              reconciled,
              input.adoptedCreateIds?.has(id) === true,
              recorded,
            ))
        ) {
          return stop("unverifiable_result");
        }
        // 未発行で閉じた Codex の結果は履歴でも保存文を再利用しない。
        const closed =
          codexWrite &&
          (reconciled === "fixed_rejected" ||
            reconciled === "fixed_superseded");
        const saved = closed ? undefined : recorded;
        const action =
          pending ||
          closed ||
          (saved?.isError && reconciled === "fixed_executed")
            ? reconciled
            : "reuse_result";
        // 上で照合した成功受領の置換、またはその採用行の引継ぎだけを ACK の digest に結ぶ。
        if (
          codexWrite &&
          saved &&
          !saved.isError &&
          (action === "fixed_executed" || input.adoptedCreateIds?.has(id))
        )
          adoptedCreateIds.push(id);
        // 本文を保存しない結果（search_events）は、再開では必ず外す（A3 DR-A3-6、5-3a）。
        const stripped =
          saved !== undefined &&
          (stripIds.delete(id) || typeof saved.content !== "string");
        let fixed: FixedResultKey;
        switch (action) {
          case "execute":
            continue;
          case "reissue_card":
            hasReissueCard = true;
            continue;
          case "reuse_result": {
            if (!saved) return stop("malformed");
            if (stripped) {
              if (pending) continue;
              fixed = "stripped";
              break;
            }
            const { content, isError, summary, tokensUsed, exposure } = saved;
            const exposureKind = Object.hasOwn(AGENT_RUN_TOOL_EXPOSURE, name)
              ? AGENT_RUN_TOOL_EXPOSURE[
                  name as keyof typeof AGENT_RUN_TOOL_EXPOSURE
                ]
              : undefined;
            // 露出の欄が無い Codex の結果は「判定できない」（A3 DR 5-3a。agentRunBatchResumeRecords と同じ）。
            // basis の欄が無い結果を外すのは、判定の入力を作る段が strip に足す（この関数は strip の ID を外すだけ）。
            if (exposureKind === "codex" && !Array.isArray(exposure)) {
              return stop("unverifiable_result");
            }
            if (
              typeof content !== "string" ||
              typeof isError !== "boolean" ||
              typeof summary !== "string" ||
              !isCount(tokensUsed)
            ) {
              return stop("malformed");
            }
            turn.results.push({
              toolUseId: id,
              content,
              isError,
              summary,
              tokensUsed,
            });
            continue;
          }
          case "fixed_rejected":
          case "fixed_superseded":
            if (codexWrite && !recorded) emptyExposureToolCallIds.add(id);
            fixed = action;
            break;
          case "fixed_unexecuted":
          case "fixed_expired":
          case "fixed_failed":
          case "fixed_executed":
            fixed = action;
            break;
          default:
            return stop("stop_and_show");
        }
        const summary = fixedTexts[fixed];
        if (typeof summary !== "string") return stop("malformed");
        const isError = fixed !== "fixed_executed";
        turn.results.push({
          toolUseId: id,
          content: isError ? "Error: " + summary : summary,
          isError,
          summary,
          tokensUsed: 0,
        });
      }
      turns.push(turn);
    }
    if (seenIds.size !== actionById.size) return stop("malformed");
    if (stripIds.size > 0) return stop("unverifiable_result");

    const batch: AgentRunResumeBatch = {
      turns,
      counters,
      phase,
      savedLimits: limits,
    };
    if (Buffer.byteLength(JSON.stringify(batch), "utf8") > maxBytes) {
      return stop("too_large");
    }
    return {
      kind: "ok",
      batch,
      hasReissueCard,
      adoptedCreateIds,
      emptyExposureToolCallIds,
    };
  } catch {
    return stop("malformed");
  }
}
