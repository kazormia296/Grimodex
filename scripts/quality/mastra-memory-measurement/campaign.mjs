import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";

export const INPUT_BUDGET = 1_500_000;
const schedule = Array.from({ length: 5 }, () => [
  "observer",
  "reflector",
  "observer",
  "observer",
  "observer",
]).flat();

export function openLedger(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS samples (
      slot INTEGER PRIMARY KEY, role TEXT NOT NULL, model TEXT NOT NULL,
      status TEXT NOT NULL, charged INTEGER NOT NULL, input INTEGER, output INTEGER, estimated_usd REAL,
      provider_ms INTEGER, session_ms INTEGER, names INTEGER, chronology INTEGER, setting INTEGER
    ) STRICT`);
  return db;
}

function rows(db) {
  return db.prepare("SELECT * FROM samples ORDER BY slot").all();
}

export function previousStop(db, model, samples = rows(db)) {
  if (samples.some((row) => row.status !== "ok")) return "unfinished-or-failed";
  if (samples.length === schedule.length) return "complete";
  if (model && samples.some((row) => row.model !== model))
    return "model-changed";
}

function reserve(db, model, maximum, capture) {
  if (!Number.isSafeInteger(maximum) || maximum <= 0)
    throw new Error("INVALID_MAXIMUM");
  db.exec("BEGIN IMMEDIATE");
  try {
    const samples = rows(db);
    const slot = samples.length;
    const charged = samples.reduce((sum, row) => sum + row.charged, 0);
    let stop = previousStop(db, model, samples);
    if (!stop && maximum >= INPUT_BUDGET - charged) stop = "input-budget";
    if (stop) {
      db.exec("COMMIT");
      return { stop };
    }
    const role = schedule[slot];
    const sample = {
      slot,
      role,
      index: samples.filter((r) => r.role === role).length,
    };
    const planned = capture ? capture.prepare(sample, model) : sample;
    if (planned.stop) {
      db.exec("COMMIT");
      return planned;
    }
    db.prepare(
      "INSERT INTO samples(slot,role,model,status,charged) VALUES(?,?,?,'reserved',?)",
    ).run(slot, role, model, maximum);
    db.exec("COMMIT");
    return planned;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function percentile(samples, field, fraction) {
  const times = samples
    .filter((row) => row.status === "ok")
    .map((row) => row[field])
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return times.length ? times[Math.ceil(fraction * times.length) - 1] : null;
}

export function report(db, stop) {
  const samples = rows(db);
  return {
    stop,
    chargedInput: samples.reduce((n, r) => n + r.charged, 0),
    roles: Object.fromEntries(
      ["observer", "reflector"].map((role) => {
        const measured = samples.filter((row) => row.role === role);
        return [
          role,
          {
            measured: measured.filter((row) => row.status === "ok").length,
            failed: measured.filter((row) => row.status === "failed").length,
            pending: measured.filter((row) => row.status === "reserved").length,
            input: measured.reduce((n, r) => n + (r.input ?? 0), 0),
            output: measured.reduce((n, r) => n + (r.output ?? 0), 0),
            estimatedUsd:
              measured.some((r) => r.estimated_usd == null) || !measured.length
                ? null
                : measured.reduce((sum, r) => sum + r.estimated_usd, 0),
            providerMs: {
              p50: percentile(measured, "provider_ms", 0.5),
              p95: percentile(measured, "provider_ms", 0.95),
            },
            sessionMs: {
              p50: percentile(measured, "session_ms", 0.5),
              p95: percentile(measured, "session_ms", 0.95),
            },
            fixtureMatches: Object.fromEntries(
              ["names", "chronology", "setting"].map((k) => [
                k,
                measured.filter((r) => r[k] === 1).length,
              ]),
            ),
          },
        ];
      }),
    ),
  };
}

export async function runCampaign({
  db,
  limits,
  generate,
  runSessionSample,
  capture,
  now = () => performance.now(),
}) {
  for (;;) {
    const sample = reserve(db, limits.model, limits.maxInput, capture);
    if (sample.stop) return report(db, sample.stop);
    const start = now();
    let sent = false;
    let usage;
    let facts;
    let providerMs = null;
    try {
      facts = await runSessionSample({
        ...sample,
        model: limits.model,
        maxTokens: limits.maxOutput,
        async send(payload) {
          if (sent) throw new Error("SAMPLE_ALREADY_SENT");
          sent = true;
          const before = now();
          try {
            const reply = await generate(limits.model, payload, sample.role);
            if (
              !Number.isSafeInteger(reply.input) ||
              reply.input < 0 ||
              reply.input > limits.maxInput ||
              !Number.isSafeInteger(reply.output) ||
              reply.output < 0
            )
              throw new Error("INVALID_USAGE");
            usage = {
              input: reply.input,
              output: reply.output,
              estimatedUsd: reply.estimatedUsd ?? null,
            };
            if (Number.isSafeInteger(reply.providerMs) && reply.providerMs >= 0)
              providerMs = reply.providerMs;
            if (!reply.text) throw new Error("INCOMPLETE_PROVIDER_RESPONSE");
            return reply.text;
          } finally {
            providerMs ??= Math.round(now() - before);
          }
        },
      });
      if (
        !usage ||
        !["names", "chronology", "setting"].every(
          (k) => typeof facts?.[k] === "boolean",
        )
      )
        throw new Error("INCOMPLETE_SAMPLE");
      db.prepare(
        "UPDATE samples SET status='ok',charged=?,input=?,output=?,estimated_usd=?,provider_ms=?,session_ms=?,names=?,chronology=?,setting=? WHERE slot=? AND status='reserved'",
      ).run(
        usage.input,
        usage.input,
        usage.output,
        usage.estimatedUsd,
        providerMs,
        Math.round(now() - start),
        +facts.names,
        +facts.chronology,
        +facts.setting,
        sample.slot,
      );
    } catch (error) {
      const inputMismatch =
        !sent &&
        sample.comparisonArm &&
        error?.message === "COMPARISON_INPUT_MISMATCH";
      if (inputMismatch) usage = { input: 0, output: 0, estimatedUsd: 0 };
      // An interrupted/ambiguous POST can have incurred the whole reservation.
      // Mark this sample terminal without issuing another provider request.
      db.prepare(
        "UPDATE samples SET status='failed',charged=coalesce(?,charged),input=?,output=?,estimated_usd=?,provider_ms=?,session_ms=? WHERE slot=? AND status='reserved'",
      ).run(
        usage?.input ?? null,
        usage?.input ?? null,
        usage?.output ?? null,
        usage?.estimatedUsd ?? null,
        providerMs,
        Math.round(now() - start),
        sample.slot,
      );
      return report(
        db,
        inputMismatch ? "comparison-input-mismatch" : "sample-failed",
      );
    }
    if (capture) {
      try {
        capture.record(facts);
      } catch {
        // The successful paid slot has already been settled. Never rerun it for a missing file.
        return report(db, "output-save-failed");
      }
    }
  }
}
