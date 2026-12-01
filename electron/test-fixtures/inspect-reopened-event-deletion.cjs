// Fresh-process observer for agentRunRecorder.pipeline.spec.ts. The parent
// has already closed the writer's workspace and passes only fixture IDs.
const [addon, appData, workspace, chatSessionId, eventId] =
  process.argv.slice(2);
const { Backend } = require(addon);

async function inspect() {
  const native = new Backend(appData);
  const rows = async (sql, params) =>
    JSON.parse(await native.dbExecute(sql, params, "all")).rows;
  try {
    const opened = JSON.parse(await native.openWorkspace(workspace));
    if (opened.status !== "ready") throw new Error("workspace reopen failed");
    const run = JSON.parse(
      await native.agentRunGetUnfinishedForSession({ chatSessionId }),
    );
    const [record] = await rows(
      "SELECT tool_call_ledger FROM agent_runs WHERE run_id = ?",
      [run.runId],
    );
    const receipts = await rows(
      `SELECT r.request_id AS requestId, r.tombstone_json AS receipt, e.payload AS changePayload
         FROM idempotency_requests r
         LEFT JOIN change_events e ON e.project_id = r.project_id
          AND e.event_uid = json_extract(r.tombstone_json, '$.changeEventUid')
          AND e.entity_id = ?2 AND e.op_type = 'event.delete'
        WHERE r.domain = 'agent_event_delete' AND r.project_id = ?1`,
      [run.projectId, eventId],
    );
    const [counts] = await rows(
      `SELECT (SELECT COUNT(*) FROM events WHERE project_id = ?1 AND id = ?2) AS remaining,
              (SELECT COUNT(*) FROM change_events WHERE project_id = ?1
                AND entity_id = ?2 AND op_type = 'event.delete') AS deletions`,
      [run.projectId, eventId],
    );
    return {
      run,
      ledger: JSON.parse(record.tool_call_ledger),
      receipts,
      counts,
    };
  } finally {
    const closed = JSON.parse(await native.shutdownWorkspaceLifecycle());
    if (closed.status !== "closed") throw new Error("workspace did not close");
  }
}

inspect().then(
  (proof) => process.stdout.write(JSON.stringify(proof)),
  (error) => {
    console.error(error);
    process.exitCode = 1;
  },
);
