import { execFile, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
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
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  FixtureBackend,
  FixtureRun,
  SendObservation,
} from "../test-fixtures/mastraDurableStepTurn.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { loadMastraForTest } from "./mastra/agentModel.testSupport.js";
import type { SavedMastraStep } from "./mastra/durableMemoryHistory.js";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";
import {
  fixtureTreeMutation,
  lostReplyError,
  missingSceneId,
  readFixtureScene,
  replayToolOnlyHistory,
  snippetCallId,
  snippetRequestId,
  snippetTitle,
  snippetTool,
  type ObservedCall,
  type WriteScenario,
} from "../test-fixtures/mastraDurableStepProtocol.js";

// fixture の子は混んだ機械で 1 回に 1 分近くかかるので、子の上限は固まった時にだけ切れる長さにする。
// 1 試験で子を 2 回起こす物があるので、試験の上限は子 2 回分より長くする。
const CHILD_STALL_MS = 120_000;
vi.setConfig({ testTimeout: 300_000 });

const runChild = promisify(execFile);
afterAll(async () => {
  (await loadMastraForTest()).guard.restore();
});
const addon = path.resolve(
  __dirname,
  "../native/grimodex-node",
  "grimodex-node.node",
);
const { Backend } = createRequire(import.meta.url)(addon) as {
  Backend: new (appData: string) => FixtureBackend;
};
async function readLines<T>(file: string): Promise<T[]> {
  const text = (await readFile(file, "utf8")).trimEnd();
  return text ? text.split("\n").map((line) => JSON.parse(line) as T) : [];
}

