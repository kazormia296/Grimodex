// Mastra agent turn (MP-3c, docs/plans/mastra-mp3-decisions.md DR-MP3-13, -17, -27, -32):
// with gate L opened by the journey's own seam, Main's two IPC commands are driven
// directly (harness.invokeOk, no renderer branch: that is MP-4).
//
// What it proves in a real Electron main, against the real addon:
//   - refusals are typed and write nothing (invalid, forbidden key, unsupported);
//   - an unknown cancel is a no-op (found: false);
//   - an admitted start lazy-loads the third bundle (the owner loads the runtime
//     first, then resolves settings and the key: an error that names the key can
//     only come after a successful load), and with no API key it is `ok:false`
//     with that reason, before the Agent runs: no audit row, nothing start-only,
//     nothing sent. The journey harness fails the run on any error-looking line
//     of Main's stderr, so a quiet run also proves nothing was logged as a fault.
// What it does not do: the dispatch rows and the terminal. They are held by the
// real-addon pipeline spec (`mastraAgentAudit.pipeline.spec.ts`) and the owner's
// unit tests; a dispatch with a real provider is MP-13's acceptance. A key cannot
// be given here (headless safeStorage is basic_text, which the key store refuses).
import assert from "node:assert/strict";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";

export const MASTRA_AGENT_TURN_JOURNEY_ID = "mastra-agent-turn-gate-load-audit";
const ID = MASTRA_AGENT_TURN_JOURNEY_ID;

// Gate L's own seam (electron/main/mastraAgentTurnGate.ts): CI=true, the owner
// token and a per-launch UUIDv4 nonce, with the journey's own userData (the
// harness sets that for every launch).
export const MASTRA_GATE_OWNER_TOKEN_ENV =
  "GRIMODEX_MASTRA_AGENT_TURN_CI_OWNER_TOKEN";
export const MASTRA_GATE_NONCE_ENV = "GRIMODEX_MASTRA_AGENT_TURN_CI_NONCE";
export const MASTRA_GATE_OWNER_TOKEN = "mp3b-turn-gate-owner-v1";

export const START_COMMAND = "mastra_agent_turn_start";
export const CANCEL_COMMAND = "mastra_agent_turn_cancel";

/** A valid start request of the wire (`electron/shared/mastraAgentTurnWire.ts`). */
export function startRequest(overrides = {}) {
  return {
    turnId: randomUUID(),
    chatSessionId: `journey-session-${randomUUID()}`,
    projectId: `journey-project-${randomUUID()}`,
    currentSceneId: null,
    chatMessageId: `journey-message-${randomUUID()}`,
    userMessageId: `journey-user-${randomUUID()}`,
    writerSessionId: `journey-writer-${randomUUID()}`,
    messages: [
      { role: "system", content: "MASTRA-AGENT-TURN-JOURNEY system" },
      { role: "user", content: "MASTRA-AGENT-TURN-JOURNEY prompt" },
    ],
    route: {
      provider: "anthropic",
      model: "claude-journey",
      endpointId: null,
      apiVariant: null,
      expectedOllamaEndpoint: null,
      thinking: null,
      effort: null,
      reasoningEnabled: null,
      reasoningEffort: null,
      webSearch: null,
    },
    systemCacheSegments: null,
    systemVolatileTail: null,
    tools: [],
    fullyInjectedIds: [],
    loop: {
      tokenBudget: 2000,
      maxToolCalls: 10,
      maxUserQuestions: 8,
      contextWindow: 8000,
      requestMaxOutputTokens: 4096,
      language: "ja",
      controlMessages: {
        callLimitMessage: "calls",
        tokenBudgetMessage: "tokens",
        userQuestionLimitMessage: "questions",
      },
      fallbackSystem: "MASTRA-AGENT-TURN-JOURNEY system",
    },
    ...overrides,
  };
}

/**
 * Sets the gate seam's variables for the duration of `launch` only (the harness
 * copies the process environment when it launches), then restores them. CI must
 * already be "true": the seam is inert otherwise, and the journey says so
 * instead of failing later as a closed gate.
 */
