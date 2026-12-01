import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  comparisonCapture,
  compareSyntheticOutputs,
  saveSyntheticOutput,
} from "./compare-local.mjs";
import { openLedger, previousStop, runCampaign } from "./campaign.mjs";
import { isolatedSample } from "./run-local.mjs";
import { fixtureReference, referenceHash } from "./fixture-reference.mjs";

const model = "claude-haiku-5-5";
const japanese =
  "<observations>\n* 🟡 澪奈と遠矢が潮灯文庫で朝鐘、昼舟、宵灯の順に出会った。\n</observations>";
const sdk = "<observations>\n* 🟡 合成会話の登場人物は澪奈。\n</observations>";
const matches = { names: true, chronology: true, setting: true };
function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "mp10-comparison-"));
  const db = openLedger(path.join(dir, "campaign.sqlite"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, capture: comparisonCapture(dir) };
}
function row(arm, changes = {}) {
  return {
    role: "observer",
    index: 0,
    model,
    arm,
    inputHash: "1".repeat(64),
    referenceHash: referenceHash(fixtureReference(0)),
    output: arm === "sdk" ? sdk : japanese,
    matches,
    ...changes,
  };
}

test("the existing paid slots pair identical real SDK inputs and keep only successful synthetic output", async (t) => {
  const { dir, db, capture } = setup(t);
  const calls = [];
  const result = await runCampaign({
    db,
    capture,
    limits: { model, maxInput: 1_250_000, maxOutput: 777 },
    runSessionSample: isolatedSample,
    async generate(name, request, role) {
      assert.equal(name, model);
      const withJapanese = request.system.includes("日本語の創作小説");
      calls.push({ request, role, withJapanese });
      return { text: withJapanese ? japanese : sdk, input: 40_000, output: 88 };
    },
  });
  // Seven admissions; the next full reservation does not fit the original cap.
  assert.equal(result.stop, "input-budget");
  assert.equal(result.chargedInput, 280_000);
  assert.equal(calls.length, 7);
  for (const [role, first, second] of [
    ["observer", 0, 2],
    ["reflector", 1, 6],
  ]) {
    assert.equal(calls[first].role, role);
    assert.equal(calls[second].role, role);
    const withRequest = calls[first].request;
    const withoutRequest = calls[second].request;
    assert.deepEqual(withRequest.messages, withoutRequest.messages);
    assert.equal(withRequest.max_tokens, withoutRequest.max_tokens);
    const ordinary = await isolatedSample({
      role,
      index: 0,
      model,
      maxTokens: 777,
      send: async (request) => {
        assert.deepEqual(request, withRequest);
        return japanese;
      },
    });
    assert.deepEqual(ordinary, matches);
    assert.equal(
      withRequest.system.split("\n\n=== CUSTOM INSTRUCTIONS ===\n\n")[0],
      withoutRequest.system,
    );
    assert.ok(
      withRequest.system.endsWith("SDK指定のタグ名は変更しないでください。"),
    );
    const pair = compareSyntheticOutputs(dir, role, 0);
    assert.equal(pair.status, "paired");
    assert.equal(pair.model, model);
    assert.equal(pair.japanese.output, japanese);
    assert.equal(pair.sdk.output, sdk);
    assert.deepEqual(pair.japanese.matches, matches);
    assert.deepEqual(pair.sdk.matches, {
      names: false,
      chronology: false,
      setting: false,
    });
    assert.match(pair.expected.events[1], /遠矢.*見取り図/);
  }
  const name = path.join(dir, "synthetic-outputs", "observer-0-japanese.json");
  const contents = readFileSync(name, "utf8");
  assert.doesNotMatch(
    contents,
    /CUSTOM INSTRUCTIONS|第1場の相談|合成会話の登場人物|青い鍵を預かり/,
  );
  assert.equal(
    readFileSync(path.join(dir, "campaign.sqlite")).includes(japanese),
    false,
  );
  if (process.platform !== "win32")
    assert.equal(statSync(name).mode & 0o777, 0o600);
  assert.deepEqual(compareSyntheticOutputs(dir, "observer", 2).missing, [
    "sdk",
  ]);
});

