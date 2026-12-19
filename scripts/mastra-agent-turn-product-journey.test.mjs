import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import process from "node:process";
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
  AUDIT_DECISION_BUDGET_MS,
  AUDIT_WAIT_BACKSTOP_MS,
  STARTUP_OPEN_BACKSTOP_MS,
  STARTUP_OPEN_DECISION_BUDGET_MS,
  closeGateApp,
  lastWorkspaceOpenPhase,
  failureWords,
  gateStateSince,
  markWords,
  quiescenceStateSince,
  switchFailureSince,
  waitForAuditRows,
  waitForExternalWriteFeedSettled,
  waitForStartupOpenHydrated,
  workspaceOpenHydrated,
  EXTERNAL_WRITE_FEED_SETTLED_MARK,
  EXTERNAL_WRITE_FEED_STARTED_MARK,
  FEED_SETTLE_BACKSTOP_MS,
  FEED_SETTLE_DECISION_BUDGET_MS,
  FEED_SETTLE_SAMPLE_MS,
} from "../electron/scripts/mastra-agent-turn-product-journey.mjs";
import { waitUntil } from "../electron/scripts/product-journey-harness.mjs";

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
  assert.match(
    source,
    /waitForAuditRows\(harness, gate\.page, workspace,\s*\{\s*marksBaseline,\s*traceBaseline,?\s*\}\)/u,
  );
});

const SWITCH_FAILURE = Object.freeze({
  outcome: "threw",
  errorName: "StrictQuiescenceError",
  errorCode: "WORKSPACE_SWITCHING",
  errorKind: "other",
  view: "launcher",
  switchInProgress: false,
  leaseAcquired: true,
  projectLoadGateAcquired: true,
  nativeOpenRequested: false,
  swapDone: false,
  saveRefused: false,
  panelCloseBlocked: false,
});

test("switchFailureSince reads a failure only as this run's own switch", () => {
  const reported = workspaceEvent({
    transitionId: "workspace:new",
    phase: "switch-failed",
    failure: SWITCH_FAILURE,
  });
  assert.deepEqual(
    switchFailureSince([reported], AUDIT_WORKSPACE, []),
    SWITCH_FAILURE,
  );
  // A transition the baseline already had is an earlier switch, not this run's.
  assert.equal(
    switchFailureSince([reported], AUDIT_WORKSPACE, ["workspace:new"]),
    null,
  );
  // Without a baseline nothing is proven, so no failure is reported.
  assert.equal(switchFailureSince([reported], AUDIT_WORKSPACE, null), null);
  // A newer event on the path makes the failure stale: the newest event decides.
  const later = workspaceEvent({
    transitionId: "workspace:later",
    phase: "switch-requested",
  });
  assert.equal(
    switchFailureSince([reported, later], AUDIT_WORKSPACE, []),
    null,
  );
  // Another path's failure is not this path's.
  assert.equal(
    switchFailureSince(
      [
        workspaceEvent({
          transitionId: "workspace:other",
          phase: "switch-failed",
          to: { workspacePath: `${AUDIT_WORKSPACE}-other` },
          failure: SWITCH_FAILURE,
        }),
      ],
      AUDIT_WORKSPACE,
      [],
    ),
    null,
  );
  // A failure event without detail still counts, as an empty report.
  assert.deepEqual(
    switchFailureSince(
      [
        workspaceEvent({
          transitionId: "workspace:bare",
          phase: "switch-failed",
        }),
      ],
      AUDIT_WORKSPACE,
      [],
    ),
    {},
  );
});

test("gateStateSince reads only the fixed gate marks after the baseline", () => {
  const enter = "grimodex.workspaceOpen.gate.enter";
  const exit = "grimodex.workspaceOpen.gate.exit";
  const start = "grimodex.workspaceOpen.start";
  assert.equal(gateStateSince([], 0), "none");
  assert.equal(gateStateSince([enter], 0), "entered");
  assert.equal(gateStateSince([enter, exit], 0), "exited");
  // A gate before the baseline never counts, and the latest entry decides.
  assert.equal(gateStateSince([enter, exit, start], 2), "none");
  assert.equal(gateStateSince([enter, exit, enter], 0), "entered");
  assert.equal(gateStateSince([enter], 2), "reset");
  assert.equal(gateStateSince(null, 0), "?");
  assert.equal(
    markWords([enter], 0),
    "openStart=n projectGate=entered marks=1",
  );
  assert.equal(
    markWords([enter, exit, start], 0),
    "openStart=y projectGate=exited marks=3",
  );
});