export async function withMastraGateEnvironment(launch, env = process.env) {
  if (env.CI !== "true") {
    throw new Error(
      `${ID} needs CI=true (gate L's seam is inert otherwise); run it with CI=true`,
    );
  }
  const names = [MASTRA_GATE_OWNER_TOKEN_ENV, MASTRA_GATE_NONCE_ENV];
  const saved = names.map((name) => [name, env[name]]);
  env[MASTRA_GATE_OWNER_TOKEN_ENV] = MASTRA_GATE_OWNER_TOKEN;
  env[MASTRA_GATE_NONCE_ENV] = randomUUID();
  try {
    return await launch();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
  }
}

/** A typed refusal (an `ok:true` value), never an error and never a row. */
export function assertRefusal(value, command, reason) {
  assert.deepEqual(value, { status: "refused", command, reason });
}

async function queryAuditRows(harness, page) {
  const result = await harness.invokeOk(page, "db_execute", {
    sql: `SELECT sequence, execution_id, event_type, path_id, payload
            FROM ai_audit_events
           WHERE path_id = 'chat_agent_main'
           ORDER BY sequence`,
    params: [],
    method: "all",
  });
  return result?.rows ?? [];
}

/**
 * Whether the switch that `open_workspace` started for this path has hydrated
 * its replacement scope. In the observed failure the first read landed while
 * the switch was still at quiescence-started, and it was rejected with
 * D2A_EGRESS_DENIED instead of answering "switching"; so the first read waits
 * for this milestone.
 */
export function workspaceOpenHydrated(events, workspace) {
  return (
    Array.isArray(events) &&
    events.some(
      (event) =>
        event?.kind === "workspace" &&
        event.phase === "new-scope-hydrated" &&
        event.to?.workspacePath === workspace,
    )
  );
}

/**
 * The newest phase the trace has recorded for this path's workspace transition,
 * or null when it has recorded none.
 */
export function lastWorkspaceOpenPhase(events, workspace) {
  if (!Array.isArray(events)) return null;
  let phase = null;
  for (const event of events) {
    if (event?.kind === "workspace" && event.to?.workspacePath === workspace) {
      phase = event.phase;
    }
  }
  return phase;
}

/** The lifecycle phases a workspace switch records, as lifecycleTrace names them. */
const LIFECYCLE_PHASES = new Set([
  "switch-requested",
  "quiescence-started",
  "old-stream-completed",
  "old-scope-persisted",
  "authority-commit",
  "new-scope-hydrated",
  "switch-failed",
]);

/** The quiescence stages, in the order flushStrictQuiescence runs them. */
const QUIESCENCE_STAGES = new Set([
  "ai-executions",
  "autosave",
  "participants",
  "external-write-back",
  "editor-writes",
  "scoped-mutations",
  "scene-writes",
  "unresolved-editor",
  "ipc-actual-tasks",
  "timelapse",
]);

const QUIESCENCE_PREFIX = "grimodex.quiescence.";
const QUIESCENCE_STAGE_MARK =
  /^grimodex\.quiescence\.([a-z-]+)\.(start|complete|failed)$/u;
const AUDIT_WAIT_LABEL = "the opened workspace answers the audit read";
/** The decision budget for the first audit read. The diagnostics never extend it. */
export const AUDIT_DECISION_BUDGET_MS = 30_000;
/** The harness's own timer. It fires only if the journey's check cannot return. */
export const AUDIT_WAIT_BACKSTOP_MS = 35_000;
/** The decision budget for the app's own open of the workspace, which starts at launch. */
export const STARTUP_OPEN_DECISION_BUDGET_MS = 30_000;
/** The harness's own timer for that wait. It fires only if the check cannot return. */
export const STARTUP_OPEN_BACKSTOP_MS = 35_000;
const STARTUP_OPEN_WAIT_LABEL = "the app's open of this workspace hydrates";
/**
 * The app's diagnostic marks for one tracked external-write feed start
 * (projectTimelapseLifecycle.ts): one when the run begins, one when it settles. The
 * names are fixed, and the marks carry no detail.
 */