test("unpaired prior default slots, a different model and stopped budgets cannot produce a comparison send", async (t) => {
  const { dir, db, capture } = setup(t);
  const run = (limits, keep) =>
    runCampaign({
      db,
      limits,
      capture: keep ? capture : undefined,
      runSessionSample: async ({ send }) => {
        await send({});
        return matches;
      },
      generate: async () => ({ text: "synthetic", input: 10, output: 1 }),
    });
  // One ordinary admitted sample, with no file. The next same-role comparison cannot use that response.
  const defaults = await run(
    { model, maxInput: 1_499_995, maxOutput: 20 },
    false,
  );
  assert.equal(defaults.roles.observer.measured, 1);
  assert.equal(previousStop(db, "claude-other"), "model-changed");
  assert.ok(!readdirSync(dir).includes("synthetic-outputs"));
  assert.deepEqual(compareSyntheticOutputs(dir, "observer", 0).missing, [
    "japanese",
    "sdk",
  ]);
  assert.equal(
    (await run({ model: "claude-other", maxInput: 1, maxOutput: 20 }, true))
      .stop,
    "model-changed",
  );
  // Make the next slot an observer, after one existing reflector slot from the original schedule.
  db.prepare(
    "INSERT INTO samples(slot,role,model,status,charged) VALUES(1,'reflector',?,'ok',10)",
  ).run(model);
  assert.equal(
    (await run({ model, maxInput: 1, maxOutput: 20 }, true)).stop,
    "pair-unavailable",
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM samples").get().n, 2);

  // Reproduce the measured remaining budget. No reservation, provider call or output file follows.
  db.exec("UPDATE samples SET charged=530336 WHERE slot=0");
  assert.equal(
    (await run({ model, maxInput: 1_000_000, maxOutput: 20 }, true)).stop,
    "input-budget",
  );
  assert.equal(
    db.prepare("SELECT sum(charged) AS n FROM samples").get().n,
    530_346,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM samples").get().n, 2);
  assert.ok(!readdirSync(dir).includes("synthetic-outputs"));
});

test("offline pairing rejects mixed model/context and never stores unknown fields or overwrites an output", (t) => {
  const { dir } = setup(t);
  const a = row("japanese");
  assert.throws(() =>
    saveSyntheticOutput(dir, { ...a, key: "secret", messages: ["prompt"] }),
  );
  saveSyntheticOutput(dir, a);
  assert.throws(() =>
    saveSyntheticOutput(dir, { ...a, output: "replacement" }),
  );
  assert.deepEqual(compareSyntheticOutputs(dir, "observer", 0).missing, [
    "sdk",
  ]);
  for (const changes of [
    { model: "claude-other" },
    { inputHash: "2".repeat(64) },
    { referenceHash: "3".repeat(64) },
  ]) {
    saveSyntheticOutput(dir, row("sdk", changes));
    assert.throws(
      () => compareSyntheticOutputs(dir, "observer", 0),
      /COMPARISON_INPUT_MISMATCH/,
    );
    unlinkSync(path.join(dir, "synthetic-outputs", "observer-0-sdk.json"));
  }
  saveSyntheticOutput(dir, row("sdk"));
  assert.equal(
    compareSyntheticOutputs(dir, "observer", 0).japanese.output,
    japanese,
  );
  assert.throws(() => compareSyntheticOutputs(dir, "../bad", 0));
  // Missing or corrupt media cannot cause the collector to send to fill it.
  writeFileSync(
    path.join(dir, "synthetic-outputs", "observer-0-japanese.json"),
    "truncated",
  );
  assert.throws(() => compareSyntheticOutputs(dir, "observer", 0));
});

test("the SDK comparison rejects a changed effective prompt before the synthetic provider is called", async () => {
  let sends = 0;
  await assert.rejects(
    isolatedSample({
      role: "reflector",
      index: 0,
      model,
      maxTokens: 777,
      comparisonArm: "sdk",
      expectedInputHash: "0".repeat(64),
      send: async () => {
        sends++;
        return sdk;
      },
    }),
  );
  assert.equal(sends, 0);
});

test("a capture failure after charging does not reclassify or resend the successful sample", async (t) => {
  const { db, dir, capture } = setup(t);
  let sends = 0;
  const limits = { model, maxInput: 1_499_999, maxOutput: 20 };
  const opts = {
    db,
    limits,
    runSessionSample: async ({ send }) => {
      await send({});
      return matches;
    },
    generate: async () => {
      sends++;
      return { text: "successful synthetic output", input: 50, output: 2 };
    },
  };
  const first = await runCampaign({ ...opts, capture });
  assert.equal(first.stop, "output-save-failed");
  assert.equal(first.roles.observer.measured, 1);
  assert.equal(first.chargedInput, 50);
  assert.equal((await runCampaign(opts)).stop, "input-budget");
  assert.equal(sends, 1);
  assert.ok(!readdirSync(dir).includes("synthetic-outputs"));
});

test("a mismatched pair seen before dispatch consumes zero, while an uncertain paid reply keeps its reservation", async (t) => {
  const { db, dir, capture } = setup(t);
  const first = row("japanese");
  saveSyntheticOutput(dir, first);
  db.prepare(
    "INSERT INTO samples(slot,role,model,status,charged,input,output) VALUES(0,'observer',?,'ok',20000,20000,1),(1,'reflector',?,'ok',30000,30000,1)",
  ).run(model, model);
  const opts = {
    db,
    limits: { model, maxInput: 1_000_000, maxOutput: 123 },
    capture,
    runSessionSample: isolatedSample,
    generate: assert.fail,
  };
  const result = await runCampaign(opts);
  assert.equal(result.stop, "comparison-input-mismatch");
  assert.equal(result.chargedInput, 50000);
  const last = db
    .prepare("SELECT charged,input,output,status FROM samples WHERE slot=2")
    .get();
  assert.deepEqual(
    { ...last },
    { charged: 0, input: 0, output: 0, status: "failed" },
  );
  async function stopAfterReopen(directory) {
    const reopened = openLedger(path.join(directory, "campaign.sqlite"));
    try {
      return (await runCampaign({ ...opts, db: reopened })).stop;
    } finally {
      reopened.close();
    }
  }
  assert.equal(await stopAfterReopen(dir), "unfinished-or-failed");

  const other = setup(t);
  const uncertain = await runCampaign({
    ...opts,
    db: other.db,
    capture: other.capture,
    runSessionSample: ({ send }) => send({}),
    generate: async () => {
      throw new Error("COMPARISON_INPUT_MISMATCH");
    },
  });
  assert.equal(uncertain.stop, "sample-failed");
  assert.equal(uncertain.chargedInput, 1_000_000);
  assert.equal(await stopAfterReopen(other.dir), "unfinished-or-failed");
});

test("a changed fixture reference stops the matching slot before reservation", (t) => {
  const { dir, capture } = setup(t);
  saveSyntheticOutput(dir, row("japanese", { referenceHash: "2".repeat(64) }));
  assert.deepEqual(
    capture.prepare({ slot: 2, role: "observer", index: 1 }, model),
    { stop: "pair-unavailable" },
  );
});

test("the local read-only CLI compares without the ledger, and a changed model stops before key or model lookup", (t) => {
  const { dir } = setup(t);
  const local = path.join(
    dir,
    ".local",
    "state",
    "grimodex",
    "mastra-mp10-u14",
  );
  const quoted = japanese + '\n書庫の鍵は "青" と書いた。';
  saveSyntheticOutput(
    local,
    row("japanese", { output: quoted + "\u001b[31m" }),
  );
  saveSyntheticOutput(local, row("sdk"));
  const init = path.join(dir, "isolated #cli.mjs");
  // Only the synthetic home and terminal are supplied. Abort before any key reader or provider can load.
  writeFileSync(
    init,
    `
    import os from 'node:os';
    import process from 'node:process';
    import { registerHooks, syncBuiltinESMExports } from 'node:module';
    os.userInfo = () => ({homedir:process.env.FIXTURE_DIR});
    syncBuiltinESMExports();
    Object.defineProperty(process.stdin, 'isTTY', {value:true});
    Object.defineProperty(process.stdout, 'isTTY', {value:true});
    globalThis.fetch = () => { throw new Error('unexpected network'); };
    registerHooks({resolve(specifier,context,next){
      if(/rust-driver|key-source/.test(specifier) ||
          (process.env.READ_ONLY && /campaign\\.mjs|anthropic\\.mjs|session\\.mjs/u.test(specifier))) {
        throw new Error('unexpected import');
      }
      return next(specifier,context);
    }});
  `,
  );
  const cli = (entry, args, env = {}) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(init).href,
        path.join(import.meta.dirname, entry),
        ...args,
      ],
      { env: { FIXTURE_DIR: dir, ...env }, encoding: "utf8" },
    );
  const view = cli("compare-local.mjs", ["observer", "0"], { READ_ONLY: "1" });
  assert.equal(view.status, 0, view.stderr);
  assert.ok(view.stdout.includes("合成試料の出来事"));
  assert.ok(view.stdout.includes("日本語の追記あり"));
  assert.ok(view.stdout.includes("追記なし"));
  assert.ok(view.stdout.includes(quoted));
  assert.ok(!view.stdout.includes("\u001b"));
  assert.ok(view.stdout.includes(sdk));
  assert.deepEqual(readdirSync(local), ["synthetic-outputs"]);

  const localLedger = openLedger(path.join(local, "campaign.sqlite"));
  localLedger
    .prepare(
      "INSERT INTO samples(slot,role,model,status,charged) VALUES(0,'observer',?,'ok',530346)",
    )
    .run(model);
  localLedger.close();
  const changed = cli("run-local.mjs", [
    "--local-keyring",
    "claude-different",
    "--save-synthetic-comparison",
  ]);
  assert.equal(changed.status, 1);
  assert.equal(JSON.parse(changed.stdout).stop, "model-changed");
  assert.equal(JSON.parse(changed.stdout).chargedInput, 530_346);
});
