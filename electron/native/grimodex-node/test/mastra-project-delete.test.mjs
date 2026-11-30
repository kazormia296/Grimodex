import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execPath } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));

// Native holds the WAL locks, so read SQLite in a separate process.
// Read each table directly so an orphaned row remains visible.
function storedMemory(workspace, projects) {
  const sql = `
    SELECT 'resource' AS kind, working_memory AS value FROM mastra_resources WHERE id = 'resource-' || :project
    UNION ALL SELECT 'observation', active_observations FROM mastra_observational_memory WHERE id = 'observation-' || :project
    UNION ALL SELECT 'parts', parts_json FROM mastra_message_parts WHERE message_id = 'message-' || :project
    UNION ALL SELECT 'vector', hex(vector) FROM mastra_memory_vectors WHERE message_id = 'message-' || :project
    ORDER BY kind
  `;
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const rows = db.prepare(process.argv[2]);
    const projects = process.argv.slice(3);
    const result = projects.map((project) => rows.all({ project }));
    db.close();
    process.stdout.write(JSON.stringify(result));
  `;
  return JSON.parse(
    execFileSync(
      execPath,
      [
        "--no-warnings",
        "-e",
        script,
        join(workspace, "grimodex.db"),
        sql,
        ...projects,
      ],
      { encoding: "utf8" },
    ),
  );
}

test("project deletion removes its stored memory rows and preserves the other project's search", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "grimodex-mastra-project-delete-"));
  const backend = new Backend(join(root, "app-data"));
  const workspace = join(root, "workspace");
  t.after(async () => {
    try {
      const closed = JSON.parse(await backend.shutdownWorkspaceLifecycle());
      assert.equal(closed.status, "closed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  await backend.openWorkspace(workspace);
  const removed = "alder";
  const retained = "birch";
  const createdAt = "2026-11-30T00:00:00.000Z";
  for (const projectId of [removed, retained]) {
    const resourceId = `resource-${projectId}`;
    const threadId = `thread-${projectId}`;
    const messageId = `message-${projectId}`;
    const indexName = `${projectId}:memory`;
    await backend.projectCreate({
      projectId,
      title: projectId,
      requestId: `create-${projectId}`,
      sessionId: "fixture",
      eventUid: `event-${projectId}`,
      origin: "human",
      createdAt,
      updatedAt: createdAt,
    });
    await backend.memoryResourceWrite({
      operation: "save",
      id: resourceId,
      projectId,
      workingMemory: `Writing notes for ${projectId}`,
    });
    await backend.memoryThreadWrite({
      operation: "save",
      thread: { id: threadId, resourceId, title: projectId },
    });
    await backend.memoryMessageWrite({
      operation: "save",
      messages: [
        {
          id: messageId,
          threadId,
          role: "assistant",
          content: {
            format: 2,
            parts: [{ type: "text", text: `Story of ${projectId}` }],
          },
          createdAt,
        },
      ],
    });
    await backend.memoryObservationalMemoryWrite({
      operation: "save",
      record: {
        id: `observation-${projectId}`,
        resourceId,
        threadId,
        createdAt,
        updatedAt: createdAt,
        originType: "initial",
        activeObservations: `An event in ${projectId}`,
        observedMessageIds: [messageId],
      },
    });
    await backend.memoryVectorCreateIndex(indexName, 2);
    await backend.memoryVectorUpsert(indexName, [
      {
        id: `chunk-${projectId}`,
        vector: [0, 1],
        metadata: { messageId },
        messageId,
        projectId,
      },
    ]);
  }

  const projects = [removed, retained];
  const [removedBefore, retainedBefore] = storedMemory(workspace, projects);
  const kinds = ["observation", "parts", "resource", "vector"];
  for (const before of [removedBefore, retainedBefore]) {
    assert.deepEqual(
      before.map((row) => row.kind),
      kinds,
    );
    assert.ok(
      before.every(
        ({ value }) => typeof value === "string" && value.length > 0,
      ),
    );
  }

  await backend.projectDelete({ projectId: removed });
  const [removedAfter, retainedAfter] = storedMemory(workspace, projects);
  assert.deepEqual(removedAfter, []);
  assert.deepEqual(retainedAfter, retainedBefore);

  const retainedIndex = `${retained}:memory`;
  assert.equal(
    JSON.parse(await backend.memoryVectorDescribeIndex(retainedIndex))
      .dimension,
    2,
  );
  const hits = JSON.parse(
    await backend.memoryVectorQuery(retainedIndex, [0, 1], 1),
  );
  const messageId = `message-${retained}`;
  assert.deepEqual(hits, [
    { id: `chunk-${retained}`, score: 1, messageId, metadata: { messageId } },
  ]);
});
