import { ipcMain } from "electron";
import { expect, it, vi } from "vitest";
import { IPC } from "../shared/ipcContract.js";
import {
  MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { deferred } from "../test-fixtures/deferred.js";
import { nativeSqlPolicyV3 } from "./d2aSqlPolicyFixture.js";
import { createProfileEgressGate } from "./profileEgress.js";
import {
  fixture,
  projectId,
  records,
  writes,
} from "./mastraTurnOwner.stopWrite.testSupport.js";
import {
  agentAuthorityRequestId,
  consumeAndBindAgentAuthorityCapability,
  registerIpcRouter,
} from "./ipc.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));

const treeRow = { tempId: "tmp:s", nodeType: "scene", title: "test" };
const tree = {
  id: "tree-1",
  name: "apply_ai_tree_plan" as const,
  input: {
    kind: "scaffold",
    ops: [{ op: "create", ...treeRow, parentRef: null }],
  },
};

const body = {
  id: "body-1",
  name: "propose_scene_body",
  input: { sceneId: "scene", text: "test", mode: "append" },
} as const;
const staged = { stagingId: "stage-1", sceneId: "scene", status: "proposed" };
const command = {
  id: "command-1",
  name: "run_app_command",
  input: { command: "focusScenes" },
} as const;
const setting = {
  id: "setting-1",
  name: "propose_setting_change",
  input: { key: "editor.fontSize", value: "16" },
} as const;
const help = {
  id: "help-1",
  name: "get_app_help",
  input: { id: "topic:layout.presets" },
} as const;

async function workspaceGate(h: ReturnType<typeof fixture>) {
  const gate = await createProfileEgressGate({
    ...h.backend,
    initializeProfileEgress: async () =>
      JSON.stringify({
        profileId: "profile",
        callerEpoch: 1,
        restricted: false,
        handlesInvalidated: false,
        inFlightStopped: true,
        sqlPolicy: nativeSqlPolicyV3(),
      }),
    registerProfileEgressCaller: vi.fn(),
    invalidateProfileEgressCallers: vi.fn(),
  });
  // Open の結果が先に届き、同じ workspace の通知だけを待っている状態。
  gate.observeWorkspaceOpenResult?.(
    {
      status: "ready",
      lifecycle: {
        schemaVersion: 1,
        revision: 1,
        status: "ready",
        activation: "ready",
        bindingToken: "first",
      },
    },
    "/first",
  );
  h.context.callerIdentity = gate.issueCallerIdentity(h.context.sender.id);
  expect(h.context.callerIdentity.workspaceId).toBe("/first");
  h.profile.isIssuedCallerIdentity = gate.isIssuedCallerIdentity.bind(gate);
  return gate;
}

function holdPolicyRead(h: ReturnType<typeof fixture>, timeout = false) {
  const pending = deferred<string>();
  const entered = deferred<void>();
  const dbExecute = vi
    .fn(h.backend.dbExecute)
    .mockReturnValueOnce(pending.promise);
  h.bindWriteCapability.mockImplementationOnce((...args) => {
    if (timeout) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.backend.dbExecute = dbExecute;
    entered.resolve();
    return consumeAndBindAgentAuthorityCapability(...args);
  });
  return { pending, entered, dbExecute };
}

it("書込みの方針を待つ間に同じ workspace の通知が届いても書込みを完了する", async () => {
  const h = fixture([writes[0]!]);
  const gate = await workspaceGate(h);
  const { pending, entered, dbExecute } = holdPolicyRead(h);
  const started = h.start();
  try {
    await Promise.race([entered.promise, started]);
    expect(dbExecute).toHaveBeenCalledExactlyOnceWith(
      "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
      [projectId],
      "get",
      JSON.stringify(h.context.callerIdentity),
    );
    gate.observeBackendEvent?.("workspace:opened", { path: "/first" });
    pending.resolve(h.policyRow(true));
    await expect(started).resolves.toMatchObject({ status: "completed" });
    expect(h.writer).toHaveBeenCalledOnce();
  } finally {
    pending.resolve("{}");
  }
});

it.each([
  "送信元",
  "窓",
  "workspace",
  "profile",
  "caller identity",
  "上限超過",
  "方針の拒否",
])(
  "書込みの方針を待つ間の変化（%s）で書き込まず、許可は再利用できない",
  async (changed) => {
    const h = fixture([writes[0]!]);
    const gate = changed === "workspace" ? await workspaceGate(h) : null;
    const { pending, entered, dbExecute } = holdPolicyRead(
      h,
      changed === "上限超過",
    );
    const started = h.start();
    try {
      await Promise.race([entered.promise, started]);
      const args = h.bindWriteCapability.mock.calls[0]!;
      expect(args[1].agentAuthorityCapability).toBeTruthy();
      expect(dbExecute).toHaveBeenCalledExactlyOnceWith(
        "SELECT ai_policy FROM projects WHERE id = ? LIMIT 1",
        [projectId],
        "get",
        JSON.stringify(h.context.callerIdentity),
      );
      if (changed === "送信元") h.context.sender.isDestroyed = () => true;
      if (changed === "窓") h.context.win.isDestroyed = () => true;
      gate?.observeBackendEvent?.("workspace:opened", { path: "/second" });
      if (changed === "profile") h.profile.activating = true;
      if (changed === "caller identity")
        h.profile.isIssuedCallerIdentity = () => false;
      if (changed === "上限超過") {
        const binding = h.bindWriteCapability.mock.results[0]!.value;
        await vi.advanceTimersByTimeAsync(9_999);
        expect(await Promise.race([binding, "pending"])).toBe("pending");
        await vi.advanceTimersByTimeAsync(1);
        expect(await Promise.race([binding, "pending"])).toBeNull();
        vi.useRealTimers();
      } else {
        pending.resolve(h.policyRow(changed !== "方針の拒否"));
      }
      const denied = changed === "上限超過" || changed === "方針の拒否";
      if (denied || changed === "窓") {
        if (changed === "方針の拒否")
          await expect(
            h.bindWriteCapability.mock.results[0]!.value,
          ).resolves.toBeNull();
        await expect(started).resolves.toMatchObject({
          status: "completed",
          loopResult: {
            toolCallRecords: [
              {
                resultSummary: denied
                  ? "MASTRA_AGENT_WRITE_CAPABILITY_INVALID"
                  : "MASTRA_AGENT_TURN_ABORTED: sender-gone",
              },
            ],
          },
        });
      } else if (gate) {
        await expect(started).rejects.toThrow(
          /MASTRA_AGENT_TURN_ABORTED: workspace-switch/,
        );
        expect(gate.issueCallerIdentity(h.context.sender.id).workspaceId).toBe(
          "/second",
        );
      } else {
        await expect(started).rejects.toThrow(/MASTRA_AGENT_TURN_ABORTED/);
      }
      pending.resolve(h.policyRow(true));
      await expect(
        consumeAndBindAgentAuthorityCapability(...args),
      ).resolves.toBeNull();
      expect(h.writer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      pending.resolve("{}");
    }
  },
);

async function stopDuringWrite(
  h: ReturnType<typeof fixture>,
  n: number,
  outcome: "success" | "failure" | "missing",
) {
  const entered = deferred<void>();
  const pending = deferred<string>();
  if (n === 2)
    h.writer.mockResolvedValueOnce(JSON.stringify(records[0]!.content));
  h.writer.mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  });
  const started = h.run();
  await entered.promise;
  expect(h.stop()).toBe(true);
  if (outcome === "failure") pending.reject(new Error("write failed"));
  else if (outcome === "missing") pending.resolve("null");
  else pending.resolve(JSON.stringify(records[n - 1]!.content));
  const loop = await started;
  expect(h.sends()).toBe(n);
  expect(h.writer).toHaveBeenCalledTimes(n);
  expect(h.sendWriteCompleted).toHaveBeenCalledTimes(
    outcome === "success" ? n : n - 1,
  );
  expect(loop.stoppedReason).toBe("aborted");
  return loop;
}

