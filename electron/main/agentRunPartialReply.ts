import { isPartialReplyText } from "../shared/agentRunResumeWire.js";
import { judgeBatchSources } from "./agentRunResumeAssemble.js";
import {
  currentReader,
  verifyBatchRecords,
} from "./agentRunResumeBatchCandidate.js";
import type { Reader } from "./agentRunInterrupted.js";

export async function readPartialReply(
  reader: Reader,
  backend: Parameters<typeof currentReader>[1],
  { runId, projectId }: { runId: string; projectId: string },
  state: Parameters<typeof verifyBatchRecords>[1],
  check: () => void,
) {
  check();
  const verified = verifyBatchRecords(runId, state);
  if (verified.kind === "stop") return;
  const { checkpoint, ledger } = verified;
  const content = checkpoint.conversation
    .map(({ text }) => text)
    .filter(Boolean)
    .join("\n\n");
  if (!isPartialReplyText(content)) return;
  const sources = await judgeBatchSources(
    currentReader(reader, backend, check),
    { projectId, checkpoint, ledger },
  );
  if (sources.kind === "stop" || sources.snapshot.missingExposedEntry) return;

  // ゴミ箱の写しでは、移動前に適用済みの段階が消えていないかを確かめられない。
  const { now } = sources.snapshot;
  const entries = new Set(now.entries.map(({ id }) => id));
  const phases = new Set(now.phases.map(({ id }) => id));
  if (
    sources.exposure.items.some(({ entryId, appliedPhases }) =>
      entries.has(entryId)
        ? appliedPhases.some(({ phaseId }) => !phases.has(phaseId))
        : appliedPhases.length > 0,
    )
  )
    return;
  check();
  return { ...state.origin.assistant, content };
}
