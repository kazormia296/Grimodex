import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));
const root = mkdtempSync(join(tmpdir(), "grimodex-node-mastra-memory-"));
const backend = new Backend(join(root, "app-data"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

after(async () => {
  assert.equal(JSON.parse(await backend.shutdownWorkspaceLifecycle()).status, "closed");
});

test("unavailable workspace and malformed memory payloads reject promises", async () => {
  const read = backend.memoryVectorListIndexes();
  const malformed = backend.memoryResourceRead({ operation: "invalid" });
  assert.ok(read instanceof Promise);
  assert.ok(malformed instanceof Promise);
  await Promise.all([
    assert.rejects(read, /No workspace is open/),
    assert.rejects(malformed, /invalid payload/),
  ]);
});

test("all typed Mastra memory commands roundtrip through the main-only N-API", async () => {
  await backend.openWorkspace(join(root, "workspace"));

  const resource = { id: "mp7b4-resource", projectId: "default-project" };
  const threadId = "mp7b4-thread";
  const messageId = "mp7b4-message";
  const indexName = "mp7b4-index";
  const wire = (value) => JSON.parse(value);

  assert.ok(wire(await backend.memoryResourceWrite({
    operation: "save", ...resource, workingMemory: "memory", metadata: {},
  })));
  assert.ok(wire(await backend.memoryResourceRead({
    operation: "get", projectId: resource.projectId,
  })));
  await backend.memoryThreadWrite({
    operation: "save",
    thread: { id: threadId, resourceId: resource.id, title: "test" },
  });
  assert.ok(wire(await backend.memoryThreadRead({
    operation: "get", threadId, resourceId: resource.id,
  })));
  await backend.memoryMessageWrite({
    operation: "save",
    messages: [{
      id: messageId,
      threadId,
      role: "user",
      createdAt: "2026-11-27T00:00:00.000Z",
      content: { text: "hello" },
    }],
  });
  assert.equal(wire(await backend.memoryMessageRead({
    operation: "byId", messageIds: [messageId],
  })).messages.length, 1);

  await backend.memoryVectorCreateIndex(indexName, 3);
  await backend.memoryVectorUpsert(indexName, [{
    id: "v1", vector: [1, 0, 0], metadata: { messageId }, messageId, projectId: resource.projectId,
  }, {
    id: "v2", vector: [0, 1, 0], metadata: { messageId }, messageId, projectId: resource.projectId,
  }]);
  assert.equal(wire(await backend.memoryVectorQuery(indexName, [1, 0, 0], 1)).length, 1);
  assert.ok(wire(await backend.memoryVectorListIndexes()).includes(indexName));
  assert.equal(wire(await backend.memoryVectorDescribeIndex(indexName)).dimension, 3);
  await backend.memoryVectorUpdate(indexName, "v1", [0, 0, 1], { messageId });
  await backend.memoryVectorDeleteMany(indexName, ["v2"]);
  await backend.memoryVectorDelete(indexName, "v1");
  await backend.memoryVectorDeleteIndex(indexName);

  assert.ok(wire(await backend.memoryObservationalMemoryRead({
    operation: "get", threadId, resourceId: resource.id,
  })) === null);
  await backend.memoryObservationalMemoryWrite({
    operation: "clear", threadId, resourceId: resource.id,
  });
  await backend.memoryMessageDelete({ messageIds: [messageId] });
  await backend.memoryThreadDelete({ threadId });
});

test("a queued N-API memory write cannot create an index in the next workspace", async () => {
  await backend.openWorkspace(join(root, "source"));
  const sourceBinding = backend.getNarrativeMaintenanceWorkspaceBinding();
  assert.ok(sourceBinding);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let opening;
  let hookError;
  let entered = false;
  let sawTarget = false;
  const hook = createHook({
    init(_id, type) {
      if (type !== "PROMISE" || entered) return;
      entered = true;
      // napi-rs creates its JS Promise before it puts the future on Tokio.
      // Open uses Native workers, so it can publish the target while the
      // originating JS call is still paused in Promise creation.
      hook.disable();
      try {
        opening = backend.openWorkspace(join(root, "target"));
        const until = performance.now() + 10_000;
        while (performance.now() < until) {
          const current = backend.getNarrativeMaintenanceWorkspaceBinding();
          if (current && current !== sourceBinding) {
            sawTarget = true;
            break;
          }
          Atomics.wait(pause, 0, 0, 1);
        }
      } catch (error) {
        // Throwing from an async hook terminates the Node test process.
        hookError = error;
      }
    },
  });

  let write;
  hook.enable();
  try {
    write = backend.memoryVectorCreateIndex("source-only", 3);
  } finally {
    hook.disable();
  }
  const [written, opened] = await Promise.allSettled([write, opening]);
  assert.ifError(hookError);
  assert.ok(sawTarget, "Native must publish the target before the queued write runs");
  assert.equal(opened.status, "fulfilled");
  assert.equal(written.status, "rejected");
  assert.match(written.reason.message, /WORKSPACE_SWITCHING/u);
  assert.ok(!JSON.parse(await backend.memoryVectorListIndexes()).includes("source-only"));
});
