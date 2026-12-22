import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const { Backend } = require(join(here, "..", "grimodex-node.node"));
const root = mkdtempSync(join(tmpdir(), "grimodex-node-ai-plan-undo-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
const backend = new Backend(join(root, "app-data"));
const projectId = "default-project";
const sessionId = "ai-plan-undo-test";
const now = () => new Date().toISOString();

after(async () => {
  const result = JSON.parse(await backend.shutdownWorkspaceLifecycle());
  assert.equal(result.status, "closed");
});

async function scaffoldFolder() {
  const requestId = "apply-folder";
  const traceId = "apply-folder-trace";
  const create = { tempId: "tmp:folder", nodeType: "folder", title: "Folder" };
  return JSON.parse(
    await backend.aiTreePlanApply({
      requestId,
      eventUid: requestId,
      projectId,
      sessionId,
      surface: "in-app-agent",
      kind: "scaffold",
      updatedAt: now(),
      model: "test-model",
      traceId,
      authorityRoute: "interactive-agent-command",
      caller: "chat-tool-executor",
      controls: [
        "knowledge-write-policy",
        "stable-request-id",
        "agent-provenance",
        "field-authority",
        "typed-writer",
        "occ",
        "undo-journal",
        "change-event",
        "change-feed",
      ],
      provenance: {
        requestId,
        traceId,
        executionId: "apply-folder-execution",
        mainOwnedProvenanceId: "apply-folder-provenance",
      },
      writesAuthorityProtectedField: false,
      creates: [
        {
          ...create,
          id: "folder",
          parentId: null,
          sortOrder: "a0",
          synopsis: null,
        },
      ],
      updates: [],
      ops: [{ ...create, op: "create", parentRef: null }],
      redo: false,
      originalTransactionId: null,
      undoJournalId: null,
    }),
  );
}

function undoFolder(receipt) {
  return backend.aiTreePlanUndo({
    requestId: "undo-folder",
    eventUid: "undo-folder",
    projectId,
    sessionId,
    updatedAt: now(),
    originalTransactionId: receipt.maintenanceTransactionId,
    undoJournalId: receipt.undoJournalId,
    authorityRoute: "history-replay",
    caller: "history-controller",
    controls: [
      "original-transaction",
      "journal-lineage",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
    provenance: null,
    writesAuthorityProtectedField: false,
    expectedVersions: receipt.versions.map(({ id, version }) => ({
      id,
      version,
    })),
  });
}

async function nodes() {
  const result = await backend.dbExecute(
    "SELECT id, parent_id, content, version FROM tree_nodes ORDER BY id",
    [],
    "all",
  );
  return JSON.parse(result).rows;
}

test("AI folder undo refuses a manually created child and preserves its body", async () => {
  await backend.openWorkspace(join(root, "with-manual-child"));
  const receipt = await scaffoldFolder();
  const content = JSON.stringify({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "場面の本文" }] },
    ],
  });
  await backend.treeNodeCreate({
    requestId: "manual-scene",
    eventUid: "manual-scene",
    projectId,
    sessionId,
    origin: "human",
    authorityRoute: "human-direct",
    caller: "manual-wrapper",
    controls: [
      "runtime-policy",
      "actor-context",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
    provenance: null,
    writesAuthorityProtectedField: false,
    originalTransactionId: null,
    undoJournalId: null,
    id: "manual-scene",
    parentId: "folder",
    nodeType: "scene",
    title: "Manual scene",
    sortOrder: "a0",
    content,
  });
  const before = await nodes();
  const scene = before.find((node) => node.id === "manual-scene");
  assert.equal(scene?.parent_id, "folder");
  assert.match(scene.content, /場面の本文/);

  await assert.rejects(
    undoFolder(receipt),
    /AI_TREE_PLAN_UNDO_CONTENT_ADDED: version conflict: /,
  );
  assert.deepEqual(await nodes(), before);
});

test("AI folder undo removes an untouched folder", async () => {
  await backend.openWorkspace(join(root, "untouched"));
  const before = await nodes();
  const receipt = await scaffoldFolder();
  assert.ok((await nodes()).some((node) => node.id === "folder"));
  await undoFolder(receipt);
  assert.deepEqual(await nodes(), before);
});
