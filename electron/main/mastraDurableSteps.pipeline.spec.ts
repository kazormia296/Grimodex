import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import type {
  FixtureBackend,
  FixtureRun,
  SendObservation,
} from "../test-fixtures/mastraDurableStepTurn.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import {
  replayToolOnlyHistory,
  type ObservedCall,
} from "../test-fixtures/mastraDurableStepProtocol.js";

const runChild = promisify(execFile);
const addon = path.resolve(
  __dirname,
  "../native/grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => FixtureBackend;
};
async function readLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, "utf8");
  return text
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as T);
}

async function runTurn(root: string, mode: "continuous" | "interrupt") {
  const dir = path.join(root, mode);
  await mkdir(dir);
  const fixture = path.join(
    __dirname,
    "../test-fixtures",
    "mastraDurableStepTurn.ts",
  );
  await runChild(process.execPath, ["--import", "tsx", fixture, dir, mode], {
    timeout: 45_000,
    killSignal: "SIGKILL",
  });
  return {
    dir,
    scope: JSON.parse(
      await readFile(path.join(dir, "run.json"), "utf8"),
    ) as FixtureRun,
    sends: await readLines<SendObservation>(path.join(dir, "sends.jsonl")),
    effects: await readLines<{ toolCallId: string; id: string }>(
      path.join(dir, "effects.jsonl"),
    ),
  };
}

