import assert from "node:assert/strict";
import console from "node:console";
import { createRequire } from "node:module";
import process from "node:process";
import { pathToFileURL } from "node:url";

// The child recovers the Run and pending Interaction from the reopened workspace.
export async function readWriterState(native, projectId, entryId, requestId) {
  // A writer assigns its own event UID. Inspect the scoped change count and
  // the canonical request receipt independently.
  const result = await native.dbExecute(
    `SELECT name,version,
            (SELECT COUNT(*) FROM idempotency_requests WHERE project_id=?1 AND domain='agent_codex_update' AND request_id=?3) AS receipts,
            (SELECT COUNT(*) FROM undo_journal WHERE project_id=?1) AS undoRows,
            (SELECT COUNT(*) FROM change_events WHERE project_id=?1 AND entity_id=?2) AS changes
       FROM codex_entries WHERE project_id=?1 AND id=?2`,
    [projectId, entryId, requestId],
    "all",
  );
  return JSON.parse(result).rows[0];
}

async function reclaim(
  addon,
  appData,
  workspace,
  chatSessionId,
  entryId,
  requestId,
) {
  const { Backend } = createRequire(import.meta.url)(addon);
  const native = new Backend(appData);
  try {
    const opened = JSON.parse(await native.openWorkspace(workspace));
    if (opened.status !== "ready") throw new Error("workspace reopen failed");
    const { runId, projectId } = JSON.parse(
      await native.agentRunGetUnfinishedForSession({ chatSessionId }),
    );
    const status = async () =>
      JSON.parse(await native.agentRunGetStatus({ runId }));
    const pending = async () =>
      JSON.parse(await native.agentRunGetPendingApproval({ runId }));
    const interrupted = await status();
    const { interactionId, interactionVersion } = await pending();
    const claim = {
      runId,
      expectedVersion: interrupted.version,
      requestId: "reclaim-legacy-pending",
      gate: { kind: "allowed" },
    };
    let answerError = null;
    try {
      await native.agentRunClaim({
        ...claim,
        answer: { interactionId, interactionVersion, resolution: "approved" },
      });
    } catch (error) {
      answerError = error.message;
    }
    const afterAnswer = await status();
    const claimed = JSON.parse(await native.agentRunClaim(claim));
    const replay = JSON.parse(await native.agentRunClaim(claim));
    const {
      rows: [interaction],
    } = JSON.parse(
      await native.dbExecute(
        "SELECT status,resolution FROM agent_run_interactions WHERE run_id=? AND interaction_id=?",
        [runId, interactionId],
        "all",
      ),
    );
    const {
      rows: [run],
    } = JSON.parse(
      await native.dbExecute(
        "SELECT tool_call_ledger FROM agent_runs WHERE run_id=?",
        [runId],
        "all",
      ),
    );
    return {
      interrupted,
      answerError,
      afterAnswer,
      claimed,
      replay,
      finalStatus: await status(),
      pending: await pending(),
      interaction,
      ledger: JSON.parse(run.tool_call_ledger),
      writer: await readWriterState(native, projectId, entryId, requestId),
    };
  } finally {
    const closed = JSON.parse(await native.shutdownWorkspaceLifecycle());
    assert.equal(closed.status, "closed", "workspace did not close");
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  reclaim(...process.argv.slice(2)).then(
    (proof) => process.stdout.write(JSON.stringify(proof)),
    (error) => {
      console.error(error);
      process.exitCode = 1;
    },
  );
}