export const EXTERNAL_WRITE_FEED_STARTED_MARK =
  "grimodex.externalWriteFeed.started";
export const EXTERNAL_WRITE_FEED_SETTLED_MARK =
  "grimodex.externalWriteFeed.settled";
/** The decision budget for the app's feed start to settle after its open has hydrated. */
export const FEED_SETTLE_DECISION_BUDGET_MS = 30_000;
/** The harness's own timer for that wait. It fires only if the check cannot return. */
export const FEED_SETTLE_BACKSTOP_MS = 35_000;
const FEED_SETTLE_WAIT_LABEL = "the app's external-write feed start settles";
/**
 * How often the journey's open-gating waits sample: the startup hydrate wait and the
 * feed-start wait. The harness's 500 ms default could leave up to 500 ms between the
 * app's state and the journey's open; a shorter interval opens the journey soon after
 * both. The waits' read statistics are logged, for the interval's basis.
 */
export const FEED_SETTLE_SAMPLE_MS = 10;
/** Bounds each diagnostic probe, so the check still returns inside the backstop. */
const PROBE_BUDGET_MS = 2_000;

/** Settles to `fallback` when `work` fails or outlasts the probe budget. */
function withinProbeBudget(work, fallback) {
  let timer;
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), PROBE_BUDGET_MS);
  });
  const settled = Promise.resolve()
    .then(work)
    .catch(() => fallback);
  return Promise.race([settled, budget]).finally(() => clearTimeout(timer));
}

/** The renderer's own `grimodex.` marks, oldest first: quiescence and the open's start. */
const JOURNEY_MARK_PREFIX = "grimodex.";
const WORKSPACE_OPEN_START_MARK = "grimodex.workspaceOpen.start";
const WORKSPACE_OPEN_GATE_ENTER_MARK = "grimodex.workspaceOpen.gate.enter";
const WORKSPACE_OPEN_GATE_EXIT_MARK = "grimodex.workspaceOpen.gate.exit";

async function readJourneyMarkNames(page) {
  return page.evaluate(
    (prefix) =>
      globalThis.performance
        .getEntriesByType("mark")
        .map((entry) => entry.name)
        .filter((name) => name.startsWith(prefix)),
    JOURNEY_MARK_PREFIX,
  );
}

/**
 * The quiescence state of the switch that `open_workspace` started: the marks
 * recorded after `baseline` (the count taken just before the open), so an earlier
 * run's marks never count. It reports the last run's open stage, or how the run
 * ended. The words are fixed: none, between-stages, open:<stage>, complete,
 * failed[:<stage>], reset (fewer marks than the baseline: the baseline is void),
 * or unreadable.
 */
export function quiescenceStateSince(names, baseline) {
  if (!Array.isArray(names) || !Number.isSafeInteger(baseline)) {
    return "unreadable";
  }
  if (baseline > names.length) return "reset";
  const marks = names.slice(baseline);
  const start = marks.lastIndexOf(`${QUIESCENCE_PREFIX}start`);
  if (start < 0) return "none";
  const open = [];
  let failedStage = null;
  for (const name of marks.slice(start + 1)) {
    if (name === `${QUIESCENCE_PREFIX}complete`) return "complete";
    if (name === `${QUIESCENCE_PREFIX}failed`) {
      return failedStage === null ? "failed" : `failed:${failedStage}`;
    }
    const match = QUIESCENCE_STAGE_MARK.exec(name);
    if (match === null || !QUIESCENCE_STAGES.has(match[1])) continue;
    const [, stage, kind] = match;
    if (kind === "start") {
      open.push(stage);
      continue;
    }
    if (kind === "failed") failedStage = stage;
    const at = open.lastIndexOf(stage);
    if (at >= 0) open.splice(at, 1);
  }
  const current = open.at(-1);
  return current === undefined ? "between-stages" : `open:${current}`;
}

/** The read answers that mean the switch is still settling; null for any other. */
function switchingAnswerKind(error) {
  if (!(error instanceof Error)) return null;
  if (error.message === "db_execute rejected: No workspace is open") {
    return "no-workspace";
  }
  if (/^db_execute rejected: WORKSPACE_SWITCHING(?::|$)/u.test(error.message)) {
    return "switching";
  }
  return null;
}