it.each([
  ["S1", 2, "success"],
  ["S2", 2, "failure"],
  ["S2", 2, "missing"],
  ["S3", 1, "success"],
] as const)("%s: Stop during Native write %i (%s)", async (_, n, outcome) => {
  const loop = await stopDuringWrite(fixture(), n, outcome);
  const expected = records.slice(0, outcome === "success" ? n : n - 1);
  expect(loop.toolCallRecords).toEqual(expected);
  expect(loop.usage.totalTokens).toBe(
    expected.reduce((sum, r) => sum + r.tokensUsed, 0),
  );
});

const nearLimit = "x".repeat(MASTRA_AGENT_TURN_TOTAL_TEXT_UTF16_MAX - 1500);

it("W1: Stop drops an overflowing write but charges both writes", async () => {
  const h = fixture(
    [writes[0]!, { ...writes[1]!, input: { title: "x".repeat(2048) } }],
    nearLimit,
  );
  const loop = await stopDuringWrite(h, 2, "success");
  expect(loop.finalText.length).toBe(nearLimit.length);
  expect(loop.toolCallRecords).toEqual([records[0]]);
  expect(loop.usage.totalTokens).toBe(
    records[0]!.tokensUsed + records[1]!.tokensUsed,
  );
});

it("W2: Stop drops an overflowing UI result but charges both calls", async () => {
  const h = fixture([writes[0]!, command], nearLimit);
  const started = h.run();
  const { requestId, toolCallId } = await h.question;
  const answer = await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: command.name,
      content: { test: true },
      summary: "x".repeat(2048),
      undoId: "undo-layout",
      tokensUsed: 7,
    },
  });
  expect(answer.status).toBe("accepted");
  expect(h.stop()).toBe(true);
  const loop = await started;
  expect(loop.stoppedReason).toBe("aborted");
  expect(loop.finalText.length).toBe(nearLimit.length);
  expect(loop.toolCallRecords).toEqual([records[0]]);
  expect(loop.usage.totalTokens).toBe(records[0]!.tokensUsed + 7);
});

