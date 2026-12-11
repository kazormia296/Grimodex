import { isAgentRunReadRecord } from "../shared/agentRunResumeWire.js";
import { AGENT_RUN_TOOL_EXPOSURE } from "../shared/agentRunToolExposure.js";
import {
  ledgerCoveredByCheckpoint,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { AGENT_RUN_TOOL_KIND, agentRunToolKind } from "./agentRunToolKind.js";

type LedgerTool = Pick<
  AgentRunLedgerEntry,
  "executionId" | "toolCallId" | "name"
> & { canonicalArgs?: unknown };

type Result = AgentRunCheckpointV1["conversation"][number]["results"][number];

function hasValidBasis(
  result: Result,
  tool: keyof typeof AGENT_RUN_TOOL_KIND,
  args: unknown,
): boolean {
  if (!Object.hasOwn(result, "basis")) return true;
  const { basis } = result;
  if (result.isError !== false || !Array.isArray(basis) || !basis.length)
    return false;
  if (tool === "get_scene" || tool === "get_codex_entry") {
    if (
      !isAgentRunReadRecord(args) ||
      basis[0]?.sourceId !== String(args.id ?? "").trim()
    )
      return false;
    if (
      tool === "get_scene"
        ? basis.length !== 1
        : basis[0].sourceKind !== "codex_entry"
    )
      return false;
  }
  switch (AGENT_RUN_TOOL_KIND[tool]) {
    case "tree_basis":
      return basis.every((row) => row?.sourceKind === "tree_node");
    case "codex_basis":
      return basis.every(
        (row) =>
          row?.sourceKind === "codex_entry" ||
          row?.sourceKind === "codex_detail_definition" ||
          row?.sourceKind === "codex_detail_value",
      );
    default:
      return false;
  }
}

type BatchResumeRecordsJudgement =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "ledger_not_covered"
        | "counter_below_lower_bound"
        | "injection_missing"
        | "injection_awaiting"
        | "injection_unrecorded"
        | "records_incomplete";
    };

function isLedgerTool(value: unknown): value is LedgerTool {
  return (
    isAgentRunReadRecord(value) &&
    typeof value.executionId === "string" &&
    typeof value.toolCallId === "string" &&
    typeof value.name === "string"
  );
}

export function judgeBatchResumeRecords(
  checkpoint: AgentRunCheckpointV1,
  ledger: readonly unknown[],
): BatchResumeRecordsJudgement {
  const tools = ledger.filter(isLedgerTool);
  if (
    tools.length !== ledger.length ||
    !ledgerCoveredByCheckpoint(
      tools.map(({ executionId }) => executionId),
      checkpoint,
    )
  )
    return { ok: false, reason: "ledger_not_covered" };

  const completedCalls = checkpoint.conversation.reduce(
    (total, { toolUseIds, results }) => {
      const resultIds = new Set(results.map(({ toolUseId }) => toolUseId));
      return toolUseIds.every((id) => resultIds.has(id))
        ? total + toolUseIds.length
        : total;
    },
    0,
  );
  const { totalCalls, userQuestionCalls } = checkpoint.counters;
  if (
    !Number.isSafeInteger(totalCalls) ||
    totalCalls < 0 ||
    !Number.isSafeInteger(userQuestionCalls) ||
    userQuestionCalls < 0 ||
    completedCalls > totalCalls + userQuestionCalls
  )
    return { ok: false, reason: "counter_below_lower_bound" };

  const { injection } = checkpoint;
  if (!injection) return { ok: false, reason: "injection_missing" };
  if (injection.awaiting !== undefined)
    return { ok: false, reason: "injection_awaiting" };
  if (injection.unrecorded !== false)
    return { ok: false, reason: "injection_unrecorded" };
  if (!Array.isArray(injection.items))
    return { ok: false, reason: "records_incomplete" };

  // 結果は同じ応答の呼び出しに限る。露出を集計する前に全件を台帳と一対一に照合する。
  const calls = new Map<string, { executionId: string; result?: Result }>();
  for (const { executionId, toolUseIds, results } of checkpoint.conversation) {
    for (const id of toolUseIds) {
      if (calls.has(id)) return { ok: false, reason: "records_incomplete" };
      calls.set(id, { executionId });
    }
    for (const result of results) {
      const call = calls.get(result.toolUseId);
      if (!call || call.executionId !== executionId || call.result)
        return { ok: false, reason: "records_incomplete" };
      call.result = result;
    }
  }
  for (const { executionId, toolCallId, name, canonicalArgs } of tools) {
    const call = calls.get(toolCallId);
    if (!call || call.executionId !== executionId)
      return { ok: false, reason: "ledger_not_covered" };
    calls.delete(toolCallId);
    if (!Object.hasOwn(AGENT_RUN_TOOL_EXPOSURE, name))
      return { ok: false, reason: "records_incomplete" };
    const tool = name as keyof typeof AGENT_RUN_TOOL_EXPOSURE;
    const source = AGENT_RUN_TOOL_EXPOSURE[tool];
    if (source === "unsupported")
      return { ok: false, reason: "records_incomplete" };
    if (!call.result) continue;
    const { exposure } = call.result;
    const read = agentRunToolKind(tool) === "read";
    if (
      Object.hasOwn(call.result, "contentOmitted")
        ? tool !== "search_events" ||
          call.result.contentOmitted !== true ||
          Object.hasOwn(call.result, "content")
        : typeof call.result.content !== "string"
    )
      return { ok: false, reason: "records_incomplete" };
    if (!hasValidBasis(call.result, tool, canonicalArgs))
      return { ok: false, reason: "records_incomplete" };
    if (
      (source === "codex" || Object.hasOwn(call.result, "exposure")) &&
      !Array.isArray(exposure)
    )
      return { ok: false, reason: "records_incomplete" };
    if (exposure && exposure.length > 0 && (source !== "codex" || !read))
      return { ok: false, reason: "records_incomplete" };
  }
  return calls.size === 0
    ? { ok: true }
    : { ok: false, reason: "records_incomplete" };
}