test("markWords and failureWords print fixed words only, never a message or a path", () => {
  const start = "grimodex.workspaceOpen.start";
  assert.equal(markWords([start], 0), "openStart=y projectGate=none marks=1");
  assert.equal(
    markWords(["grimodex.quiescence.start", start], 1),
    "openStart=y projectGate=none marks=1",
  );
  assert.equal(
    markWords(["grimodex.quiescence.start"], 0),
    "openStart=n projectGate=none marks=1",
  );
  assert.equal(markWords(null, 0), "openStart=? projectGate=? marks=?");
  assert.equal(markWords([start], 2), "openStart=? projectGate=? marks=reset");
  assert.equal(
    failureWords(SWITCH_FAILURE),
    "outcome=threw error=StrictQuiescenceError/WORKSPACE_SWITCHING errorKind=other view=launcher switching=n lease=y gate=y native=n swap=n saveRefused=n panelCloseBlocked=n",
  );
  // A name or code outside the fixed charset is printed as `-`, not read out.
  assert.equal(
    failureWords({ errorName: "x /tmp/secret", errorCode: "A B" }),
    "outcome=- error=-/- errorKind=- view=- switching=? lease=? gate=? native=? swap=? saveRefused=? panelCloseBlocked=?",
  );
});

test("quiescenceStateSince says reset when the marks shrank below the baseline", () => {
  assert.equal(quiescenceStateSince(["grimodex.quiescence.start"], 2), "reset");
});

test("waitForAuditRows fails at once, with its own code, when this run's switch ended without hydrating", async () => {
  const events = [
    workspaceEvent({
      transitionId: "workspace:new",
      phase: "switch-requested",
    }),
    workspaceEvent({
      transitionId: "workspace:new",
      sequence: 1,
      phase: "quiescence-started",
    }),
    workspaceEvent({
      transitionId: "workspace:fail",
      phase: "switch-failed",
      failure: SWITCH_FAILURE,
    }),
  ];
  let decisions = 0;
  const harness = {
    readLifecycleTrace: async () => events,
    // The real waitUntil resolves with the predicate's first truthy value.
    waitUntil: async (predicate) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        decisions += 1;
        const outcome = await predicate();
        if (outcome) return outcome;
      }
      throw new Error("predicate never decided");
    },
    invokeOk: async () => ({ rows: [] }),
  };
  const page = { evaluate: async () => [] };
  await assert.rejects(
    waitForAuditRows(harness, page, AUDIT_WORKSPACE, {
      marksBaseline: 0,
      traceBaseline: [],
    }),
    /^Error: SWITCH_OPEN_ENDED_NOT_HYDRATED: phase=switch-failed quiescence=none read=none outcome=threw error=StrictQuiescenceError\/WORKSPACE_SWITCHING /u,
  );
  // It decided at the first read, not after the budget.
  assert.equal(decisions, 1);
});

test("waitForAuditRows keeps waiting when the failure was in the baseline", async () => {
  const events = [
    workspaceEvent({
      transitionId: "workspace:old",
      phase: "switch-failed",
      failure: SWITCH_FAILURE,
    }),
  ];
  const harness = {
    readLifecycleTrace: async () => events,
    waitUntil: async (predicate) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await predicate();
        if (outcome) return outcome;
      }
      throw new Error("predicate never decided");
    },
    invokeOk: async () => ({ rows: [] }),
  };
  await assert.rejects(
    waitForAuditRows(harness, { evaluate: async () => [] }, AUDIT_WORKSPACE, {
      marksBaseline: 0,
      traceBaseline: ["workspace:old"],
    }),
    /predicate never decided/u,
  );
});

test("waitForAuditRows reads a hydrated switch as a success even with a failure event on the path", async () => {
  const events = [
    workspaceEvent({
      transitionId: "workspace:old",
      phase: "switch-failed",
      failure: SWITCH_FAILURE,
    }),
    workspaceEvent({
      transitionId: "workspace:new",
      phase: "new-scope-hydrated",
    }),
  ];
  const harness = {
    readLifecycleTrace: async () => events,
    waitUntil: async (predicate) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const outcome = await predicate();
        if (outcome) return outcome;
      }
      throw new Error("predicate never decided");
    },
    invokeOk: async () => ({ rows: [] }),
  };
  assert.deepEqual(
    await waitForAuditRows(
      harness,
      { evaluate: async () => [] },
      AUDIT_WORKSPACE,
      {
        marksBaseline: 0,
        traceBaseline: [],
      },
    ),
    [],
  );
});

