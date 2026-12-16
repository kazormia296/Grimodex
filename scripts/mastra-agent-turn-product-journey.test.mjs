import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { URL } from "node:url";

import {
  PRODUCT_CONTRACT_REQUIREMENTS,
  PRODUCT_DOMAIN_RULES,
  PRODUCT_JOURNEY_CATALOG,
} from "../electron/scripts/product-journey-catalog.mjs";
import { selectProductJourneys } from "../electron/scripts/product-journey-impact.mjs";
import { PRODUCT_JOURNEYS } from "../electron/scripts/product-journeys.mjs";
import { FIXED_PRODUCT_JOURNEY_SHARDS } from "../electron/scripts/product-journey-shards.mjs";
import {
  CANCEL_COMMAND,
  MASTRA_AGENT_TURN_JOURNEY_ID as ID,
  MASTRA_GATE_NONCE_ENV,
  MASTRA_GATE_OWNER_TOKEN,
  MASTRA_GATE_OWNER_TOKEN_ENV,
  START_COMMAND,
  assertRefusal,
  createMastraAgentTurnJourney,
  startRequest,
  withMastraGateEnvironment,
  annotateOpenTimeout,
  lastWorkspaceOpenPhase,
  workspaceOpenHydrated,
} from "../electron/scripts/mastra-agent-turn-product-journey.mjs";

const CONTRACT = "mastra:agent-turn-gate-load-audit";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the journey is a required catalog entry with its own contract, in the fixed shards and the runner's list", () => {
  assert.equal(ID, "mastra-agent-turn-gate-load-audit");
  const entry = PRODUCT_JOURNEY_CATALOG.find((row) => row.id === ID);
  assert.ok(entry);
  assert.deepEqual(entry.contracts, [CONTRACT]);
  assert.deepEqual(entry.capabilities, ["electron", "napi"]);
  assert.notEqual(entry.required, false);
  assert.ok(
    PRODUCT_CONTRACT_REQUIREMENTS.some(
      (requirement) => requirement.id === CONTRACT,
    ),
  );
  assert.equal(
    FIXED_PRODUCT_JOURNEY_SHARDS.flat().filter((id) => id === ID).length,
    1,
  );
  assert.equal(
    PRODUCT_JOURNEYS.filter((journey) => journey.id === ID).length,
    1,
  );
});

test("a change of the owner, the loader, the wire or the journey selects it", () => {
  for (const changed of [
    "electron/main/mastraTurnOwner.ts",
    "electron/main/mastraAgentLoader.ts",
    "electron/main/mastraAgentTurnGate.ts",
    "electron/main/mastra/agentRuntime.ts",
    "electron/shared/mastraAgentTurnWire.ts",
  ]) {
    const selection = selectProductJourneys({
      catalog: PRODUCT_JOURNEY_CATALOG,
      domainRules: PRODUCT_DOMAIN_RULES,
      changedPaths: [changed],
    });
    assert.ok(
      selection.journeyIds.includes(ID),
      `${changed} must select ${ID}`,
    );
    assert.equal(selection.fallback, false);
  }
  for (const changedPath of [
    "electron/scripts/mastra-agent-turn-product-journey.mjs",
    "scripts/mastra-agent-turn-product-journey.test.mjs",
  ]) {
    const selected = selectProductJourneys({
      catalog: PRODUCT_JOURNEY_CATALOG,
      domainRules: PRODUCT_DOMAIN_RULES,
      changedPaths: [changedPath],
    });
    assert.equal(
      selected.fallback,
      false,
      `${changedPath} is a known infrastructure path`,
    );
  }
});

