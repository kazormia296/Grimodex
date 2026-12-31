// Fresh-process observer for agentRunRecorder.pipeline.spec.ts. The parent
// has already closed the writer's workspace and passes only fixture IDs.
const [addon, appData, workspace, chatSessionId, targetId, tool] =
  process.argv.slice(2);
const { Backend } = require(addon);

// 道具ごとの受領の記録と、作品側の残り（未適用なら remaining が 1）。
const idempotencyReceipts = (domain, joinFilter = "") => `
  SELECT r.request_id AS requestId, r.tombstone_json AS receipt, e.payload AS changePayload
    FROM idempotency_requests r
    LEFT JOIN change_events e ON e.project_id = r.project_id
     AND e.event_uid = json_extract(r.tombstone_json, '$.changeEventUid')
     ${joinFilter}
   WHERE r.domain = '${domain}' AND r.project_id = ?1`;
const queries = {
  delete_event: {
    receipts: idempotencyReceipts(
      "agent_event_delete",
      "AND e.entity_id = ?2 AND e.op_type = 'event.delete'",
    ),
    counts: `SELECT (SELECT COUNT(*) FROM events WHERE project_id = ?1 AND id = ?2) AS remaining,
      (SELECT COUNT(*) FROM change_events WHERE project_id = ?1
        AND entity_id = ?2 AND op_type = 'event.delete') AS writes`,
  },
  remove_event_relation: {
    receipts: `SELECT u.id AS requestId, NULL AS receipt, e.payload AS changePayload
      FROM undo_journal u
      JOIN change_events e ON e.project_id = u.project_id
       AND e.event_uid = u.change_event_uid AND e.op_type = 'event.relation_remove'
     WHERE u.project_id = ?1`,
    counts: `SELECT (SELECT COUNT(*) FROM event_relations
        WHERE project_id = ?1 AND cause_event_id = ?2) AS remaining,
      (SELECT COUNT(*) FROM change_events WHERE project_id = ?1
        AND op_type = 'event.relation_remove') AS writes`,
  },
  apply_ai_tree_plan: {
    receipts: idempotencyReceipts("ai_tree_plan_apply"),
    counts: `SELECT (SELECT COUNT(*) FROM tree_nodes
        WHERE project_id = ?1 AND id = ?2 AND title <> 'approved title') AS remaining,
      (SELECT COUNT(*) FROM change_events WHERE project_id = ?1
        AND op_type = 'tree.aiReorganize') AS writes`,
  },
};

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
    const query = queries[tool];
    // delete_event は変更の記録の照合に対象 ID も使う。
    const receipts = await rows(
      query.receipts,
      tool === "delete_event" ? [run.projectId, targetId] : [run.projectId],
    );
    const [counts] = await rows(query.counts, [run.projectId, targetId]);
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