test("waitForAuditRows keeps the budget's own code when no failure was reported", async () => {
  const harness = {
    readLifecycleTrace: async () => [],
    waitUntil: async (predicate) => {
      const outcome = await predicate();
      if (outcome) return outcome;
      throw new Error("predicate never decided");
    },
    invokeOk: async () => ({ rows: [] }),
  };
  await assert.rejects(
    waitForAuditRows(harness, { evaluate: async () => [] }, AUDIT_WORKSPACE, {
      budgetMs: 0,
      marksBaseline: 0,
      traceBaseline: [],
    }),
    /^Error: SWITCH_NOT_HYDRATED: phase=none quiescence=none read=none openStart=n projectGate=none marks=0$/u,
  );
});

test("lastWorkspaceOpenPhase reads the newest phase of this path's transition", () => {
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
});

test("the audit wait keeps its 30 s decision budget, and its harness backstop stays above it", () => {
  assert.equal(AUDIT_DECISION_BUDGET_MS, 30_000);
  assert.ok(AUDIT_WAIT_BACKSTOP_MS > AUDIT_DECISION_BUDGET_MS);
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  assert.doesNotMatch(source, /annotateOpenTimeout/u);
  assert.match(source, /await closeGateApp\(harness, gate, journeyFailed\)/u);
});

test("quiescenceStateSince reads only the switch's own run: its open stage, or how it ended", () => {
  const start = "grimodex.quiescence.start";
  const complete = "grimodex.quiescence.complete";
  const failed = "grimodex.quiescence.failed";
  const stage = (name, kind) => `grimodex.quiescence.${name}.${kind}`;
  assert.equal(quiescenceStateSince([], 0), "none");
  // An earlier run's marks, before the baseline, never count.
  assert.equal(quiescenceStateSince([start, complete], 2), "none");
  assert.equal(
    quiescenceStateSince(
      [start, complete, start, stage("autosave", "start")],
      2,
    ),
    "open:autosave",
  );
  assert.equal(
    quiescenceStateSince(
      [
        start,
        stage("ai-executions", "start"),
        stage("ai-executions", "complete"),
        stage("autosave", "start"),
      ],
      0,
    ),
    "open:autosave",
  );
  assert.equal(quiescenceStateSince([start], 0), "between-stages");
  assert.equal(
    quiescenceStateSince(
      [start, stage("autosave", "start"), stage("autosave", "complete")],
      0,
    ),
    "between-stages",
  );
  assert.equal(
    quiescenceStateSince(
      [start, stage("autosave", "start"), stage("autosave", "failed"), failed],
      0,
    ),
    "failed:autosave",
  );
  assert.equal(
    quiescenceStateSince([start, stage("timelapse", "start"), complete], 0),
    "complete",
  );
  // A name outside the fixed stages is not read as a stage.
  assert.equal(
    quiescenceStateSince([start, "grimodex.quiescence.not-a-stage.start"], 0),
    "between-stages",
  );
  assert.equal(
    quiescenceStateSince([start, stage("autosave", "start")], null),
    "unreadable",
  );
  assert.equal(quiescenceStateSince(null, 0), "unreadable");
});

const AUDIT_WORKSPACE =
  "/tmp/grimodex-product-x/mastra-agent-turn-gate-load-audit";
// The harness's operationErrorCode pattern: the code must be recoverable from the message.
const HARNESS_ERROR_CODE = /(?:^|: )([A-Z][A-Z0-9_]{2,63})(?::|$)/u;
const workspaceEvent = (fields) => ({
  schemaVersion: 1,
  transitionId: "workspace:t1",
  sequence: 0,
  timestampMs: 0,
  kind: "workspace",
  phase: "quiescence-started",
  from: { workspacePath: null },
  to: { workspacePath: AUDIT_WORKSPACE },
  ...fields,
});

/**
 * A harness for the first audit read. The switch hydrates from `hydratedAt` (fake
 * ms on), and every trace read and every db read costs fake time, so the decision
 * budget runs on the fake clock. The wait is the real waitUntil with its onTimeout
 * spied: a harness timeout would show up in `timeouts`.
 */
