import { AGENT_RUN_LEDGER_MAX_ENTRIES } from "../shared/agentRunLimits.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadWord,
} from "../shared/agentRunResumeWire.js";
import {
  AGENT_RUN_CAPABILITY_STATES,
  AGENT_RUN_EXECUTION_STATES,
} from "../shared/agentRunTypes.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";

export function parseAgentRunLedger(
  rows: readonly unknown[],
): AgentRunLedgerEntry[] | undefined {
  if (rows.length > AGENT_RUN_LEDGER_MAX_ENTRIES) return;
  const ledger: AgentRunLedgerEntry[] = [];
  for (const row of rows) {
    if (!isAgentRunReadRecord(row) || Reflect.ownKeys(row).length !== 10)
      return;
    const {
      toolCallId,
      name,
      canonicalArgs,
      argsDigest,
      executionId,
      chatMessageId,
      mainOwnedProvenanceId,
      model,
      capabilityState,
      executionState,
    } = row;
    if (
      typeof toolCallId !== "string" ||
      !toolCallId ||
      typeof name !== "string" ||
      !name ||
      typeof argsDigest !== "string" ||
      !argsDigest ||
      typeof executionId !== "string" ||
      !executionId ||
      typeof chatMessageId !== "string" ||
      !chatMessageId ||
      typeof mainOwnedProvenanceId !== "string" ||
      // model は記録する側が空を拒まないので、型だけを確かめる。
      typeof model !== "string" ||
      !isAgentRunReadWord(AGENT_RUN_CAPABILITY_STATES, capabilityState) ||
      !isAgentRunReadWord(AGENT_RUN_EXECUTION_STATES, executionState)
    )
      return;

    const entry: AgentRunLedgerEntry = {
      toolCallId,
      name,
      canonicalArgs,
      argsDigest,
      executionId,
      chatMessageId,
      mainOwnedProvenanceId,
      model,
      capabilityState,
      executionState,
    };
    if (Object.keys(entry).some((key) => !Object.hasOwn(row, key))) return;
    ledger.push(entry);
  }
  return ledger;
}
