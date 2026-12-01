// Inspect a closed writer's workspace using a fresh Native backend. The caller
// supplies no writer capability, writer response, staging ID or proposal text.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";

const [addon, appData, workspace, projectId, keys] = process.argv.slice(2);
const { Backend } = createRequire(import.meta.url)(addon);
const native = new Backend(appData);

async function inspect() {
  const rows = async (sql, params) =>
    JSON.parse(await native.dbExecute(sql, params, "all")).rows;
  const opened = JSON.parse(await native.openWorkspace(workspace));
  if (opened.status !== "ready") throw new Error("workspace reopen failed");
  const [counts] = await rows(
    `SELECT (SELECT COUNT(*) FROM prose_staging WHERE project_id = ?1) AS stages,
              (SELECT COUNT(*) FROM change_events WHERE project_id = ?1
               AND op_type = 'prose.propose') AS changes`,
    [projectId],
  );
  const matches = [];
  for (const { requestId, mainOwnedProvenanceId } of JSON.parse(keys)) {
    matches.push(
      await rows(
        `SELECT e.entity_id AS changeEntityId, e.payload, s.id AS stageId,
                s.scene_id AS sceneId, s.status, s.proposed_content AS content
           FROM change_events e
           LEFT JOIN prose_staging s ON s.project_id = e.project_id AND s.id = e.entity_id
          WHERE e.project_id = ? AND e.domain = 'prose'
            AND e.op_type = 'prose.propose' AND e.entity_type = 'prose_staging'
            AND json_extract(e.payload, '$.authorityEvidence.provenance.requestId') = ?
            AND json_extract(e.payload, '$.authorityEvidence.provenance.mainOwnedProvenanceId') = ?`,
        [projectId, requestId, mainOwnedProvenanceId],
      ),
    );
  }
  return { counts, matches };
}

const proof = await inspect().finally(async () => {
  const closed = JSON.parse(await native.shutdownWorkspaceLifecycle());
  assert.equal(closed.status, "closed");
});
process.stdout.write(JSON.stringify(proof));
