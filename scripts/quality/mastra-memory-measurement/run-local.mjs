// Explicit local CLI. SDK diagnostics run in a keyless worker with captured output.
import { mkdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { comparisonCapture, stateDirectory } from "./compare-local.mjs";
import { checkModel, anthropicTransport } from "./anthropic.mjs";
import { openLedger, previousStop, report, runCampaign } from "./campaign.mjs";

export function isolatedSample({
  send,
  role,
  index,
  model,
  maxTokens,
  comparisonArm,
  expectedInputHash,
}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new globalThis.URL(import.meta.url), {
      workerData: {
        role,
        index,
        model,
        maxTokens,
        comparisonArm,
        expectedInputHash,
      },
      env: { MASTRA_OFFLINE: "true", MASTRA_TELEMETRY_DISABLED: "1" },
      execArgv: [],
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const fail = () => reject(new Error("SDK_SAMPLE_FAILED"));
    worker.on("error", fail);
    worker.on("exit", fail);
    worker.on("message", async (msg) => {
      if (msg.kind === "done") return resolve(msg.facts);
      if (msg.kind === "comparison-mismatch" && comparisonArm)
        return reject(new Error("COMPARISON_INPUT_MISMATCH"));
      if (msg.kind !== "send") return fail();
      try {
        const text = await send(msg.payload);
        worker.postMessage({ ok: true, text });
      } catch {
        worker.postMessage({ ok: false });
      }
    });
  });
}

if (!isMainThread) {
  // The SDK model can request text from the parent. All HTTP authority stays there.
  globalThis.fetch = async () => {
    throw new Error("SDK_NETWORK_DISABLED");
  };
  try {
    const { runSessionSample } = await import("./session.mjs");
    const facts = await runSessionSample({
      ...workerData,
      send: (payload) =>
        new Promise((resolve, reject) => {
          parentPort.once("message", (response) =>
            response.ok
              ? resolve(response.text)
              : reject(new Error("PROVIDER_REQUEST_FAILED")),
          );
          parentPort.postMessage({ kind: "send", payload });
        }),
    });
    parentPort.postMessage({ kind: "done", facts });
  } catch (error) {
    parentPort.postMessage({
      kind:
        error?.message === "COMPARISON_INPUT_MISMATCH"
          ? "comparison-mismatch"
          : "failed",
    });
  } finally {
    parentPort.close();
  }
} else if (import.meta.main) {
  const [action, name, ...extra] = process.argv.slice(2);
  const saveOutputs =
    extra.length === 1 && extra[0] === "--save-synthetic-comparison";
  let db;
  try {
    if (
      action !== "--local-keyring" ||
      (extra.length && !saveOutputs) ||
      !process.stdin.isTTY ||
      process.env.CI ||
      process.env.GITHUB_ACTIONS
    )
      throw new Error();
    checkModel(name);
    process.umask(0o077);
    const directory = stateDirectory();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    db = openLedger(path.join(directory, "campaign.sqlite"));
    const stop = previousStop(db, name);
    let summary;
    if (stop) {
      summary = report(db, stop);
    } else {
      const { buildRustDriver } = await import("./rust-driver.mjs");
      const invoke = await buildRustDriver();
      const { keyFromProductStore } =
        await import("../chronicle-prompt-cache-diag/key-source.mjs");
      const { key } = await keyFromProductStore();
      const transport = anthropicTransport(key, invoke);
      const limits = await transport.resolve(name);
      summary = await runCampaign({
        db,
        limits,
        generate: transport.generate,
        runSessionSample: isolatedSample,
        ...(saveOutputs && { capture: comparisonCapture(directory) }),
      });
    }
    process.stdout.write(JSON.stringify(summary) + "\n");
    if (summary.stop !== "complete") process.exitCode = 1;
  } catch (error) {
    const reason =
      error?.message === "MODEL_PRICE_UNAVAILABLE"
        ? "MODEL_PRICE_UNAVAILABLE"
        : error?.message === "MODEL_UNAVAILABLE"
          ? "MODEL_UNAVAILABLE"
          : "MP10_MEASUREMENT_STOPPED";
    process.stderr.write(reason + "\n");
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
