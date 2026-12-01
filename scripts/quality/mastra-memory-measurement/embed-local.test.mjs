import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { measureEmbedding } from "./embed-local.mjs";

function setup(language) {
  const events = [];
  let time = 0;
  let calls = 0;
  const dimension = language === "ja" ? 256 : 384;
  const vectors = [Array(dimension).fill(0.5)];
  const response = { modelId: `test-${language}`, dimension, vectors };
  const backend = {
    async aiAuditAppendBatch(workspace, project, rows) {
      assert.equal(workspace, "/temp/workspace");
      assert.equal(project, "default-project");
      for (const row of rows) {
        assert.equal(row.pathId, "memory_embedding");
        events.push(row);
      }
      time += 1_000;
      return JSON.stringify({ insertedCount: rows.length });
    },
    async memoryEmbedTexts(lang, texts, audit) {
      assert.equal(lang, language);
      const dispatched = events.at(-1);
      assert.equal(dispatched.eventType, "request.dispatched");
      assert.deepEqual(audit, {
        expectedWorkspacePath: "/temp/workspace",
        projectId: "default-project",
        executionId: dispatched.executionId,
        operationId: dispatched.operationId,
        parentExecutionId: dispatched.parentExecutionId,
      });
      assert.deepEqual(events.at(-2).payload.request, {
        language,
        texts,
        inputSha256: createHash("sha256")
          .update(JSON.stringify([language, texts]))
          .digest("hex"),
      });
      // Non-monotonic samples make inclusion of the first call and incorrect percentile ranks visible.
      time += calls === 0 ? 900 : 21 - calls;
      calls++;
      return JSON.stringify(response);
    },
  };
  return { backend, events, response, now: () => time };
}

for (const [language, dimension, chars] of [
  ["ja", 256, 46],
  ["en", 384, 114],
]) {
  test(`reports only ${language} native latency, excluding audit and the first call from warm statistics`, async () => {
    const { backend, events, now } = setup(language);
    assert.deepEqual(
      await measureEmbedding(backend, "/temp/workspace", language, now),
      {
        language,
        dimension,
        chars,
        modelId: `test-${language}`,
        nWarm: 20,
        firstMs: 900,
        warmP50Ms: 10.5,
        warmP95Ms: 19,
      },
    );
    const ids = new Set(events.map((row) => row.executionId));
    assert.equal(ids.size, 21);
    for (const id of ids) {
      assert.deepEqual(
        events
          .filter((row) => row.executionId === id)
          .map((row) => row.eventType),
        [
          "execution.started",
          "request.prepared",
          "request.dispatched",
          "response.completed",
          "execution.succeeded",
        ],
      );
    }
  });
}

test("a rejected audit receipt prevents inference and an invalid model reply closes the sample as failed", async () => {
  const denied = setup("ja");
  denied.backend.aiAuditAppendBatch = async () => '{"insertedCount":0}';
  denied.backend.memoryEmbedTexts = assert.fail;
  await assert.rejects(
    measureEmbedding(denied.backend, "/temp/workspace", "ja", denied.now),
    /EMBED_AUDIT_INCOMPLETE/,
  );

  const broken = setup("ja");
  broken.response.vectors[0].pop();
  await assert.rejects(
    measureEmbedding(broken.backend, "/temp/workspace", "ja", broken.now),
    /MEMORY_EMBED_INVALID_RESPONSE/,
  );
  assert.deepEqual(
    broken.events.map((row) => row.eventType),
    [
      "execution.started",
      "request.prepared",
      "request.dispatched",
      "execution.failed",
    ],
  );
});