async function runTurn(
  root: string,
  mode: "continuous" | "interrupt",
  scenario: "read" | "partial" | "scene-revision" | WriteScenario = "read",
) {
  const dir = path.join(root, mode);
  await mkdir(dir);
  const fixture = path.join(
    __dirname,
    "../test-fixtures",
    "mastraDurableStepTurn.ts",
  );
  if (
    scenario === "partial" ||
    scenario === "before-native-write" ||
    scenario === "after-native-commit"
  ) {
    const child = fork(fixture, [dir, mode, scenario], {
      execArgv: ["--import", "tsx"],
      timeout: CHILD_STALL_MS,
      killSignal: "SIGKILL",
    });
    let killedAtBoundary = false;
    child.once("message", (point) => {
      if (point === scenario) killedAtBoundary = child.kill("SIGKILL");
    });
    const [code, signal] = await once(child, "exit");
    expect({ killedAtBoundary, code, signal }).toEqual({
      killedAtBoundary: true,
      code: null,
      signal: "SIGKILL",
    });
  } else {
    await runChild(
      process.execPath,
      ["--import", "tsx", fixture, dir, mode, scenario],
      { timeout: CHILD_STALL_MS, killSignal: "SIGKILL" },
    );
  }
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

async function inspectSnippetEffects(file: string, projectId: string) {
  const db = await openSqliteInChildProcess(file, { readOnly: true });
  try {
    return await db
      .prepare(
        `SELECT
        (SELECT COUNT(*) FROM snippets WHERE project_id = :projectId AND title = :title) AS snippets,
        (SELECT COUNT(*) FROM undo_journal WHERE project_id = :projectId AND id = :requestId) AS journals,
        (SELECT COUNT(*) FROM change_events WHERE project_id = :projectId AND event_uid = :requestId) AS changes,
        (SELECT COUNT(*) FROM narrative_change_transactions WHERE project_id = :projectId AND request_id = :requestId) AS transactions,
        (SELECT COUNT(*) FROM narrative_change_events WHERE project_id = :projectId AND canonical_change_event_uid = :requestId) AS feedEvents`,
      )
      .get({ projectId, title: snippetTitle, requestId: snippetRequestId });
  } finally {
    await db.close();
  }
}

// Each real send has its own execution identity. Everything else, including key order, must match.
function requestBytes(request: AgentWireArgs) {
  return JSON.stringify({
    ...request,
    auditContext: { ...request.auditContext, executionId: undefined },
  });
}

async function inspectDatabase(file: string, runId: string) {
  const db = await openSqliteInChildProcess(file, { readOnly: true });
  try {
    const rows = await db
      .prepare(
        `SELECT p.project_id AS projectId, p.chat_session_id AS chatSessionId,
      p.run_id AS runId, p.sdk_message_id AS sdkMessageId, p.step_number AS stepNumber,
      r.turn_id AS turnId, p.parts_json AS parts FROM mastra_message_parts p
      JOIN agent_runs r ON r.run_id=p.run_id WHERE r.run_id=? ORDER BY p.step_number`,
      )
      .all(runId);
    const steps: SavedMastraStep[] = rows.map(({ parts, ...identity }) => {
      const stored = JSON.parse(String(parts)) as {
        format: number;
        response?: unknown;
        parts: { toolInvocation: { state: string } & ObservedCall }[];
      };
      expect(stored.format).toBe(3);
      return {
        runId: String(identity.runId),
        turnId: String(identity.turnId),
        projectId: String(identity.projectId),
        chatSessionId: String(identity.chatSessionId),
        sdkMessageId: String(identity.sdkMessageId),
        stepNumber: Number(identity.stepNumber),
        ...(stored.response ? { response: stored.response } : {}),
        calls: stored.parts.map(({ toolInvocation }) => toolInvocation),
      };
    });
    return {
      steps,
      run: await db
        .prepare(
          "SELECT status, resumable, not_resumable_reason AS reason, checkpoint_step AS lastCompletedStep FROM agent_runs WHERE run_id=?",
        )
        .get(runId),
    };
  } finally {
    await db.close();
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
    return { bytes, ...(await inspectDatabase(copyFile, runId)) };
  } finally {
    await reopened.shutdownWorkspaceLifecycle();
  }
}

describe("unfinished tool response", () => {
  let root: string;
  let cut: Awaited<ReturnType<typeof runTurn>>;
  const pending = ["alpha", "beta"].map((id) => ({
    state: "call",
    toolCallId: "call-" + id,
    toolName: "get_scene",
    args: savedArgs({ id, chapter: "A" }),
    result: null,
  }));
  const partial = [
    {
      ...pending[0],
      state: "result",
      result: "body for alpha",
      sourceBasis: [
        { sourceKind: "tree_node", sourceId: "alpha", version: "7" },
      ],
    },
    pending[1],
  ];
  const snapshot = async (name: string) =>
    JSON.parse(await readFile(path.join(cut.dir, name), "utf8"));
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "grimodex-partial-"));
    cut = await runTurn(root, "interrupt", "partial");
    // 子の上限より長くして、止まった子はその上限で失敗させる。
  }, 180_000);
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("opens the response before the first tool executes", async () => {
    const { workspacePath: _path, ...identity } = cut.scope;
    expect(await snapshot("open.json")).toEqual({
      ...identity,
      stepNumber: 1,
      sdkMessageId: "mp9-assistant",
      calls: pending,
      response: {
        blocks: [
          {
            type: "thinking",
            content: "think",
            summary: "summary",
            signature: "sig",
          },
          { type: "text", content: "reading" },
          { type: "tool_use", id: "call-alpha" },
          { type: "tool_use", id: "call-beta" },
        ],
      },
    });
  });

  it("reads the first result while the second call is pending", async () => {
    expect(await snapshot("partial.json")).toEqual({
      ...(await snapshot("open.json")),
      calls: partial,
    });
  });

  it("keeps the open step and the filled result after interruption", async () => {
    const { workspacePath, runId } = cut.scope;
    const reopened = new Backend(path.join(cut.dir, "app-data"));
    try {
      await reopened.openWorkspace(workspacePath);
      await reopened.agentRunRecover({
        minActivityAgeSecs: 0,
        finalizingEvidence: [],
      });
      const db = await inspectDatabase(
        path.join(workspacePath, "grimodex.db"),
        runId,
      );
      expect(db.run).toMatchObject({
        status: "interrupted",
        lastCompletedStep: 0,
      });
      expect(db.steps).toEqual([
        { ...(await snapshot("open.json")), calls: partial },
      ]);
    } finally {
      await reopened.shutdownWorkspaceLifecycle();
    }
  });
});