/** The phase as a fixed word: a lifecycle phase name, `none`, or `other`. */
function phaseWord(phase) {
  if (phase === null) return "none";
  return LIFECYCLE_PHASES.has(phase) ? phase : "other";
}

/**
 * The journey's own failure for the first audit read: a thrown Error whose message
 * starts with a fixed code, so the journey's result carries it. The marks are read
 * only inside the probe budget, and only when the baseline is known.
 */
async function auditWaitFailure(page, state) {
  const names =
    state.marksBaseline === null
      ? null
      : await withinProbeBudget(() => readJourneyMarkNames(page), null);
  const code = state.hydrated ? "AUDIT_READ_UNANSWERED" : "SWITCH_NOT_HYDRATED";
  const quiescence = quiescenceStateSince(names, state.marksBaseline);
  return new Error(
    `${code}: phase=${phaseWord(state.phase)} quiescence=${quiescence} read=${state.read} ${markWords(names, state.marksBaseline)}`,
  );
}

/**
 * The project-load gate of the open that `open_workspace` started, from the marks
 * after the baseline: `none` (never entered), `entered` (entered but not yet passed:
 * it waits, or it threw inside the gate), `exited` (passed), `reset` (the baseline is
 * void), or `?` when unknown. Only the two fixed gate marks are read.
 */
export function gateStateSince(names, baseline) {
  if (!Array.isArray(names) || !Number.isSafeInteger(baseline)) return "?";
  if (baseline > names.length) return "reset";
  const marks = names.slice(baseline);
  const enter = marks.lastIndexOf(WORKSPACE_OPEN_GATE_ENTER_MARK);
  if (enter < 0) return "none";
  return marks.indexOf(WORKSPACE_OPEN_GATE_EXIT_MARK, enter + 1) < 0
    ? "entered"
    : "exited";
}

/**
 * The marks after the baseline, as fixed words: whether this open reached its start
 * mark (after the flush, before the native swap), the gate's state (`gateStateSince`),
 * and how many marks came after the baseline. `?` when unknown, `reset` when the marks
 * shrank below the baseline.
 */
export function markWords(names, baseline) {
  if (!Array.isArray(names) || !Number.isSafeInteger(baseline)) {
    return "openStart=? projectGate=? marks=?";
  }
  if (baseline > names.length) return "openStart=? projectGate=? marks=reset";
  const after = names.slice(baseline);
  const openStart = after.includes(WORKSPACE_OPEN_START_MARK) ? "y" : "n";
  const gate = gateStateSince(names, baseline);
  return `openStart=${openStart} projectGate=${gate} marks=${after.length}`;
}

/**
 * The workspace transition IDs this path's events carry now. A switch that the open
 * starts gets a new ID, so this list is the baseline that separates an earlier failure.
 */
export async function readWorkspaceTransitionIds(harness, page, workspace) {
  const events = await harness.readLifecycleTrace(page);
  return [
    ...new Set(
      events
        .filter(
          (event) =>
            event?.kind === "workspace" &&
            event.to?.workspacePath === workspace,
        )
        .map((event) => event.transitionId),
    ),
  ];
}

/**
 * The failure the product reported for this run's own switch, or null. The newest
 * event of this path must be a `switch-failed`, and its transition must be new: absent
 * from the baseline taken before the open. A null baseline proves nothing: no failure.
 */
export function switchFailureSince(events, workspace, baselineIds) {
  if (!Array.isArray(events) || !Array.isArray(baselineIds)) return null;
  let newest = null;
  for (const event of events) {
    if (event?.kind === "workspace" && event.to?.workspacePath === workspace) {
      newest = event;
    }
  }
  if (newest === null || newest.phase !== "switch-failed") return null;
  if (baselineIds.includes(newest.transitionId)) return null;
  return newest.failure ?? {};
}

const SAFE_FAILURE_WORD = /^[A-Za-z0-9_]{1,64}$/u;

