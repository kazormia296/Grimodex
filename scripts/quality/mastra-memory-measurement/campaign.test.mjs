import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { anthropicTransport } from "./anthropic.mjs";
import { openLedger, previousStop, runCampaign } from "./campaign.mjs";

const model = "claude-sonnet-5-5";
const secret = "synthetic-canary-https://local.invalid/?signature=private";
const facts = { names: true, chronology: false, setting: true };
const payload = {
  system: secret,
  messages: [{ role: "user", content: secret }],
  max_tokens: 100,
};
function fixture(t, overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "mp10-measure-"));
  const file = path.join(dir, "budget.sqlite");
  const db = openLedger(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const posts = [];
  let clock = 0;
  const options = {
    db,
    limits: { model, maxInput: 100_000, maxOutput: 100 },
    now: () => clock,
    generate: async (_model, body) => {
      posts.push(body);
      clock += 10;
      return { text: secret, input: 500, output: 90 };
    },
    runSessionSample: async ({ send, role }) => {
      clock += role === "reflector" ? 20 : 5;
      await send(payload);
      return facts;
    },
    ...overrides,
  };
  return { options, posts, file };
}

test("the 20 / 5 campaign records separate provider and SessionTasks times, usage and fixture matches", async (t) => {
  const { options, posts, file } = fixture(t);
  const result = await runCampaign(options);
  assert.equal(result.stop, "complete");
  assert.equal(result.chargedInput, 12_500);
  assert.equal(posts.length, 25);
  assert.deepEqual(result.roles.observer, {
    measured: 20,
    failed: 0,
    pending: 0,
    input: 10_000,
    output: 1800,
    estimatedUsd: null,
    providerMs: { p50: 10, p95: 10 },
    sessionMs: { p50: 15, p95: 15 },
    fixtureMatches: { names: 20, chronology: 0, setting: 20 },
  });
  assert.equal(result.roles.reflector.sessionMs.p95, 30);
  assert.equal(result.roles.reflector.input, 2500);
  assert.equal(result.roles.reflector.output, 450);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(readFileSync(file).includes(secret), false);
  assert.equal((await runCampaign(options)).stop, "complete");
  assert.equal(posts.length, 25);
});

test("the next full model reservation must fit before another prompt is sent, including cache tokens", async (t) => {
  const calls = [];
  const transport = anthropicTransport(secret, async (req) => {
    calls.push(req);
    if (req.op === "models")
      return {
        models: [
          { id: model, contextLength: 900_000, maxCompletionTokens: 2000 },
        ],
      };
    return {
      providerMs: 42,
      response: {
        inputTokens: 10,
        cacheWriteTokens: 300_000,
        cacheReadTokens: 299_990,
        outputTokens: 12,
        blocks: [{ type: "text", content: secret }],
        stopReason: "end_turn",
      },
    };
  });
  const { options } = fixture(t, {
    limits: await transport.resolve(model),
    generate: transport.generate,
  });
  const result = await runCampaign(options);
  assert.equal(result.stop, "input-budget");
  assert.equal(result.chargedInput, 600_000);
  assert.deepEqual(
    calls.map((req) => [req.op, req.model, req.role]),
    [
      ["models", model, undefined],
      ["sample", model, "observer"],
    ],
  );
  assert.equal(result.roles.observer.providerMs.p50, 42);
  assert.equal((await runCampaign(options)).stop, "input-budget");
  assert.equal(calls.length, 2);
});

test("a concurrent invocation sees the committed reservation, including after an interrupted sample", async (t) => {
  const { options, file, posts } = fixture(t);
  const first = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  const pending = runCampaign({
    ...options,
    generate: async () => {
      first.resolve();
      await resumed.promise;
      throw new Error(secret);
    },
  });
  await first.promise;
  const other = openLedger(file);
  try {
    assert.equal(previousStop(other), "unfinished-or-failed");
    const concurrent = await runCampaign({ ...options, db: other });
    assert.equal(concurrent.chargedInput, 100_000);
    assert.equal(concurrent.roles.observer.pending, 1);
  } finally {
    other.close();
    resumed.resolve();
  }
  const failed = await pending;
  assert.equal(failed.roles.observer.failed, 1);
  assert.equal(failed.chargedInput, 100_000);
  const next = await runCampaign(options);
  assert.equal(next.stop, "unfinished-or-failed");
  assert.equal(posts.length, 0);
});

test("unknown usage holds the entire reservation; retries cannot generate a second request", async (t) => {
  const calls = [];
  const transport = anthropicTransport(secret, async (...args) => {
    calls.push(args);
    return {
      providerMs: 3,
      response: {
        inputTokens: 10,
        outputTokens: 3,
        blocks: [{ type: "text", content: secret }],
        stopReason: "end_turn",
      },
    };
  });
  const { options } = fixture(t, {
    generate: transport.generate,
    runSessionSample: async ({ send }) => {
      await assert.rejects(send(payload), /MISSING_TOKEN_COUNT/);
      await assert.rejects(send(payload), /SAMPLE_ALREADY_SENT/);
      return facts;
    },
  });
  const result = await runCampaign(options);
  assert.equal(result.stop, "sample-failed");
  assert.equal(result.chargedInput, 100_000);
  assert.equal(calls.length, 1);
});