it("W3: Stop cannot rescue a tree write without an undo ID as a UI proposal", async () => {
  const h = fixture([tree]);
  const started = h.run();
  const { requestId, toolCallId } = await h.question;
  const answer = await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: tree.name,
      content: { createdIds: ["s"] },
      summary: "invalid tree result",
      settingProposal: { id: "proposal-1", ...setting.input },
      tokensUsed: 7,
    },
  });
  expect(answer.status).toBe("accepted");
  expect(h.stop()).toBe(true);
  const loop = await started;
  expect(loop.stoppedReason).toBe("aborted");
  expect(loop.toolCallRecords).toEqual([]);
  expect(loop.usage.totalTokens).toBe(0);
});

it("W4: Stop keeps both writes when the next response reuses the ID", async () => {
  const h = fixture([writes[0]!, { ...writes[1]!, id: writes[0]!.id }]);
  const loop = await stopDuringWrite(h, 2, "success");
  expect(loop.toolCallRecords).toEqual(records);
  expect(loop.usage.totalTokens).toBe(
    records[0]!.tokensUsed + records[1]!.tokensUsed,
  );
});

it.each([
  ["X1", null, { error: "" }, false],
  ["X2", staged, { error: "" }, false],
  ["X3", null, {}, false],
  ["X4", staged, {}, true],
] as const)(
  "%s: Stop after accepting a scene body proposal result",
  async (_, content, fields, keep) => {
    const h = fixture([body]);
    const started = h.run();
    const { requestId, toolCallId } = await h.question;
    const answer = await h.owner.answer(h.context, {
      requestId,
      result: {
        toolCallId,
        name: body.name,
        content,
        summary: "staged",
        tokensUsed: 7,
        ...fields,
      },
    });
    expect(answer.status).toBe("accepted");
    expect(h.stop()).toBe(true);
    const loop = await started;
    expect(loop.stoppedReason).toBe("aborted");
    expect.soft(loop.toolCallRecords).toEqual(
      keep
        ? [
            {
              name: body.name,
              params: body.input,
              content: staged,
              resultSummary: "staged",
              tokensUsed: 7,
            },
          ]
        : [],
    );
    expect(loop.usage.totalTokens).toBe(keep ? 7 : 0);
  },
);

function treePayload(question: MastraAgentTurnQuestionPayload) {
  const { toolCallId, authorization } = question;
  const { executionId, chatMessageId, mainOwnedProvenanceId, capability } =
    authorization!;
  return {
    ...question.args,
    projectId,
    requestId: agentAuthorityRequestId({
      toolName: tree.name,
      projectId,
      executionId,
      toolCallId,
    }),
    origin: "ai-apply",
    toolCallId,
    executionId,
    chatMessageId,
    mainOwnedProvenanceId,
    agentAuthorityCapability: capability,
    creates: [
      { ...treeRow, id: "s", parentId: null, sortOrder: "a0", synopsis: null },
    ],
    updates: [],
  };
}

it.each([true, false])(
  "apply_ai_tree_plan の委譲は有効な turn だけで書き込む（Stop: %s）",
  async (stop) => {
    const h = fixture([tree]);
    const writer = vi.fn(async () => JSON.stringify({ versions: [] }));
    h.backend.aiTreePlanApply = writer;
    const handle = vi.mocked(ipcMain.handle).mockClear();
    registerIpcRouter(
      h.backend,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      h.owner,
    );
    const invoke = handle.mock.calls.find(
      ([channel]) => channel === IPC.invoke,
    )![1];
    const started = h.run();
    const payload = {
      ...treePayload(await h.question),
      sessionId: "writer",
      redo: false,
      updatedAt: "2026-12-04T00:00:00.000Z",
    };
    const policy = deferred<string>();
    const read = vi.fn(() => policy.promise);
    h.backend.dbExecute = read;
    try {
      const result = invoke(
        { sender: h.context.sender } as Parameters<typeof invoke>[0],
        "ai_tree_plan_apply",
        { payload },
      );
      expect(read).toHaveBeenCalledOnce();
      if (stop) expect(h.stop()).toBe(true);
      policy.resolve(h.policyRow(true));
      const response = await result;
      expect(writer).toHaveBeenCalledTimes(stop ? 0 : 1);
      expect(response).toMatchObject(
        stop ? { ok: false, error: "AGENT_TOOL_POLICY_DENIED" } : { ok: true },
      );
    } finally {
      policy.resolve("{}");
      h.stop();
      await started;
    }
  },
);

