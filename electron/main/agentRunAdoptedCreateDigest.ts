import { AGENT_RUN_FIXED_TEXT_LOCALES } from "../shared/agentRunFixedTextLocales.js";
import type { AgentRunAdoptLedger } from "./agentRunAdoptBatch.js";
import type { AgentRunCheckpointV1 } from "./agentRunCheckpoint.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

export function isAlreadyExecuted(content: unknown): boolean {
  return Object.values(AGENT_RUN_FIXED_TEXT_LOCALES).some(
    ({ alreadyExecuted }) => content === alreadyExecuted,
  );
}

// 読む側の照合候補。書く側の ID は、これを使わず fold が受領を検証した時点で決める。
export function fixedCreateCallIds(
  checkpoint: Pick<AgentRunCheckpointV1, "conversation">,
  ledger: AgentRunAdoptLedger,
): string[] {
  const creates = new Map(
    ledger
      .filter(({ name }) => name === "create_codex_entry")
      .map(({ executionId, toolCallId }) => [toolCallId, executionId]),
  );
  const ids: string[] = [];
  if (creates.size) {
    for (const { executionId, results } of checkpoint.conversation) {
      for (const { toolUseId, content, exposure } of results) {
        if (
          creates.get(toolUseId) === executionId &&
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
