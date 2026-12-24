import { isAgentRunReadRecord } from "../shared/agentRunResumeWire.js";
import { AGENT_RUN_TOOL_EXPOSURE } from "../shared/agentRunToolExposure.js";
import { isCodexEntryWrite } from "./agentRunAdoptedCreateDigest.js";
import {
  ledgerCoveredByCheckpoint,
  type AgentRunCheckpointV1,
} from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { AGENT_RUN_TOOL_KIND } from "./agentRunToolKind.js";

type LedgerTool = Pick<
  AgentRunLedgerEntry,
  "executionId" | "toolCallId" | "name"
>;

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
  closedCodexWriteIds?: ReadonlySet<string>,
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

  const responses = new Map(
    checkpoint.conversation.map((response) => [response.executionId, response]),
  );
  for (const { executionId, toolCallId, name } of tools) {
    if (!Object.hasOwn(AGENT_RUN_TOOL_EXPOSURE, name))
      return { ok: false, reason: "records_incomplete" };
    const exposure =
      AGENT_RUN_TOOL_EXPOSURE[name as keyof typeof AGENT_RUN_TOOL_EXPOSURE];
    if (exposure === "unsupported")
      return { ok: false, reason: "records_incomplete" };
    const result = responses
      .get(executionId)
      ?.results.find(({ toolUseId }) => toolUseId === toolCallId);
    if (exposure === "codex" && result && !Array.isArray(result.exposure)) {
      if (
        !isCodexEntryWrite(name) ||
        !closedCodexWriteIds?.has(toolCallId) ||
        Object.hasOwn(result, "exposure")
      )
        return { ok: false, reason: "records_incomplete" };
    }
    // DR-A3R-32 決定 4：Main が run_research の結果に basis がないことを強制する。
    if (name === "run_research" && result && Object.hasOwn(result, "basis"))
      return { ok: false, reason: "records_incomplete" };
    // 読み取り以外（作成など）の結果は、Codex の露出も版の根拠も持たない。
    // 不正な記録から、読んでいない内容の「送信した」印を残さない。
    // 道具の種別は表から直接引く（未知の名前は上で拒否済み）。
    const kind = AGENT_RUN_TOOL_KIND[name as keyof typeof AGENT_RUN_TOOL_KIND];
    if (
      result &&
      kind !== "read" &&
      (Object.hasOwn(result, "basis") || (result.exposure?.length ?? 0) > 0)
    )
      return { ok: false, reason: "records_incomplete" };
  }

  // checkpoint は道具名を保存しないため、応答 ID と呼び出し ID で突き合わせる。
  if (
    tools.some(
      ({ executionId, toolCallId }) =>
        !responses.get(executionId)?.toolUseIds.includes(toolCallId),
    )
  )
    return { ok: false, reason: "ledger_not_covered" };
  if (
    checkpoint.conversation.some(({ executionId, toolUseIds }) =>
      toolUseIds.some(
        (id) =>
          !tools.some(
            (tool) =>
              tool.executionId === executionId && tool.toolCallId === id,
          ),
      ),
    )
  )
    return { ok: false, reason: "records_incomplete" };

  return { ok: true };
}