/** A failure word as printed: the product's fixed name or code, or `-` when absent. */
function failureWord(value) {
  return typeof value === "string" && SAFE_FAILURE_WORD.test(value)
    ? value
    : "-";
}

function failureFlag(value) {
  if (value === true) return "y";
  if (value === false) return "n";
  return "?";
}

/** The fixed words of the product's failure report, one line. */
export function failureWords(failure) {
  return [
    `outcome=${failureWord(failure.outcome)}`,
    `error=${failureWord(failure.errorName)}/${failureWord(failure.errorCode)}`,
    `errorKind=${failureWord(failure.errorKind)}`,
    `view=${failureWord(failure.view)}`,
    `switching=${failureFlag(failure.switchInProgress)}`,
    `lease=${failureFlag(failure.leaseAcquired)}`,
    `gate=${failureFlag(failure.projectLoadGateAcquired)}`,
    `native=${failureFlag(failure.nativeOpenRequested)}`,
    `swap=${failureFlag(failure.swapDone)}`,
    `saveRefused=${failureFlag(failure.saveRefused)}`,
    `panelCloseBlocked=${failureFlag(failure.panelCloseBlocked)}`,
  ].join(" ");
}

/**
 * The early failure: the open ended without hydrating, and the product said so. It
 * fails at once with its own fixed code, not at the 30 s budget, so the journey's
 * gate is not weakened: the same switch would have failed at the budget.
 */
async function openEndedFailure(page, state, failure) {
  const names =
    state.marksBaseline === null
      ? null
      : await withinProbeBudget(() => readJourneyMarkNames(page), null);
  return new Error(
    `SWITCH_OPEN_ENDED_NOT_HYDRATED: phase=${phaseWord(state.phase)} quiescence=${quiescenceStateSince(names, state.marksBaseline)} read=${state.read} ${failureWords(failure)} ${markWords(names, state.marksBaseline)}`,
  );
}

/**
 * The first read after `open_workspace`: the open settles asynchronously. Within
 * the decision budget, wait until the switch has hydrated, then read; while the DB
 * still answers "switching" or "no workspace", keep waiting. Every other error fails
 * at once, as before. At the budget the wait fails with a fixed code, and a result
 * that arrives after the budget is not used.
 */
export async function waitForAuditRows(harness, page, workspace, options = {}) {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? AUDIT_DECISION_BUDGET_MS);
  const late = () => now() >= deadline;
  const state = {
    phase: null,
    hydrated: false,
    read: "none",
    marksBaseline: options.marksBaseline ?? null,
  };
  const waiting = harness.waitUntil(
    async () => {
      if (late()) {
        return { ready: false, error: await auditWaitFailure(page, state) };
      }
      let events;
      try {
        events = await harness.readLifecycleTrace(page);
      } catch (error) {
        return { ready: false, error };
      }
      if (late()) {
        return { ready: false, error: await auditWaitFailure(page, state) };
      }
      state.phase = lastWorkspaceOpenPhase(events, workspace) ?? state.phase;
      if (!workspaceOpenHydrated(events, workspace)) {
        // The open ended without hydrating and the product said so: fail now.
        const failure = switchFailureSince(
          events,
          workspace,
          options.traceBaseline ?? null,
        );
        if (failure === null) return false;
        return {
          ready: false,
          error: await openEndedFailure(page, state, failure),
        };
      }
      state.hydrated = true;
      let rows;
      try {
        rows = await queryAuditRows(harness, page);
      } catch (error) {
        const kind = switchingAnswerKind(error);
        if (kind === null) return { ready: false, error };
        state.read = kind;
        return late()
          ? { ready: false, error: await auditWaitFailure(page, state) }
          : false;
      }
      if (late()) {
        state.read = "answered-late";
        return { ready: false, error: await auditWaitFailure(page, state) };
      }
      return { ready: true, rows };
    },
    AUDIT_WAIT_LABEL,
    options.backstopMs ?? AUDIT_WAIT_BACKSTOP_MS,
  );
  const outcome = await waiting;
  if (!outcome.ready) throw outcome.error;
  return outcome.rows;
}