test("resolution requires a current Anthropic model with both limits, rejects an endpoint, retired release, and missing metadata", async () => {
  let gets = 0;
  const transport = anthropicTransport(secret, async () => {
    gets++;
    return { models: [{ id: model, maxCompletionTokens: 100 }] };
  });
  for (const bad of [
    "claude-sonnet-4-5",
    "claude-sonnet-4-5-20250929",
    secret,
    "",
  ])
    await assert.rejects(transport.resolve(bad));
  assert.equal(gets, 0);
  await assert.rejects(transport.resolve(model), /MISSING_TOKEN_COUNT/);
  assert.equal(gets, 1);
});

test("the CLI refuses CI before keyring access or a request", () => {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(new globalThis.URL("./run-local.mjs", import.meta.url)),
      "--local-keyring",
      model,
    ],
    {
      env: { CI: "true" },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /MP10_MEASUREMENT_STOPPED/);
  assert.doesNotMatch(result.stderr, /https?:|keyring|stack/i);
});

test("the CLI worker sends one actual SDK observation, retains known usage and stops when the response is truncated", async (t) => {
  const { isolatedSample } = await import("./run-local.mjs");
  const { options, file } = fixture(t);
  let calls = 0;
  const transport = anthropicTransport(secret, async (request) => {
    calls++;
    assert.ok(request.system.includes("日本語"));
    assert.ok(request.messages.some((m) => m.content.includes("潮灯文庫")));
    assert.equal(request.model, model);
    return {
      providerMs: 15,
      response: {
        inputTokens: 30_001,
        cacheWriteTokens: 1,
        cacheReadTokens: 2,
        outputTokens: 115,
        stopReason: "max_tokens",
        blocks: [{ type: "text", content: secret }],
      },
    };
  });
  const result = await runCampaign({
    ...options,
    generate: transport.generate,
    runSessionSample: isolatedSample,
  });
  assert.equal(calls, 1);
  assert.equal(result.stop, "sample-failed");
  assert.equal(result.roles.observer.failed, 1);
  assert.equal(result.chargedInput, 30_004);
  assert.equal(result.roles.observer.input, 30_004);
  assert.equal(result.roles.observer.output, 115);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(readFileSync(file).includes(secret), false);
});

test("a process killed after dispatch cannot reclaim the reservation on its next invocation", async (t) => {
  const { options, file, posts } = fixture(t);
  const harness = new globalThis.URL("./campaign.mjs", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import process from "node:process";
    import {openLedger,runCampaign} from ${JSON.stringify(harness)};
    await runCampaign({
      db:openLedger(process.argv[1]),
      limits:{model:"claude-synthetic",maxInput:900000,maxOutput:100},
      runSessionSample:async ({send})=>send({}),
      generate:async ()=>process.exit(77),
    });
  `,
      file,
    ],
    { encoding: "utf8", env: {} },
  );
  assert.equal(child.status, 77);
  const result = await runCampaign(options);
  assert.equal(result.stop, "unfinished-or-failed");
  assert.equal(result.roles.observer.pending, 1);
  assert.equal(result.chargedInput, 900000);
  assert.equal(posts.length, 0);
});

test("reports the current Sonnet base-price estimate and stops an unlisted model before a paid sample", async () => {
  let calls = 0;
  const transport = anthropicTransport(secret, async () => {
    calls++;
    return {
      providerMs: 1,
      response: {
        inputTokens: 10_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 100,
        stopReason: "end_turn",
        blocks: [{ type: "text", content: "ok" }],
      },
    };
  });
  assert.equal(
    (await transport.generate(model, payload, "observer")).estimatedUsd,
    0.021,
  );
  await assert.rejects(
    transport.resolve("claude-synthetic"),
    /MODEL_PRICE_UNAVAILABLE/,
  );
  await assert.rejects(
    transport.generate("claude-synthetic", payload, "observer"),
    /MODEL_PRICE_UNAVAILABLE/,
  );
  assert.equal(calls, 1);
});

test("a serialized Native ChatResponse completes a real SDK measurement in its keyless worker", async (t) => {
  const { isolatedSample } = await import("./run-local.mjs");
  const native = JSON.parse(
    readFileSync(
      new globalThis.URL(
        "../../../electron/native/grimodex-node/test/fixtures/mastra-memory-measurement-reply.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const calls = [];
  const transport = anthropicTransport(secret, async (req) => {
    calls.push(req.role);
    return native;
  });
  // The next worst case will no longer fit. This sample has to succeed before the stop.
  const { options } = fixture(t, {
    limits: { model, maxInput: 1_480_000, maxOutput: 1000 },
    generate: transport.generate,
    runSessionSample: isolatedSample,
  });
  const result = await runCampaign(options);
  assert.equal(result.stop, "input-budget");
  assert.deepEqual(calls, ["observer"]);
  assert.equal(result.roles.observer.measured, 1);
  assert.deepEqual(result.roles.observer.fixtureMatches, {
    names: 1,
    chronology: 1,
    setting: 1,
  });
  assert.equal(result.roles.observer.providerMs.p50, 7);
  assert.equal(result.chargedInput, 30_004);
});
