import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import type { AgentRunLedgerEntry } from "./agentRunRecorderPort.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

// 既存の採用記録（adoptedCreateIds）に、作成と同じ条件で更新の call も束縛する。
export function isCodexEntryWrite(name: string): boolean {
  return name === "create_codex_entry" || name === "update_codex_entry";
}

export function isCommittedWrite(row: AgentRunLedgerEntry): boolean {
  return (
    row.capabilityState === "consumed" && row.executionState === "committed"
  );
}

export function isAlreadyExecuted(content: unknown): boolean {
  return Object.values(AGENT_RUN_FIXED_TEXT_LOCALES).some(
    ({ alreadyExecuted }) => content === alreadyExecuted,
  );
}

// 読む側の照合候補。書く側の ID は、これを使わず fold が受領を検証した時点で決める。
export function fixedCreateCallIds(
  checkpoint: Pick<AgentRunCheckpointV1, "conversation">,
  ledger: readonly AgentRunLedgerEntry[],
): string[] {
  // 未発行の行は、保存本文が実行済みの固定文と同じでも受領ではない。
  const writes = new Map(
    ledger
      .filter((row) => isCodexEntryWrite(row.name) && isCommittedWrite(row))
      .map(({ executionId, toolCallId }) => [toolCallId, executionId]),
  );
  const ids: string[] = [];
  if (writes.size) {
    for (const { executionId, results } of checkpoint.conversation) {
      for (const { toolUseId, content, exposure } of results) {
        if (
          writes.get(toolUseId) === executionId &&
          Array.isArray(exposure) &&
          exposure.length === 0 &&
          isAlreadyExecuted(content)
        )
          ids.push(toolUseId);
      }
    }
  }
  return ids;
}

// 保存欄は増やさず、既存の digest で checkpoint と採用した呼び出しの組を一緒に照合する。
export function bindAdoptedCreateDigest(
  digest: string,
  runId: string,
  calls?: readonly string[],
): string {
  return calls?.length
    ? sha256Hex(canonicalJson([digest, runId, calls]))
    : digest;
}