/** The fixed code for an app's open that has not hydrated by its budget. */
function startupOpenNotHydrated(state) {
  return new Error(
    `STARTUP_OPEN_NOT_HYDRATED: phase=${phaseWord(state.phase)}`,
  );
}

/**
 * Waits until the app's own open of this workspace has hydrated. That open starts at
 * launch, and the journey's own open must not overlap it. The budget is judged inside
 * the predicate, which returns the fixed code at the budget, so the harness's own
 * timeout (which aborts the lane) never fires. A trace read that lands after the budget
 * is not used. A failed open records no terminal phase in the trace this wait reads, so
 * a failed open also ends at the budget. It samples at FEED_SETTLE_SAMPLE_MS, like the
 * feed-start wait, and reports its sample count and read times to the timing log.
 */
export async function waitForStartupOpenHydrated(
  harness,
  page,
  workspace,
  options = {},
) {
  const now = options.now ?? Date.now;
  const deadline =
    now() + (options.budgetMs ?? STARTUP_OPEN_DECISION_BUDGET_MS);
  const late = () => now() >= deadline;
  const state = { phase: null };
  // The report, when given, takes the sample count and the read times for the timing log.
  const report = options.report ?? {};
  report.samples = 0;
  report.readMsTotal = 0;
  report.readMsMax = 0;
  const waiting = harness.waitUntil(
    async () => {
      report.samples += 1;
      if (late()) {
        return { ready: false, error: startupOpenNotHydrated(state) };
      }
      let events;
      const readBegan = globalThis.performance.now();
      try {
        events = await harness.readLifecycleTrace(page);
      } catch (error) {
        return { ready: false, error };
      } finally {
        const readMs = globalThis.performance.now() - readBegan;
        report.readMsTotal += readMs;
        report.readMsMax = Math.max(report.readMsMax, readMs);
      }
      if (late()) {
        return { ready: false, error: startupOpenNotHydrated(state) };
      }
      state.phase = lastWorkspaceOpenPhase(events, workspace);
      return workspaceOpenHydrated(events, workspace) ? { ready: true } : false;
    },
    STARTUP_OPEN_WAIT_LABEL,
    options.backstopMs ?? STARTUP_OPEN_BACKSTOP_MS,
    FEED_SETTLE_SAMPLE_MS,
  );
  const outcome = await waiting;
  if (!outcome.ready) throw outcome.error;
}

/**
 * Reads the feed-start marks on the page, since its load: how many runs began, how many
 * settled, and the page clock with the last settle's time (diagnostics only).
 */
async function readFeedStartMarks(page) {
  return page.evaluate(
    ([started, settled]) => {
      const perf = globalThis.performance;
      const marks = perf.getEntriesByType("mark");
      const settledMarks = marks.filter((entry) => entry.name === settled);
      return {
        started: marks.filter((entry) => entry.name === started).length,
        settled: settledMarks.length,
        nowMs: perf.now(),
        lastSettledMs:
          settledMarks.length === 0
            ? null
            : settledMarks[settledMarks.length - 1].startTime,
      };
    },
    [EXTERNAL_WRITE_FEED_STARTED_MARK, EXTERNAL_WRITE_FEED_SETTLED_MARK],
  );
}

/** The fixed code for a feed start that has not settled by its budget. */
function feedSettleNotReached(counts) {
  const code =
    counts.started === 0 ? "FEED_START_NOT_OBSERVED" : "FEED_START_NOT_SETTLED";
  return new Error(
    `${code}: started=${counts.started} settled=${counts.settled}`,
  );
}

/**
 * Waits until the app's feed start for this open has settled: at least one start has
 * begun, and every begun start has settled. The counts run from the page's load, so a
 * start that began before this wait is counted, and one that begins during it is seen
 * on a later read. The app schedules one start per open. The budget is judged inside the
 * predicate, which returns the fixed code at the budget, so the harness's own timeout
 * never fires. A read that lands after the budget is not used. A read that throws ends the wait at once.
 */