function auditFixture({
  hydratedAt = Infinity,
  readCostMs = 0,
  answer,
  marks = [],
}) {
  let clock = 0;
  const reads = { db: 0 };
  const timeouts = [];
  const harness = {
    readLifecycleTrace: async () => {
      clock += 10_000;
      return [
        workspaceEvent({
          phase:
            clock >= hydratedAt ? "new-scope-hydrated" : "quiescence-started",
        }),
      ];
    },
    invokeOk: async () => {
      reads.db += 1;
      clock += readCostMs;
      return answer();
    },
    waitUntil: (fn, label, timeoutMs, _intervalMs, options = {}) =>
      waitUntil(fn, label, timeoutMs, 0, {
        ...options,
        onTimeout: (error) => {
          timeouts.push(error);
        },
      }),
  };
  return {
    harness,
    page: { evaluate: async () => marks },
    reads,
    timeouts,
    now: () => clock,
  };
}

const auditWait = (fixture, marksBaseline = 0) =>
  waitForAuditRows(fixture.harness, fixture.page, AUDIT_WORKSPACE, {
    marksBaseline,
    now: fixture.now,
  });

test("a switch that never hydrates fails the first audit read at the budget, with its code, last phase and open stage", async () => {
  const fixture = auditFixture({
    marks: ["grimodex.quiescence.start", "grimodex.quiescence.autosave.start"],
  });
  await assert.rejects(auditWait(fixture), (error) => {
    assert.equal(
      error.message,
      "SWITCH_NOT_HYDRATED: phase=quiescence-started quiescence=open:autosave read=none openStart=n projectGate=none marks=2",
    );
    assert.equal(
      error.message.match(HARNESS_ERROR_CODE)[1],
      "SWITCH_NOT_HYDRATED",
    );
    return true;
  });
  assert.equal(fixture.reads.db, 0);
  assert.deepEqual(fixture.timeouts, []);
});

test("a hydration that arrives after the decision budget is not used", async () => {
  const fixture = auditFixture({
    hydratedAt: 30_000,
    answer: () => ({ rows: [{ sequence: 1 }] }),
  });
  await assert.rejects(auditWait(fixture), {
    message:
      "SWITCH_NOT_HYDRATED: phase=quiescence-started quiescence=none read=none openStart=n projectGate=none marks=0",
  });
  assert.equal(fixture.reads.db, 0);
  assert.deepEqual(fixture.timeouts, []);
});

test("switch-time answers that keep coming fail as AUDIT_READ_UNANSWERED at the budget, with the answer kind", async () => {
  const switching = auditFixture({
    hydratedAt: 0,
    answer: () => {
      throw new Error("db_execute rejected: WORKSPACE_SWITCHING: switching");
    },
  });
  await assert.rejects(auditWait(switching), {
    message:
      "AUDIT_READ_UNANSWERED: phase=new-scope-hydrated quiescence=none read=switching openStart=n projectGate=none marks=0",
  });
  assert.equal(switching.reads.db, 2);
  assert.deepEqual(switching.timeouts, []);

  const noWorkspace = auditFixture({
    hydratedAt: 0,
    answer: () => {
      throw new Error("db_execute rejected: No workspace is open");
    },
  });
  await assert.rejects(auditWait(noWorkspace), {
    message:
      "AUDIT_READ_UNANSWERED: phase=new-scope-hydrated quiescence=none read=no-workspace openStart=n projectGate=none marks=0",
  });
});

