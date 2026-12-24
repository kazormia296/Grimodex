import { isPartialReplyText } from "../shared/agentRunResumeWire.js";
import { judgeBatchSources } from "./agentRunResumeAssemble.js";
import {
  currentReader,
  interactionStatesReader,
  readResumeAnchor,
  verifyBatchRecords,
} from "./agentRunResumeBatchCandidate.js";
import type { Reader } from "./agentRunInterrupted.js";

export async function readPartialReply(
  reader: Reader,
  backend: Parameters<typeof currentReader>[1] &
    Parameters<typeof interactionStatesReader>[1],
  request: Parameters<typeof interactionStatesReader>[2],
  state: Parameters<typeof verifyBatchRecords>[1],
  check: () => void,
) {
  check();
  const { runId, projectId } = request;
  const verified = verifyBatchRecords(runId, state);
  if (verified.kind === "stop") return;
  const { checkpoint, ledger } = verified;
  const content = checkpoint.conversation
    .map(({ text }) => text)
    .filter(Boolean)
    .join("\n\n");
  if (!isPartialReplyText(content)) return;
  // 質問の待ちも、承認待ちと同じく最後の応答の道具にまだ結果がない。
  const phase = checkpoint.phase === "question" ? "batch" : checkpoint.phase;
  // 再開と同じ起点で照合する。決められなければ公開状態を確かめられない。
  const anchor = await readResumeAnchor(
    reader,
    backend,
    request,
    checkpoint.turn,
  );
  if (!anchor) return;
  check();
  const sources = await judgeBatchSources(
    currentReader(reader, backend, check),
    { projectId, anchor, checkpoint: { ...checkpoint, phase }, ledger },
    interactionStatesReader(reader, backend, request),
  );
  // 再開は後続の出力がある項目だけで止めるが、残す側は削除の記録が無い項目が
  // 1 つでもあれば公開状態を確かめられない。
  if (sources.kind === "stop" || sources.snapshot.missingWithoutRecord?.size)
    return;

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