export async function waitForExternalWriteFeedSettled(
  harness,
  page,
  options = {},
) {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? FEED_SETTLE_DECISION_BUDGET_MS);
  const late = () => now() >= deadline;
  const state = { counts: { started: 0, settled: 0 } };
  // The report, when given, takes the sample count and the read times for the timing log.
  const report = options.report ?? {};
  report.samples = 0;
  report.readMsTotal = 0;
  report.readMsMax = 0;
  const waiting = harness.waitUntil(
    async () => {
      report.samples += 1;
      if (late()) {
        return { ready: false, error: feedSettleNotReached(state.counts) };
      }
      let counts;
      const readBegan = globalThis.performance.now();
      try {
        counts = await readFeedStartMarks(page);
      } catch (error) {
        return { ready: false, error };
      } finally {
        const readMs = globalThis.performance.now() - readBegan;
        report.readMsTotal += readMs;
        report.readMsMax = Math.max(report.readMsMax, readMs);
      }
      if (late()) {
        return { ready: false, error: feedSettleNotReached(state.counts) };
      }
      state.counts = counts;
      return counts.started >= 1 && counts.started === counts.settled
        ? { ready: true, counts }
        : false;
    },
    FEED_SETTLE_WAIT_LABEL,
    options.backstopMs ?? FEED_SETTLE_BACKSTOP_MS,
    FEED_SETTLE_SAMPLE_MS,
  );
  const outcome = await waiting;
  if (!outcome.ready) throw outcome.error;
  return outcome.counts;
}

/**
 * Prints where the journey stands against the feed start: the mark counts, the page clock,
 * the last settle's time, the time since that settle, and the wait's length and read
 * statistics when they are given. It never gates the journey.
 */
async function logFeedStartTiming(page, point, waitedMs = null, report = null) {
  const marks = await withinProbeBudget(() => readFeedStartMarks(page), null);
  const waited = waitedMs === null ? "none" : waitedMs;
  const sampling =
    report === null
      ? ""
      : ` samples=${report.samples}` +
        ` readAvgMs=${(report.readMsTotal / Math.max(1, report.samples)).toFixed(2)}` +
        ` readMaxMs=${report.readMsMax.toFixed(2)}`;
  const sinceSettled =
    marks === null || marks.lastSettledMs === null
      ? "none"
      : (marks.nowMs - marks.lastSettledMs).toFixed(1);
  console.log(
    marks === null
      ? `[${ID}] feed-start point=${point} waitedMs=${waited}${sampling} unread`
      : `[${ID}] feed-start point=${point} waitedMs=${waited}${sampling} ` +
          `started=${marks.started} settled=${marks.settled} ` +
          `nowMs=${marks.nowMs} lastSettledMs=${marks.lastSettledMs ?? "none"} ` +
          `sinceSettledMs=${sinceSettled}`,
  );
}

/**
 * Closes the gate's app. A close failure replaces the journey's own failure only
 * when the journey has none. With a failure in flight, the harness has already
 * recorded the close failure as a fatal diagnostic, so the journey keeps its error.
 */
export async function closeGateApp(harness, gate, journeyFailed) {
  try {
    await harness.close(gate.app, gate.page, `${ID}/gate-open`);
  } catch (closeError) {
    if (!journeyFailed) throw closeError;
  }
}