test("an answer that arrives after the decision budget is not used", async () => {
  const fixture = auditFixture({
    hydratedAt: 0,
    readCostMs: 25_000,
    answer: () => ({ rows: [{ sequence: 1 }] }),
  });
  await assert.rejects(auditWait(fixture), {
    message:
      "AUDIT_READ_UNANSWERED: phase=new-scope-hydrated quiescence=none read=answered-late openStart=n projectGate=none marks=0",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a read inside the decision budget returns its rows", async () => {
  const fixture = auditFixture({
    hydratedAt: 0,
    answer: () => ({ rows: [{ sequence: 1 }] }),
  });
  assert.deepEqual(await auditWait(fixture), [{ sequence: 1 }]);
  assert.deepEqual(fixture.timeouts, []);
});

test("any other read error fails at once, with its own message", async () => {
  const fixture = auditFixture({
    hydratedAt: 0,
    answer: () => {
      throw new Error("db_execute rejected: D2A_EGRESS_DENIED: denied");
    },
  });
  await assert.rejects(auditWait(fixture), {
    message: "db_execute rejected: D2A_EGRESS_DENIED: denied",
  });
  assert.equal(fixture.reads.db, 1);
  assert.equal(fixture.now(), 10_000);
});

test("a close failure keeps the journey's own failure, and fails a journey that has none", async () => {
  const gate = { app: {}, page: {} };
  const closeError = new Error("close failed");
  const closing = {
    close: async () => {
      throw closeError;
    },
  };
  // With a failure in flight, the harness has recorded the close failure; the journey keeps its error.
  await assert.doesNotReject(closeGateApp(closing, gate, true));
  // A journey that passed: its close failure fails it, as before.
  await assert.rejects(closeGateApp(closing, gate, false), closeError);
});

test("the gate run rethrows its own failure when the close fails too", async () => {
  const journeyFailure = "db_execute rejected: D2A_EGRESS_DENIED: denied";
  const timeouts = [];
  let closes = 0;
  // The feed start has begun and settled (its read passes an array); the quiescence read passes a string and sees no marks.
  const page = {
    evaluate: async (_work, arg) =>
      Array.isArray(arg)
        ? { started: 1, settled: 1, nowMs: 0, lastSettledMs: 0 }
        : [],
  };
  const harness = {
    workspacePath: () => AUDIT_WORKSPACE,
    launch: async () => ({ app: {}, page }),
    invokeOk: async (_page, command) => {
      if (command === "db_execute") throw new Error(journeyFailure);
      return {};
    },
    readLifecycleTrace: async () => [
      workspaceEvent({ phase: "new-scope-hydrated" }),
    ],
    waitUntil: (fn, label, timeoutMs, _intervalMs, options = {}) =>
      waitUntil(fn, label, timeoutMs, 0, {
        ...options,
        onTimeout: (error) => {
          timeouts.push(error);
        },
      }),
    close: async () => {
      closes += 1;
      throw new Error("close failed");
    },
  };
  const journey = createMastraAgentTurnJourney({
    configureWorkspace: async () => {},
  });
  const previousCi = process.env.CI;
  process.env.CI = "true";
  try {
    await assert.rejects(journey.run(harness), { message: journeyFailure });
  } finally {
    if (previousCi === undefined) delete process.env.CI;
    else process.env.CI = previousCi;
  }
  assert.equal(closes, 1);
  assert.deepEqual(timeouts, []);
});

test("the journey's own open waits for the app's open of this workspace to hydrate, before its baseline", () => {
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  const wait = source.search(
    /await waitForStartupOpenHydrated\(\s*harness,\s*gate\.page,\s*workspace,\s*\{\s*report:\s*hydrateSampling,?\s*\}\s*,?\s*\)/u,
  );
  const baseline = source.indexOf(
    "const marksBaseline = await withinProbeBudget(",
  );
  const open = source.indexOf(
    'await invoke("open_workspace", { path: workspace });',
  );
  assert.ok(wait > 0);
  assert.ok(wait < baseline && baseline < open);
  assert.match(
    source,
    /waitForAuditRows\(harness, gate\.page, workspace,\s*\{\s*marksBaseline,\s*traceBaseline,?\s*\}\)/u,
  );
});

test("the journey waits for the app's feed start to settle after its open hydrates, and before its open", () => {
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  const hydrated = source.search(
    /await waitForStartupOpenHydrated\(\s*harness,\s*gate\.page,\s*workspace,\s*\{\s*report:\s*hydrateSampling,?\s*\}\s*,?\s*\)/u,
  );
  const settled = source.search(
    /await waitForExternalWriteFeedSettled\(\s*harness,\s*gate\.page,\s*\{\s*report:\s*feedSampling,?\s*\}\s*,?\s*\)/u,
  );
  const baseline = source.indexOf(
    "const marksBaseline = await withinProbeBudget(",
  );
  const open = source.indexOf(
    'await invoke("open_workspace", { path: workspace });',
  );
  assert.ok(hydrated > 0 && hydrated < settled);
  assert.ok(settled < baseline && baseline < open);
});

test("the before-open timing log carries the time since the settle and the wait's sampling counts", () => {
  const source = read("electron/scripts/mastra-agent-turn-product-journey.mjs");
  assert.match(source, /sinceSettledMs=\$\{sinceSettled\}/u);
  assert.match(source, /samples=\$\{report\.samples\}/u);
  assert.match(source, /readAvgMs=/u);
  assert.match(source, /readMaxMs=/u);
});

test("the feed-start marks the journey waits for are the names the app records", () => {
  const product = read("src/features/project/projectTimelapseLifecycle.ts");
  assert.ok(product.includes(`"${EXTERNAL_WRITE_FEED_STARTED_MARK}"`));
  assert.ok(product.includes(`"${EXTERNAL_WRITE_FEED_SETTLED_MARK}"`));
});

test("the startup wait keeps the audit's 30 s decision budget, and its harness backstop stays above it", () => {
  assert.equal(STARTUP_OPEN_DECISION_BUDGET_MS, AUDIT_DECISION_BUDGET_MS);
  assert.ok(STARTUP_OPEN_BACKSTOP_MS > STARTUP_OPEN_DECISION_BUDGET_MS);
});

/**
 * A harness for the app's open of the workspace. Its trace shows `phase` (none when
 * null), and adds `new-scope-hydrated` from `hydratedAt` (fake ms on). Every trace read
 * costs 10 s of fake time, so the budget runs on the fake clock. The wait is the real
 * waitUntil with its onTimeout spied: a harness timeout would show up in `timeouts`.
 */
function startupFixture({
  hydratedAt = Infinity,
  phase = "quiescence-started",
}) {
  let clock = 0;
  const timeouts = [];
  const harness = {
    readLifecycleTrace: async () => {
      clock += 10_000;
      const events =
        phase === null ? [] : [workspaceEvent({ phase, sequence: 0 })];
      if (clock >= hydratedAt) {
        events.push(
          workspaceEvent({ phase: "new-scope-hydrated", sequence: 1 }),
        );
      }
      return events;
    },
    waitUntil: (fn, label, timeoutMs, _intervalMs, options = {}) =>
      waitUntil(fn, label, timeoutMs, 0, {
        ...options,
        onTimeout: (error) => {
          timeouts.push(error);
        },
      }),
  };
  return { harness, page: {}, timeouts, now: () => clock };
}

const startupWait = (fixture) =>
  waitForStartupOpenHydrated(fixture.harness, fixture.page, AUDIT_WORKSPACE, {
    now: fixture.now,
  });

test("the startup wait returns once the app's open has hydrated, inside its budget", async () => {
  const fixture = startupFixture({ hydratedAt: 20_000 });
  await startupWait(fixture);
  assert.deepEqual(fixture.timeouts, []);
});

test("the startup wait asks the harness for the sample interval, not the 500 ms default", async () => {
  const fixture = startupFixture({ hydratedAt: 20_000 });
  const asked = [];
  const fakeWaitUntil = fixture.harness.waitUntil;
  fixture.harness.waitUntil = (fn, label, timeoutMs, intervalMs, options) => {
    asked.push(intervalMs);
    return fakeWaitUntil(fn, label, timeoutMs, intervalMs, options);
  };
  await startupWait(fixture);
  assert.deepEqual(asked, [FEED_SETTLE_SAMPLE_MS]);
  assert.deepEqual(fixture.timeouts, []);
});

test("the startup wait reports its sample count for the timing log", async () => {
  const fixture = startupFixture({ hydratedAt: 20_000 });
  const report = {};
  await waitForStartupOpenHydrated(
    fixture.harness,
    fixture.page,
    AUDIT_WORKSPACE,
    { now: fixture.now, report },
  );
  assert.equal(report.samples, 2);
  assert.ok(report.readMsMax >= 0);
});

test("an app's open that never hydrates fails at the budget with its fixed code and last phase, and the harness timeout stays unused", async () => {
  const fixture = startupFixture({});
  await assert.rejects(startupWait(fixture), {
    message: "STARTUP_OPEN_NOT_HYDRATED: phase=quiescence-started",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("an app's open that never starts fails at the budget as phase none", async () => {
  const fixture = startupFixture({ phase: null });
  await assert.rejects(startupWait(fixture), {
    message: "STARTUP_OPEN_NOT_HYDRATED: phase=none",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a hydration that arrives after the budget is not used", async () => {
  const fixture = startupFixture({ hydratedAt: 30_000 });
  await assert.rejects(startupWait(fixture), {
    message: "STARTUP_OPEN_NOT_HYDRATED: phase=quiescence-started",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a trace read that throws fails the startup wait at once, with its own error", async () => {
  const fixture = startupFixture({});
  fixture.harness.readLifecycleTrace = async () => {
    throw new Error("trace read failed");
  };
  await assert.rejects(startupWait(fixture), { message: "trace read failed" });
  assert.deepEqual(fixture.timeouts, []);
});

/**
 * A harness for the app's feed start. The page's marks show `started` from `startedAt`
 * and `settled` from `settledAt` (fake ms on). Every read costs 10 s of fake time, so the
 * budget runs on the fake clock. The wait is the real waitUntil with its onTimeout spied.
 */
function feedFixture({
  startedAt = Infinity,
  settledAt = Infinity,
  readThrows = false,
}) {
  let clock = 0;
  const timeouts = [];
  const harness = {
    waitUntil: (fn, label, timeoutMs, _intervalMs, options = {}) =>
      waitUntil(fn, label, timeoutMs, 0, {
        ...options,
        onTimeout: (error) => {
          timeouts.push(error);
        },
      }),
  };
  const page = {
    evaluate: async () => {
      clock += 10_000;
      if (readThrows) throw new Error("mark read threw");
      return {
        started: clock >= startedAt ? 1 : 0,
        settled: clock >= settledAt ? 1 : 0,
      };
    },
  };
  return { harness, page, timeouts, now: () => clock };
}

const feedWait = (fixture) =>
  waitForExternalWriteFeedSettled(fixture.harness, fixture.page, {
    now: fixture.now,
  });

test("the feed-start wait returns once a begun start has settled, inside its budget", async () => {
  const fixture = feedFixture({ startedAt: 10_000, settledAt: 20_000 });
  assert.deepEqual(await feedWait(fixture), { started: 1, settled: 1 });
  assert.deepEqual(fixture.timeouts, []);
});

test("a start that begins during the wait is seen on a later read", async () => {
  const fixture = feedFixture({ startedAt: 20_000, settledAt: 20_000 });
  assert.deepEqual(await feedWait(fixture), { started: 1, settled: 1 });
  assert.deepEqual(fixture.timeouts, []);
});

test("a start that never begins reports FEED_START_NOT_OBSERVED at the budget, and the harness timeout stays unused", async () => {
  const fixture = feedFixture({});
  await assert.rejects(feedWait(fixture), {
    message: "FEED_START_NOT_OBSERVED: started=0 settled=0",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a start that begins and never settles reports FEED_START_NOT_SETTLED at the budget", async () => {
  const fixture = feedFixture({ startedAt: 10_000 });
  await assert.rejects(feedWait(fixture), {
    message: "FEED_START_NOT_SETTLED: started=1 settled=0",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a settle that lands after the budget is not used", async () => {
  const fixture = feedFixture({ startedAt: 30_000, settledAt: 30_000 });
  await assert.rejects(feedWait(fixture), {
    message: "FEED_START_NOT_OBSERVED: started=0 settled=0",
  });
  assert.deepEqual(fixture.timeouts, []);
});

test("a mark read that throws ends the feed-start wait at once, with its own error", async () => {
  const fixture = feedFixture({ readThrows: true });
  await assert.rejects(feedWait(fixture), { message: "mark read threw" });
  assert.deepEqual(fixture.timeouts, []);
});

test("the feed-start wait asks the harness for the sample interval, not the 500 ms default", async () => {
  const fixture = feedFixture({ startedAt: 10_000, settledAt: 20_000 });
  const asked = [];
  const fakeWaitUntil = fixture.harness.waitUntil;
  fixture.harness.waitUntil = (fn, label, timeoutMs, intervalMs, options) => {
    asked.push(intervalMs);
    return fakeWaitUntil(fn, label, timeoutMs, intervalMs, options);
  };
  assert.deepEqual(await feedWait(fixture), { started: 1, settled: 1 });
  assert.deepEqual(asked, [FEED_SETTLE_SAMPLE_MS]);
  assert.ok(FEED_SETTLE_SAMPLE_MS >= 10 && FEED_SETTLE_SAMPLE_MS <= 25);
});

test("the feed-start wait keeps the 30 s decision budget, and its harness backstop stays above it", () => {
  assert.equal(FEED_SETTLE_DECISION_BUDGET_MS, AUDIT_DECISION_BUDGET_MS);
  assert.ok(FEED_SETTLE_BACKSTOP_MS > FEED_SETTLE_DECISION_BUDGET_MS);
});