function inspectDatabase(file: string, runId: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT p.project_id AS projectId, p.chat_session_id AS chatSessionId,
      p.run_id AS runId, p.sdk_message_id AS sdkMessageId, p.step_number AS stepNumber,
      r.turn_id AS turnId, p.parts_json AS parts FROM mastra_message_parts p
      JOIN agent_runs r ON r.run_id=p.run_id WHERE r.run_id=? ORDER BY p.step_number`,
      )
      .all(runId);
    const steps = rows.map(({ parts, ...identity }) => ({
      ...identity,
      calls: (
        JSON.parse(String(parts)) as {
          parts: {
            toolInvocation: { state: string } & ObservedCall;
          }[];
        }
      ).parts.map(({ toolInvocation }) => {
        const { state, ...call } = toolInvocation;
        expect(state).toBe("result");
        return call;
      }),
    }));
    return {
      steps,
      run: db
        .prepare(
          "SELECT status, resumable, not_resumable_reason AS reason FROM agent_runs WHERE run_id=?",
        )
        .get(runId),
    };
  } finally {
    db.close();
  }
}

async function inspectAutomaticBackup(
  fixture: Awaited<ReturnType<typeof runTurn>>,
  inspectOwner?: (backend: FixtureBackend) => Promise<void>,
) {
  const { workspacePath, runId } = fixture.scope;
  const reopened = new Backend(path.join(fixture.dir, "app-data"));
  try {
    const settings = JSON.parse(await reopened.getGlobalSettings());
    await reopened.saveGlobalSettings({
      ...settings,
      userPreferences: {
        ...settings.userPreferences,
        "data.autoBackup": "true",
        "data.backupInterval": "0",
      },
    });
    await reopened.openWorkspace(workspacePath);
    await inspectOwner?.(reopened);
    // Opening a workspace runs the automatic Native backup. Inspect the copy only after atomic rename.
    const backups = path.join(workspacePath, "backups");
    let archive = "";
    await vi.waitFor(
      async () => {
        archive =
          (await readdir(backups)).find((name) =>
            /^grimodex-.*\.db\.gz$/.test(name),
          ) ?? "";
        expect(archive).not.toBe("");
      },
      { timeout: 15_000, interval: 100 },
    );
    const bytes = gunzipSync(await readFile(path.join(backups, archive)));
    const copyFile = path.join(fixture.dir, "copied.db");
    await writeFile(copyFile, bytes);
    return { bytes, ...inspectDatabase(copyFile, runId) };
  } finally {
    await reopened.shutdownWorkspaceLifecycle();
  }
}

function digest(value: unknown) {
  return (
    "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex")
  );
}

it("reproduces the continuous tool-only request from durable batches after process exit, and scrubs terminal and backup bodies", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-durable-steps-"));
  try {
    const continuous = await runTurn(root, "continuous");
    const cut = await runTurn(root, "interrupt");
    const reference = continuous.sends.at(-1)!;
    expect(continuous.sends).toHaveLength(3);
    expect(cut.sends.map((s) => s.request.messages)).toEqual(
      continuous.sends.map((s) => s.request.messages),
    );
    // See the real persisted rows *in* each next model call, before SDK final save.
    expect(cut.sends.map((s) => s.completed.length)).toEqual([0, 1, 2]);
    const ordered = ["alpha", "beta", "gamma"];
    expect(cut.effects).toHaveLength(3);
    expect(cut.effects.map((e) => e.toolCallId).sort()).toEqual(
      ordered.map((id) => "call-" + id),
    );
    const { workspacePath, ...identity } = cut.scope;
    const observed = cut.sends.at(-1)!.completed;
    const calls = observed.flatMap((step) => step.calls);
    expect(observed.map((step) => step.calls.length)).toEqual([2, 1]);
    for (const [index, step] of observed.entries()) {
      expect(step).toMatchObject({
        ...identity,
        stepNumber: index + 1,
        sdkMessageId: expect.any(String),
      });
      expect(step.sdkMessageId.trim()).not.toBe("");
    }
    expect(calls.map((call) => call.sourceBasis)).toEqual(
      ordered.map((id) => [
        { sourceKind: "tree_node", sourceId: id, version: "7" },
      ]),
    );
    const wireCalls = reference.request.messages.flatMap((message) =>
      message.role === "assistant" ? (message.toolUses ?? []) : [],
    );
    const wireResults = reference.request.messages.filter(
      (message) => message.role === "tool_result",
    );
    // Compare both the order of calls and JSON argument keys with the uninterrupted request.
    expect(
      JSON.stringify(
        calls.map((c) => ({
          id: c.toolCallId,
          name: c.toolName,
          input: c.args,
        })),
      ),
    ).toBe(JSON.stringify(wireCalls));
    expect(calls.map((c) => [c.toolCallId, c.result])).toEqual(
      wireResults.map((r) => [r.toolUseId, r.content]),
    );
    expect(wireResults.map((r) => r.content)).toEqual(
      ordered.map((id) => "body for " + id),
    );

    const file = path.join(workspacePath, "grimodex.db");
    const recovered = inspectDatabase(file, identity.runId);
    expect(recovered.steps).toEqual(observed);
    // Rehydrate the fresh SDK solely from the observed database rows and fixed fixture configuration.
    const replay = await replayToolOnlyHistory(
      recovered.steps,
      identity.projectId,
      identity.turnId,
    );
    expect(replay.executions).toBe(0);
    expect(replay.external).toEqual([]);
    expect(replay.requests).toHaveLength(1);
    const bytes = (request: AgentWireArgs) =>
      JSON.stringify({
        ...request,
        auditContext: { ...request.auditContext, executionId: undefined },
      });
    expect(bytes(replay.requests[0])).toBe(bytes(reference.request));
    expect(bytes(cut.sends.at(-1)!.request)).toBe(bytes(reference.request));
    expect(
      cut.sends.map((s) => s.request.auditContext.executionId),
    ).not.toContain(replay.requests[0].auditContext.executionId);

    expect(recovered.run).toMatchObject({ status: "running", resumable: 0 });
    const terminal = inspectDatabase(
      path.join(continuous.scope.workspacePath, "grimodex.db"),
      continuous.scope.runId,
    );
    expect(terminal.run).toMatchObject({ status: "completed", resumable: 0 });
    expect
      .soft(
        terminal.steps.flatMap((s) => s.calls.map((c) => [c.args, c.result])),
      )
      .toEqual(calls.map((call) => [digest(call.args), digest(call.result)]));
    const finishedCopy = await inspectAutomaticBackup(continuous);
    expect(finishedCopy.steps).toEqual(terminal.steps);

    // A new Native owner can inspect Run status without acquiring the previous owner's body.
    const copy = await inspectAutomaticBackup(cut, async (reopened) => {
      expect(
        JSON.parse(await reopened.agentRunGetStatus({ runId: identity.runId })),
      ).toMatchObject({
        runId: identity.runId,
        resumable: false,
        ownedByCaller: false,
      });
      await expect(
        reopened.memoryStepRead({ ...identity, stepNumber: 1 }),
      ).rejects.toThrow("AGENT_RUN_OWNER_MISMATCH");
    });
    for (const { content } of wireResults)
      expect(copy.bytes.includes(Buffer.from(content))).toBe(false);
    expect(copy.steps).toEqual([]);
    expect(copy.run).toMatchObject({
      status: "interrupted",
      resumable: 0,
      reason: "restored_from_copy",
    });
    expect(inspectDatabase(file, identity.runId).steps).toEqual(observed);
    expect(await readLines(path.join(cut.dir, "effects.jsonl"))).toEqual(
      cut.effects,
    );
    expect(await readLines(path.join(cut.dir, "sends.jsonl"))).toEqual(
      cut.sends,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