export function createMastraAgentTurnJourney({ configureWorkspace }) {
  return {
    id: ID,
    run: async (harness) => {
      const workspace = harness.workspacePath(ID);
      await configureWorkspace(harness, workspace, { deterministicAi: true });
      const gate = await withMastraGateEnvironment(() =>
        harness.launch(`${ID}/gate-open`),
      );
      let journeyFailed = false;
      try {
        const invoke = (command, args) =>
          harness.invokeOk(gate.page, command, args);
        // The app's own open of this workspace starts at launch. The journey's open below is
        // a same-path reopen, and an overlapping one can fail the app's open (WORKSPACE_SWITCHING),
        // so the journey waits for the app's open first.
        const hydrateBegan = Date.now();
        const hydrateSampling = {};
        await waitForStartupOpenHydrated(harness, gate.page, workspace, {
          report: hydrateSampling,
        });
        const hydrateWaitedMs = Date.now() - hydrateBegan;
        await logFeedStartTiming(
          gate.page,
          "startup-hydrated",
          hydrateWaitedMs,
          hydrateSampling,
        );
        // The app's feed start for this open reads its cursor after the open has hydrated.
        // The journey's own open waits until that start has settled, so it does not begin
        // while the start is in flight.
        const feedWaitBegan = Date.now();
        const feedSampling = {};
        await waitForExternalWriteFeedSettled(harness, gate.page, {
          report: feedSampling,
        });
        const feedWaitedMs = Date.now() - feedWaitBegan;
        // The mark count before the open: the switch's quiescence is read from the marks after it.
        const marksBaseline = await withinProbeBudget(
          () => readJourneyMarkNames(gate.page),
          null,
        ).then((names) => (names === null ? null : names.length));
        await logFeedStartTiming(
          gate.page,
          "before-open",
          feedWaitedMs,
          feedSampling,
        );
        // The transitions this path already has: the open's own switch is not among them.
        const traceBaseline = await withinProbeBudget(
          () => readWorkspaceTransitionIds(harness, gate.page, workspace),
          null,
        );
        // Bind the main-trusted workspace (the identity carries it after Native's event).
        await invoke("open_workspace", { path: workspace });
        assert.deepEqual(
          await waitForAuditRows(harness, gate.page, workspace, {
            marksBaseline,
            traceBaseline,
          }),
          [],
        );

        // Refusals: typed, and nothing is written.
        assertRefusal(
          await invoke(START_COMMAND, startRequest({ tools: [{ name: "x" }] })),
          "start",
          "invalid",
        );
        assertRefusal(
          await invoke(START_COMMAND, {
            ...startRequest(),
            executionId: randomUUID(),
          }),
          "start",
          "invalid",
        );
        assertRefusal(
          await invoke(
            START_COMMAND,
            startRequest({
              route: { ...startRequest().route, provider: "ollama" },
            }),
          ),
          "start",
          "invalid",
        );
        assertRefusal(
          await invoke(
            START_COMMAND,
            startRequest({
              messages: [{ role: "user", content: "no system" }],
            }),
          ),
          "start",
          "unsupported",
        );
        // The fallback project ID names no project: Main's owner refuses it
        // (MP-4a), a request that is otherwise valid.
        assertRefusal(
          await invoke(
            START_COMMAND,
            startRequest({ projectId: "default-project" }),
          ),
          "start",
          "unsupported",
        );
        assertRefusal(
          await invoke(START_COMMAND, startRequest({ projectId: "" })),
          "start",
          "invalid",
        );
        assertRefusal(await invoke(CANCEL_COMMAND, {}), "cancel", "invalid");
        const unknownTurn = randomUUID();
        assert.deepEqual(
          await invoke(CANCEL_COMMAND, { turnId: unknownTurn }),
          {
            status: "ok",
            turnId: unknownTurn,
            found: false,
          },
        );
        assert.deepEqual(await queryAuditRows(harness, gate.page), []);
        harness.recordTimeline(`${ID}/refusals-write-nothing`, {
          refusals: 8,
          auditRows: 0,
        });

        // An admitted start: the runtime is loaded now (lazy), then the key is
        // resolved. No key is configured, so the start is `ok:false` with that
        // reason before the Agent runs. Twice: nothing is cached or left behind.
        // The first declares a read tool, so the lazily imported read bindings
        // load from the built main bundle too (a failed load would resolve as
        // `unsupported` instead of rejecting).
        for (const tools of [["search_codex"], []]) {
          await assert.rejects(
            invoke(START_COMMAND, startRequest({ tools })),
            /No API key configured for anthropic/,
          );
        }
        assert.deepEqual(await queryAuditRows(harness, gate.page), []);
        harness.recordTimeline(`${ID}/no-key-no-rows`, {
          loadedThenRejectedForKey: 2,
          auditRows: 0,
          sent: false,
        });
      } catch (error) {
        journeyFailed = true;
        throw error;
      } finally {
        await closeGateApp(harness, gate, journeyFailed);
      }
    },
  };
}