test("the seam names and the wire are the product's: the gate file and the wire file are read, not copied", () => {
  const gate = read("electron/main/mastraAgentTurnGate.ts");
  assert.ok(gate.includes(`"${MASTRA_GATE_OWNER_TOKEN_ENV}"`));
  assert.ok(gate.includes(`"${MASTRA_GATE_NONCE_ENV}"`));
  assert.ok(gate.includes(`"${MASTRA_GATE_OWNER_TOKEN}"`));
  const wire = read("electron/shared/mastraAgentTurnWire.ts");
  assert.ok(wire.includes(`"${START_COMMAND}"`));
  assert.ok(wire.includes(`"${CANCEL_COMMAND}"`));
  // The request has exactly the wire's ten keys.
  const keys = /const START_KEYS = \[([^\]]*)\]/
    .exec(wire)?.[1]
    ?.split(",")
    .map((key) => key.trim().replace(/"/g, ""))
    .filter(Boolean);
  assert.deepEqual(Object.keys(startRequest()).sort(), [...keys].sort());
});

test("the gate's seam variables are set only while the launch runs, and need CI=true", async () => {
  const env = { CI: "true", [MASTRA_GATE_OWNER_TOKEN_ENV]: "previous" };
  let seen;
  const result = await withMastraGateEnvironment(async () => {
    seen = { ...env };
    return "launched";
  }, env);
  assert.equal(result, "launched");
  assert.equal(seen[MASTRA_GATE_OWNER_TOKEN_ENV], MASTRA_GATE_OWNER_TOKEN);
  assert.match(
    seen[MASTRA_GATE_NONCE_ENV],
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  // Restored: the previous value stays, the nonce is gone.
  assert.equal(env[MASTRA_GATE_OWNER_TOKEN_ENV], "previous");
  assert.equal(MASTRA_GATE_NONCE_ENV in env, false);
  // Restored on a failed launch too.
  await assert.rejects(
    withMastraGateEnvironment(async () => {
      throw new Error("launch failed");
    }, env),
    /launch failed/,
  );
  assert.equal(MASTRA_GATE_NONCE_ENV in env, false);
  // No CI: refused up front, with nothing set.
  const noCi = {};
  await assert.rejects(
    withMastraGateEnvironment(async () => "x", noCi),
    /needs CI=true/,
  );
  assert.deepEqual(noCi, {});
});

test("assertRefusal accepts exactly the typed refusal", () => {
  assertRefusal(
    { status: "refused", command: "start", reason: "invalid" },
    "start",
    "invalid",
  );
  for (const wrong of [
    { status: "refused", command: "start", reason: "busy" },
    { status: "refused", command: "cancel", reason: "invalid" },
    { status: "refused", command: "start", reason: "invalid", extra: 1 },
    { status: "completed" },
  ]) {
    assert.throws(() => assertRefusal(wrong, "start", "invalid"));
  }
});

test("the journey drives Main's IPC directly and reaches key resolution without sending", () => {
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  assert.match(source, /harness\.invokeOk\(page, "db_execute"/);
  assert.match(source, /no-key-no-rows/);
  assert.match(source, /No API key configured for anthropic/);
  const journey = createMastraAgentTurnJourney({
    configureWorkspace: async () => {},
  });
  assert.equal(journey.id, ID);
  assert.equal(typeof journey.run, "function");
});

test("the first audit read waits for this path's open to hydrate, and for nothing earlier", () => {
  const workspace = "/tmp/grimodex-product-x/mastra-agent-turn-gate-load-audit";
  const event = (fields) => ({
    schemaVersion: 1,
    transitionId: "workspace:t1",
    sequence: 0,
    timestampMs: 0,
    kind: "workspace",
    phase: "new-scope-hydrated",
    from: { workspacePath: null },
    to: { workspacePath: workspace },
    ...fields,
  });
  assert.equal(workspaceOpenHydrated([], workspace), false);
  assert.equal(workspaceOpenHydrated(null, workspace), false);
  assert.equal(
    workspaceOpenHydrated(
      [
        event({ phase: "switch-requested", sequence: 0 }),
        event({ phase: "quiescence-started", sequence: 1 }),
        event({ phase: "authority-commit", sequence: 2 }),
      ],
      workspace,
    ),
    false,
  );
  assert.equal(
    workspaceOpenHydrated([event({ kind: "project" })], workspace),
    false,
  );
  assert.equal(
    workspaceOpenHydrated(
      [event({ to: { workspacePath: `${workspace}-other` } })],
      workspace,
    ),
    false,
  );
  assert.equal(workspaceOpenHydrated([event({})], workspace), true);
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  assert.match(source, /harness\.readLifecycleTrace\(page\)/);
  assert.match(source, /waitForAuditRows\(harness, gate\.page, workspace\)/);
});

test("a timeout of the first audit read names the last phase the switch reached", () => {
  const workspace = "/tmp/grimodex-product-x/mastra-agent-turn-gate-load-audit";
  const event = (fields) => ({
    schemaVersion: 1,
    transitionId: "workspace:t1",
    sequence: 0,
    timestampMs: 0,
    kind: "workspace",
    phase: "switch-requested",
    from: { workspacePath: null },
    to: { workspacePath: workspace },
    ...fields,
  });
  assert.equal(lastWorkspaceOpenPhase([], workspace), null);
  assert.equal(lastWorkspaceOpenPhase(null, workspace), null);
  assert.equal(
    lastWorkspaceOpenPhase(
      [
        event({ phase: "switch-requested", sequence: 0 }),
        event({ phase: "quiescence-started", sequence: 1 }),
        event({ kind: "project", phase: "authority-commit", sequence: 2 }),
        event({
          phase: "new-scope-hydrated",
          sequence: 3,
          to: { workspacePath: `${workspace}-other` },
        }),
      ],
      workspace,
    ),
    "quiescence-started",
  );
  const timeout = new Error(
    "timeout waiting for the opened workspace answers the audit read: phase=product-journey requestId=r1",
  );
  assert.equal(
    annotateOpenTimeout(timeout, "quiescence-started").message,
    "timeout waiting for the opened workspace answers the audit read: phase=product-journey requestId=r1 (last workspace lifecycle phase: quiescence-started)",
  );
  assert.equal(
    annotateOpenTimeout(
      new Error("timeout waiting for x: phase=p requestId=r"),
      null,
    ).message,
    "timeout waiting for x: phase=p requestId=r (last workspace lifecycle phase: none seen)",
  );
  assert.equal(
    annotateOpenTimeout(new Error("operation aborted"), "quiescence-started")
      .message,
    "operation aborted",
  );
  assert.equal(
    annotateOpenTimeout("timeout waiting for x", "p"),
    "timeout waiting for x",
  );
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  assert.match(source, /annotateOpenTimeout\(error, lastPhase\)/);
});