function digest(value: unknown) {
  return (
    "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex")
  );
}

// ここの fixture は文字列の平坦な引数だけを使う。段に全文がないことを独立に検査する。
function savedArgs(input: Record<string, string>) {
  const json = JSON.stringify(input, Object.keys(input).sort());
  return { digest: createHash("sha256").update(json).digest("hex") };
}

// 再生用の引数は固定の試験入力から渡し、段の照合値が違えば再生しない。
function verifiedSteps(
  steps: readonly SavedMastraStep[],
  inputs: Record<string, string>[],
) {
  let index = 0;
  return steps.map((step) => ({
    ...step,
    calls: step.calls.map((call) => {
      const args = inputs[index++]!;
      expect(call.args).toEqual(savedArgs(args));
      return { ...call, args };
    }),
  }));
}

it("reproduces the continuous tool-only request with verified fixture arguments after process exit, and scrubs terminal and backup bodies", async () => {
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
        sdkMessageId: "mp9-assistant",
      });
      expect(step.calls).toMatchObject(
        step.calls.map(() => ({ state: "result" })),
      );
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
    const file = path.join(workspacePath, "grimodex.db");
    const recovered = await inspectDatabase(file, identity.runId);
    expect(recovered.steps).toEqual(observed);
    const replaySteps = verifiedSteps(
      recovered.steps,
      ordered.map((id) => ({ id, chapter: "A" })),
    );
    // Compare both the order of calls and JSON argument keys with the uninterrupted request.
    expect(
      JSON.stringify(
        replaySteps
          .flatMap((step) => step.calls)
          .map((c) => ({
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

    const input = {
      steps: replaySteps,
      scope: identity,
      lastCompletedStep: Number(recovered.run?.lastCompletedStep),
    };
    const replay = await replayToolOnlyHistory(input);
    expect(replay.executions).toBe(0);
    expect(replay.external).toEqual([]);
    expect(replay.requests).toHaveLength(1);
    expect(requestBytes(replay.requests[0])).toBe(
      requestBytes(reference.request),
    );
    expect(requestBytes(cut.sends.at(-1)!.request)).toBe(
      requestBytes(reference.request),
    );
    expect(
      cut.sends.map((s) => s.request.auditContext.executionId),
    ).not.toContain(replay.requests[0].auditContext.executionId);

    const changed = await replayToolOnlyHistory({
      ...input,
      evaluate: async (call) =>
        call.toolCallId === "call-beta" ? "changed" : "current",
    });
    expect(changed.executions).toBe(0);
    expect(changed.external).toEqual([]);
    expect(changed.requests).toHaveLength(1);
    expect(changed.requests[0].messages).toEqual(
      reference.request.messages.map((message) => {
        if (message.role === "tool_result" && message.toolUseId === "call-beta")
          return {
            ...message,
            content: expect.stringContaining("source changed"),
          };
        return message;
      }),
    );
    expect(requestBytes(changed.requests[0])).not.toContain("body for beta");
    await expect(
      replayToolOnlyHistory({
        ...input,
        evaluate: async (call) =>
          call.toolCallId === "call-beta" ? "hidden" : "current",
      }),
    ).rejects.toThrow("MASTRA_MEMORY_REENTRY_HIDDEN_SOURCE");

    expect(recovered.run).toMatchObject({ status: "running", resumable: 0 });
    const terminal = await inspectDatabase(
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
    expect((await inspectDatabase(file, identity.runId)).steps).toEqual(
      observed,
    );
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

it("uses current Native scene revisions to remove changed and deleted results from the next request", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-scene-replay-"));
  try {
    const cut = await runTurn(root, "interrupt", "scene-revision");
    const { workspacePath, ...scope } = cut.scope;
    const reference = cut.sends.at(-1)!.request;
    const recovered = await inspectDatabase(
      path.join(workspacePath, "grimodex.db"),
      scope.runId,
    );
    const reopened = new Backend(path.join(cut.dir, "app-data"));
    try {
      await reopened.openWorkspace(workspacePath);
      const evaluate = async ({
        sourceBasis,
      }: ObservedCall): Promise<"current" | "changed"> => {
        const source = sourceBasis?.[0];
        if (source?.sourceKind !== "tree_node" || !("version" in source))
          throw new Error("missing the fixture scene revision");
        const scene = await readFixtureScene(
          reopened,
          scope.projectId,
          source.sourceId,
        );
        return scene && String(scene.version) === source.version
          ? "current"
          : "changed";
      };
      const input = {
        scope,
        steps: verifiedSteps(
          recovered.steps,
          ["alpha", "beta", "gamma"].map((id) => ({ id, chapter: "A" })),
        ),
        lastCompletedStep: Number(recovered.run?.lastCompletedStep),
        evaluate,
      };
      const replay = await replayToolOnlyHistory(input);
      expect(replay.executions).toBe(0);
      expect(replay.external).toEqual([]);
      expect(replay.requests).toHaveLength(1);
      expect(requestBytes(replay.requests[0])).toBe(requestBytes(reference));

      await reopened.treeNodePatch({
        ...fixtureTreeMutation(scope.projectId, "mp9-change-beta"),
        nodeId: "beta",
        patch: { title: "Changed beta" },
        baseVersion: 0,
        bumpVersion: true,
        updatedAt: new Date().toISOString(),
      });
      await reopened.treeNodeDelete({
        ...fixtureTreeMutation(scope.projectId, "mp9-delete-gamma"),
        nodeId: "gamma",
      });

      const changed = await replayToolOnlyHistory(input);
      expect(changed.executions).toBe(0);
      expect(changed.external).toEqual([]);
      expect(changed.requests).toHaveLength(1);
      expect(changed.requests[0].messages).toEqual(
        reference.messages.map((message) => {
          if (
            message.role === "tool_result" &&
            (message.toolUseId === "call-beta" ||
              message.toolUseId === "call-gamma")
          )
            return {
              ...message,
              content: expect.stringContaining("source changed"),
            };
          return message;
        }),
      );
      expect(requestBytes(changed.requests[0])).not.toContain("body for beta");
      expect(requestBytes(changed.requests[0])).not.toContain("body for gamma");
    } finally {
      expect(
        JSON.parse(await reopened.shutdownWorkspaceLifecycle()),
      ).toMatchObject({
        status: "closed",
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { scenario: "missing-scene", count: 0 },
  { scenario: "lost-reply", count: 1 },
] as const)(
  "replays the saved $scenario write error with $count committed snippet and no writer retry",
  async ({ scenario, count }) => {
    const root = await mkdtemp(
      path.join(os.tmpdir(), "grimodex-write-replay-"),
    );
    try {
      const continuous = await runTurn(root, "continuous", scenario);
      const cut = await runTurn(root, "interrupt", scenario);
      const expectedEffects = {
        snippets: count,
        journals: count,
        changes: count,
        transactions: count,
        feedEvents: count,
      };
      for (const fixture of [continuous, cut]) {
        expect(fixture.effects).toEqual([
          { toolCallId: snippetCallId, id: snippetRequestId },
        ]);
        expect(fixture.sends.map((send) => send.completed.length)).toEqual([
          0, 1,
        ]);
        expect(
          await inspectSnippetEffects(
            path.join(fixture.scope.workspacePath, "grimodex.db"),
            fixture.scope.projectId,
          ),
        ).toEqual(expectedEffects);
      }
      const { workspacePath, projectId, runId } = cut.scope;
      const file = path.join(workspacePath, "grimodex.db");
      const recovered = await inspectDatabase(file, runId);
      expect(recovered.run).toMatchObject({ status: "running", resumable: 0 });
      expect(recovered.steps).toEqual(cut.sends[1].completed);
      const args = {
        title: snippetTitle,
        ...(scenario === "missing-scene" ? { sceneId: missingSceneId } : {}),
      };
      const expectedError =
        scenario === "missing-scene"
          ? expect.stringContaining("snippet scene is not in project")
          : lostReplyError;
      expect(recovered.steps[0].calls).toEqual([
        {
          state: "result",
          toolCallId: snippetCallId,
          toolName: snippetTool.name,
          args: savedArgs(args),
          result: { type: "error-text", value: expectedError },
        },
      ]);
      const reference = continuous.sends[1].request;
      expect(
        reference.messages.filter((message) => message.role === "tool_result"),
      ).toMatchObject([
        {
          toolUseId: snippetCallId,
          isError: true,
          content:
            "Error: " +
            (recovered.steps[0].calls[0].result as { value: string }).value,
        },
      ]);
      const replay = await replayToolOnlyHistory({
        steps: verifiedSteps(recovered.steps, [args]),
        scope: cut.scope,
        lastCompletedStep: Number(recovered.run?.lastCompletedStep),
        definition: snippetTool,
      });
      expect(replay.requests).toHaveLength(1);
      expect(requestBytes(replay.requests[0])).toBe(requestBytes(reference));
      expect(requestBytes(cut.sends[1].request)).toBe(requestBytes(reference));
      expect(replay.requests[0].auditContext.executionId).not.toBe(
        cut.sends[1].request.auditContext.executionId,
      );
      expect(replay.executions).toBe(0);
      expect(replay.external).toEqual([]);
      expect(await inspectSnippetEffects(file, projectId)).toEqual(
        expectedEffects,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each([
  { point: "before-native-write", count: 0 },
  { point: "after-native-commit", count: 1 },
] as const)(
  "recovers after SIGKILL $point with $count committed write and no SDK result step",
  async ({ point, count }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "grimodex-write-crash-"));
    try {
      const cut = await runTurn(root, "interrupt", point);
      const { projectId, runId, workspacePath } = cut.scope;
      const file = path.join(workspacePath, "grimodex.db");
      const expectedEffects = {
        snippets: count,
        journals: count,
        changes: count,
        transactions: count,
        feedEvents: count,
      };
      expect(cut.sends.map((send) => send.completed)).toEqual([[]]);
      expect(cut.effects).toEqual(
        count ? [{ toolCallId: snippetCallId, id: snippetRequestId }] : [],
      );
      const beforeRecovery = await inspectDatabase(file, runId);
      expect(beforeRecovery).toEqual({
        run: {
          status: "running",
          resumable: 0,
          reason: "route_unsupported",
          lastCompletedStep: 0,
        },
        steps: [
          {
            runId,
            projectId,
            chatSessionId: cut.scope.chatSessionId,
            turnId: cut.scope.turnId,
            stepNumber: 1,
            sdkMessageId: "mp9-assistant",
            response: { blocks: [{ type: "tool_use", id: snippetCallId }] },
            calls: [
              {
                state: "call",
                toolCallId: snippetCallId,
                toolName: snippetTool.name,
                args: savedArgs({ title: snippetTitle }),
                result: null,
              },
            ],
          },
        ],
      });
      expect(await inspectSnippetEffects(file, projectId)).toEqual(
        expectedEffects,
      );

      const reopened = new Backend(path.join(cut.dir, "app-data"));
      try {
        await reopened.openWorkspace(workspacePath);
        const recovered = JSON.parse(
          await reopened.agentRunRecover({
            minActivityAgeSecs: 0,
            finalizingEvidence: [],
          }),
        );
        expect(recovered).toEqual([
          {
            outcome: "recovered",
            results: [{ runId, version: 1, outcome: "interrupted" }],
          },
        ]);
        const status = JSON.parse(await reopened.agentRunGetStatus({ runId }));
        expect(status).toMatchObject({
          runId,
          status: "interrupted",
          version: 1,
          ownedByCaller: false,
          resumable: false,
          notResumableReason: "route_unsupported",
        });
        await expect(
          reopened.agentRunClaim({
            runId,
            expectedVersion: status.version,
            requestId: "write-crash-claim",
            gate: { kind: "allowed" },
          }),
        ).rejects.toThrow("AGENT_RUN_NOT_RESUMABLE");
        expect(JSON.parse(await reopened.agentRunGetStatus({ runId }))).toEqual(
          status,
        );
      } finally {
        await reopened.shutdownWorkspaceLifecycle();
      }
      expect((await inspectDatabase(file, runId)).steps).toEqual(
        beforeRecovery.steps,
      );
      expect(await inspectSnippetEffects(file, projectId)).toEqual(
        expectedEffects,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