it.each(["before", "after", "none"])(
  "S4/U5: renderer write result (Stop: %s)",
  async (when) => {
    const h = fixture([tree]);
    const started = h.run();
    const question = await h.question;
    const { toolCallId } = question;
    const bound = await consumeAndBindAgentAuthorityCapability(
      "ai_tree_plan_apply",
      treePayload(question),
      h.context.sender.id,
      h.backend,
      h.context.callerIdentity,
    );
    expect(bound).not.toBeNull();
    const undoId = "undo-tree";
    const content = { createdIds: ["s"], movedIds: [], renamedIds: [], undoId };
    const result = {
      toolCallId,
      name: tree.name,
      content,
      undoId,
      summary: "applied",
      tokensUsed: 4,
    };
    if (when === "before") expect(h.stop()).toBe(true);
    else if (when === "after")
      h.sendWriteCompleted.mockImplementationOnce(h.stop);
    const answer = await h.owner.answer(h.context, {
      requestId: question.requestId,
      result,
    });
    const completed = when !== "before";
    expect(answer.status).toBe(completed ? "accepted" : "refused");
    const loop = await started;
    expect(h.sends()).toBe(when === "none" ? 2 : 1);
    expect(h.sendWriteCompleted).toHaveBeenCalledTimes(completed ? 1 : 0);
    expect(loop.stoppedReason).toBe(when === "none" ? "completed" : "aborted");
    expect(loop.toolCallRecords).toEqual(
      completed
        ? [
            {
              name: tree.name,
              params: tree.input,
              content,
              undoId,
              resultSummary: result.summary,
              tokensUsed: result.tokensUsed,
            },
          ]
        : [],
    );
    expect(loop.usage.totalTokens).toBe(completed ? result.tokensUsed : 0);
  },
);

it.each([
  ["U1", command, { undoId: "undo-layout" }, true],
  [
    "U2",
    setting,
    { settingProposal: { id: "proposal-1", ...setting.input, reason: "test" } },
    true,
  ],
  ["U3", help, {}, false],
  ["U4", command, { undoId: "undo-failed", error: "failed" }, false],
] as const)(
  "%s: Stop after accepting the UI result",
  async (_, call, fields, keep) => {
    async function run(stop: boolean) {
      const h = fixture([call]);
      const started = h.run();
      const { requestId, toolCallId } = await h.question;
      const answer = await h.owner.answer(h.context, {
        requestId,
        result: {
          toolCallId,
          name: call.name,
          content: { test: true },
          summary: "UI result",
          tokensUsed: 7,
          ...fields,
        },
      });
      expect(answer.status).toBe("accepted");
      if (stop) expect(h.stop()).toBe(true);
      const loop = await started;
      expect(h.sends()).toBe(stop ? 1 : 2);
      expect(loop.stoppedReason).toBe(stop ? "aborted" : "completed");
      return loop;
    }
    const stopped = await run(true);
    if (!keep) {
      expect(stopped.toolCallRecords).toEqual([]);
      expect(stopped.usage.totalTokens).toBe(0);
      return;
    }
    const normal = await run(false);
    expect(normal.toolCallRecords).toEqual([
      {
        name: call.name,
        params: call.input,
        resultSummary: "UI result",
        tokensUsed: 7,
        ...fields,
      },
    ]);
    expect(normal.usage.totalTokens).toBe(7);
    expect(stopped.toolCallRecords).toEqual(normal.toolCallRecords);
    expect(stopped.usage.totalTokens).toBe(normal.usage.totalTokens);
  },
);

it("S5: records and charges each successful write once without Stop", async () => {
  const h = fixture();
  const loop = await h.run();
  expect(h.sends()).toBe(3);
  expect(h.writer).toHaveBeenCalledTimes(2);
  expect(loop.stoppedReason).toBe("completed");
  expect(loop.toolCallRecords).toEqual(records);
  expect(loop.usage.totalTokens).toBe(
    records.reduce((sum, r) => sum + r.tokensUsed, 0),
  );
});
