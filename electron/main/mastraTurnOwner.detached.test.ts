import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  AGENT_APPROVAL_FIXED_TEXT_LOCALES,
  AGENT_RUN_FIXED_TEXT_LOCALES,
} from "../shared/agentRunFixedTextLocales.js";
import type { AiAuditEventInput } from "../shared/aiAuditEvents.js";
import { AI_REQUEST_STOPPED_BY_USER } from "../shared/aiRequestStop.js";
import { DEFAULT_AUTHOR_MEMORY_SETTINGS } from "../shared/authorMemorySettings.js";
import {
  HOLD_EVENT_STICKIES,
  MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS,
  MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS,
  type MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";
import { ContextWindowExceededError } from "../shared/turnPayloadFinalizer.js";
import { deferred } from "../test-fixtures/deferred.js";
import {
  ja,
  refusals,
  otherFailures,
} from "../test-fixtures/fieldAuthorityRefusal.js";
import { AGENT_APPROVAL_WAIT_TIMEOUT_MS } from "./agentApprovalExchange.js";
import { consumeAndBindAgentAuthorityCapability } from "./ipc.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { MemoryRuntimeOwner } from "./mastra/memoryRuntimeOwner.js";
import type { NativeMemoryBackend } from "./mastra/napiMemoryBackend.js";
import { forgetMastraRun } from "./mastraRunRegistry.js";
import { approvalFixture, scaffold } from "./mastraApproval.testSupport.js";
import { screenAnswer } from "./mastraScreenRequest.testSupport.js";
import type { MastraTurnOwnerOptions } from "./mastraTurnOwner.js";
import { fixture, projectId } from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));

/** e1 の詳細を AI が読んだ後の回にする。 */
const readEvents = vi.hoisted(() => new Map([["e1", 1]]));
vi.mock("../shared/agentEventReads.js", async (original) =>
  (await import("./agentEventReads.testSupport.js")).startWithReadEvents(
    original,
    readEvents,
  ),
);

/** 引数の検査が断る文。null の時は本物の検査を使う。 */
const inputCheck = vi.hoisted(() => ({ error: null as string | null }));
vi.mock("../shared/agentWriteNormalization.js", async (original) => {
  const actual =
    await original<typeof import("../shared/agentWriteNormalization.js")>();
  return {
    ...actual,
    agentWriteInputError: (
      ...args: Parameters<typeof actual.agentWriteInputError>
    ) => inputCheck.error ?? actual.agentWriteInputError(...args),
  };
});

afterEach(() => vi.useRealTimers());
const pending =
  "この書き換えは作者の承認待ちで、まだ実行されていません。同じ書き換えをもう一度出してはいけません。この結果に依らない手順を先に進めてください。結果は後で知らせます。";
const remove = {
  id: "delete",
  name: "delete_event",
  input: { eventId: "e1" },
} as const;
const relation = {
  id: "unlink",
  name: "remove_event_relation",
  input: { causeEventId: "e1", effectEventId: "e2" },
} as const;
const body = {
  id: "body",
  name: "propose_scene_body",
  input: { sceneId: "scene", text: "draft", mode: "append" },
} as const;
const update = {
  id: "update",
  name: "update_event",
  input: { eventId: "e1", title: "changed" },
} as const;
const useTool = (call: typeof update) =>
  JSON.stringify({
    blocks: [{ type: "tool_use", ...call }],
    stopReason: "tool_use",
  });
const tree = {
  id: "tree",
  name: "apply_ai_tree_plan",
  input: scaffold,
} as const;
const ask = {
  id: "ask",
  name: "ask_user",
  input: {
    questions: [{ question: "Which?", kind: "single", options: ["A", "B"] }],
  },
} as const;
const task = (taskId: string, status: string) => ({
  taskId,
  title: taskId,
  status,
  version: 0,
  criterion: null,
  expectsWrite: false,
  statusReason: null,
  doneBy: null,
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const written = {
  name: remove.name,
  resultSummary: "delete_event completed",
  undoId: "undo-first",
  content: { entityId: "write-1", undoJournalId: "undo-first" },
};

function setup(
  calls: (
    | Exclude<
        NonNullable<Parameters<typeof fixture>[0]>[number],
        readonly unknown[]
      >
    | { id: string; name: "get_session_plan"; input: object }
  )[] = [remove],
  settings: {
    omit?: string;
    lateResult?: boolean;
    resultSummary?: string;
    holdLoop?: boolean;
    allowUpdate?: boolean;
    options?: Partial<MastraTurnOwnerOptions>;
  } = {},
) {
  const { approval, wiring, close, begin } = approvalFixture(false);
  const { recorder } = approval;
  const registered = deferred<void>();
  const notify = approval.runs.opened;
  vi.spyOn(approval.runs, "opened").mockImplementation((call) => {
    notify(call);
    registered.resolve();
  });
  const failed = vi.fn();
  const resolve = recorder.resolveRun;
  recorder.resolveRun = (key) => {
    const run = resolve(key);
    return run.kind === "recorded"
      ? { ...run, recordDetachedApprovalFailure: failed }
      : run;
  };
  const loopEnd = deferred<void>();
  const toolStarted = deferred<void>();
  const updateStarted = deferred<void>();
  const beforeNextSend = deferred<void>();
  const release = deferred<void>();
  let deliver = () => {};
  const { omit } = settings;
  const overrides = {
    approval,
    sessionPlanToolsOpen: omit !== "plan flag",
    detachedApprovalOpen: omit !== "flag",
    ...(omit === "recording" && {
      runRecording: {
        legacyRunRecording: { enabled: false as const },
        shutdown: async () => undefined,
      },
    }),
    ...settings.options,
    loadRuntime: async () => {
      const runtime = await import("./mastra/agentRuntime.js");
      return {
        createMastraAgentRuntime: () => ({
          async runTurn(input) {
            const result = await runtime.createMastraAgentRuntime().runTurn({
              ...input,
              async assertSendAllowed(ctx) {
                if (settings.lateResult && ctx.sendIndex === 1) {
                  beforeNextSend.resolve();
                  await release.promise;
                }
                await input.assertSendAllowed?.(ctx);
              },
              onToolStart(event) {
                if (event.toolName === update.name) updateStarted.resolve();
                input.onToolStart?.(event);
                toolStarted.resolve();
              },
              onToolResult(event) {
                if (settings.lateResult)
                  deliver = () => input.onToolResult?.(event);
                else
                  input.onToolResult?.(
                    settings.resultSummary
                      ? { ...event, summary: settings.resultSummary }
                      : event,
                  );
              },
            });
            loopEnd.resolve();
            if (settings.holdLoop) await release.promise;
            return result;
          },
        }),
      };
    },
  } satisfies Partial<MastraTurnOwnerOptions>;
  const h = fixture(
    [
      ...calls.filter((call) => call.name !== "get_session_plan"),
      ...(settings.allowUpdate ? [update] : []),
    ],
    "",
    overrides,
  );
  if (omit === "hold")
    vi.spyOn(approval.runs, "holdForMain").mockReturnValue(false);
  const version = vi.fn(() => 1);
  const read = h.backend.dbExecute;
  h.backend.dbExecute = async (sql, ...rest) => {
    if (sql.includes("relation_cause_id"))
      return JSON.stringify({
        __grimodexDbResultKind: "read",
        rows: [
          {
            cause_id: "e1",
            cause_version: 1,
            effect_id: "e2",
            effect_version: 1,
            relation_cause_id: "e1",
            cause_title: "cause",
            effect_title: "effect",
          },
        ],
      });
    if (!sql.includes("event_card")) return read(sql, ...rest);
    return JSON.stringify({
      __grimodexDbResultKind: "read",
      rows: [
        { kind: "event", id: "e1", value: version(), total: 2 },
        {
          kind: "event_card",
          id: "e1",
          value: JSON.stringify({
            title: "event",
            note: null,
            kind: null,
            precision: null,
            startGranularity: null,
            endGranularity: null,
            startTime: null,
            endTime: null,
            startMinute: null,
            endMinute: null,
            primaryCodexId: null,
            locationCodexId: null,
            revealSceneId: null,
          }),
          total: 2,
        },
      ],
    });
  };
  const links = vi.fn(async (_input: Record<string, unknown>) => '"recorded"');
  const work = vi.fn(async (payload: unknown) => {
    const input = payload as Record<string, unknown>;
    switch (input.op) {
      case "proposal_candidate":
        return JSON.stringify({ taskId: omit === "candidate" ? null : "one" });
      case "read_plan": {
        if (omit === "read") throw new Error();
        return JSON.stringify({
          planId: "p",
          version: 1,
          tasks: [
            task("one", "in_progress"),
            task("other", omit === "other" ? "blocked" : "ready"),
          ],
        });
      }
      case "record_task_link":
        return links(input);
      default:
        return "0";
    }
  });
  Object.assign(h.backend, {
    agentEventDeleteCheckMain: () => "deletable",
    eventGetVersion: async () => "1",
    agentEventDelete: h.writer,
    agentEventRelationRemove: h.writer,
    sessionWorkMain: work,
  });
  const model = vi.spyOn(h.backend, "sendAgentMessage");
  model.mockResolvedValueOnce(
    JSON.stringify({
      blocks: calls.map((call) => ({ type: "tool_use", ...call })),
      stopReason: "tool_use",
    }),
  );
  model.mockResolvedValue(
    JSON.stringify({
      blocks: [{ type: "text", content: "done" }],
      stopReason: "end_turn",
    }),
  );
  const open = vi.mocked(recorder.openApproval);
  const answer = (decision: "approved" | "rejected" = "approved", index = 0) =>
    wiring.answer({
      senderId: 7,
      projectId,
      interactionId: open.mock.calls[index]![0].interactionId,
      decision,
    });
  const start = () => {
    const result = h.start();
    result.catch(() => undefined);
    onTestFinished(async () => {
      h.stop();
      release.resolve();
      await result.catch(() => undefined);
    });
    return result;
  };
  const opened = async (detached = true) => {
    await registered.promise;
    await tick();
    expect(approval.waits.size).toBe(1);
    expect(open.mock.calls[0]![0].detached).toBe(detached || undefined);
  };
  const outcomes = () => links.mock.calls.map(([input]) => input.outcome);
  const notIssued = () => {
    expect(recorder.updateToolCall).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ capabilityState: "issued" }),
    );
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  };
  return {
    ...h,
    start,
    startAs: (ids: Parameters<typeof h.start>[1]) => h.start({}, ids),
    opened,
    answer,
    open,
    outcomes,
    links,
    work,
    loopEnd: loopEnd.promise,
    toolStarted: toolStarted.promise,
    updateStarted: updateStarted.promise,
    beforeNextSend: beforeNextSend.promise,
    release,
    deliver: () => deliver(),
    version,
    model,
    recorder,
    notIssued,
    close,
    begin,
    failed,
  };
}

it("承認待ち中に読み取りと本文提案が進み、loop の途中に承認して一度だけ書く", async () => {
  const h = setup([
    remove,
    { id: "plan", name: "get_session_plan", input: {} },
    body,
  ]);
  const turn = h.start();
  await h.opened();
  const q = await h.question;
  expect(q.toolName).toBe("propose_scene_body");
  expect(
    h.work.mock.calls.filter(
      ([input]) => (input as { op: string }).op === "read_plan",
    ),
  ).toHaveLength(2);
  expect(h.answer()).toBe("accepted");
  expect(h.answer()).not.toBe("accepted");
  await h.owner.answer(h.context, {
    requestId: q.requestId,
    result: {
      name: q.toolName,
      toolCallId: q.toolCallId,
      summary: "proposal",
      content: { stagingId: "draft" },
      tokensUsed: 1,
    },
  });
  await expect(turn).resolves.toMatchObject({
    loopResult: {
      stoppedReason: "completed",
      toolCallRecords: [
        written,
        { name: "get_session_plan" },
        { name: "propose_scene_body" },
      ],
    },
  });
  expect(h.writer).toHaveBeenCalledOnce();
  expect(h.outcomes()).toEqual(["pending_approval", "confirmed"]);
  expect(h.links.mock.calls[0]![0]).toEqual({
    projectId,
    chatSessionId: "chat",
    op: "record_task_link",
    kind: "tool_call",
    refId: h.open.mock.calls[0]![0].interactionId,
    taskId: "one",
    effect: "destructive",
    outcome: "pending_approval",
  });
});

it.each([false, true])(
  "loop 後の承認まで回を開け、遅い onToolResult でも決着を保つ: %s",
  async (lateResult) => {
    const h = setup([remove], { lateResult });
    const turn = h.start();
    await h.opened();
    if (lateResult) {
      await h.beforeNextSend;
      expect(h.model).toHaveBeenCalledOnce();
      expect(h.answer()).toBe("accepted");
      await vi.waitFor(() => expect(h.outcomes()).toContain("confirmed"));
      h.deliver();
      h.release.resolve();
    } else {
      await h.loopEnd;
      await tick();
      expect(h.owner.activeTurnCount()).toBe(1);
      expect(h.answer()).toBe("accepted");
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: {
        stoppedReason: "completed",
        toolCallRecords: [{ ...written, tokensUsed: pending.length }],
        usage: { totalTokens: pending.length },
      },
    });
    expect(h.model.mock.calls[1]![0]).toMatchObject({
      messages: expect.arrayContaining([
        {
          role: "tool_result",
          toolUseId: remove.id,
          content: pending,
          isError: false,
        },
      ]),
    });
    expect(h.writer).toHaveBeenCalledOnce();
    expect(h.bindWriteCapability.mock.calls[0]![1]).toMatchObject({
      executionId: h.open.mock.calls[0]![0].executionId,
      toolCallId: remove.id,
    });
  },
);

it.each(["rejected", "expired", "superseded"])(
  "%s は発行せず、返事は完了する",
  async (why) => {
    if (why === "expired")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = setup();
    const turn = h.start();
    await h.opened();
    await h.loopEnd;
    if (why === "expired")
      await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
    else {
      if (why === "superseded") h.version.mockReturnValue(2);
      expect(h.answer(why === "rejected" ? "rejected" : "approved")).toBe(
        "accepted",
      );
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: {
        stoppedReason: "completed",
        toolCallRecords: [
          {
            resultSummary:
              AGENT_RUN_FIXED_TEXT_LOCALES.ja[
                why === "rejected" ? "rejected" : "notExecuted"
              ],
          },
        ],
      },
    });
    expect(h.outcomes()).toEqual([
      "pending_approval",
      why === "rejected" ? "rejected" : "failed",
    ]);
    if (why !== "rejected")
      expect(h.recorder.invalidateApproval).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: why }),
      );
    expect(h.recorder.interruptForApprovalTimeout).not.toHaveBeenCalled();
    h.notIssued();
  },
);

it.each(["opened", "loop", "returned", "native"])(
  "停止は待ちを閉じてから集計する: %s",
  async (when) => {
    const h = setup([remove], { holdLoop: when === "loop" });
    const write = deferred<string>();
    if (when === "native") h.writer.mockReturnValueOnce(write.promise);
    if (when === "opened")
      h.links.mockImplementationOnce(async () => {
        h.stop();
        return '"recorded"';
      });
    const turn = h.start();
    if (when !== "opened") {
      await h.opened();
      await h.loopEnd;
      if (when === "native") {
        h.answer();
        await vi.waitFor(() => expect(h.writer).toHaveBeenCalledOnce());
      }
      expect(h.stop()).toBe(true);
      h.release.resolve();
      await tick();
      if (when === "native") {
        expect(h.owner.activeTurnCount()).toBe(1);
        write.resolve(JSON.stringify(written.content));
      }
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: {
        stoppedReason: "aborted",
        ...(when === "native" && { toolCallRecords: [written] }),
      },
    });
    expect(h.outcomes()).toEqual([
      "pending_approval",
      when === "native" ? "confirmed" : "failed",
    ]);
    if (when !== "native") h.notIssued();
  },
);

it.each(["停止の印", "最後まで届いた応答"])(
  "承認を待つ間の次の送信の途中で停止したら、送信を切り、承認を閉じて終わる: %s",
  async (arrived) => {
    const h = setup([remove], { allowUpdate: true });
    const next = deferred<string>();
    h.model.mockReturnValueOnce(next.promise);
    const abort = vi.spyOn(h.backend, "abortChatStream");
    const audit = vi.spyOn(h.backend, "aiAuditAppendBatch");
    const terminals = () =>
      audit.mock.calls
        .flatMap(([, , batch]) => batch as AiAuditEventInput[])
        .filter(({ eventType }) =>
          /^execution\.(succeeded|failed|cancelled)$/.test(eventType),
        )
        .map(({ executionId }) => executionId);
    const recorded = deferred<string>();
    h.links
      .mockResolvedValueOnce('"recorded"')
      .mockReturnValueOnce(recorded.promise);
    const updateWriter = vi.fn(async () => JSON.stringify(written.content));
    h.backend.agentEventUpdate = updateWriter;
    const turn = h.start();
    const settled = vi.fn();
    void turn.then(settled, settled);
    await h.opened();
    await vi.waitFor(() => expect(h.model).toHaveBeenCalledTimes(2));
    expect(abort).not.toHaveBeenCalled();
    expect(h.stop()).toBe(true);
    const ids = h.model.mock.calls.map(
      ([args]) => (args as AgentWireArgs).auditContext.executionId,
    );
    try {
      expect(abort).toHaveBeenCalledExactlyOnceWith(ids[1]);
      expect(h.close).toHaveBeenCalledWith(expect.anything(), "stopped");
      expect(h.answer()).not.toBe("accepted");
      if (arrived === "停止の印")
        next.reject(new Error(AI_REQUEST_STOPPED_BY_USER));
      else next.resolve(useTool(update));
      await vi.waitFor(() => {
        expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
        expect(terminals()).toEqual(ids);
      });
      await tick();
      expect(settled).not.toHaveBeenCalled();
    } finally {
      next.resolve(useTool(update));
      recorded.resolve('"recorded"');
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: {
        stoppedReason: "aborted",
        toolCallRecords: [
          { resultSummary: AGENT_RUN_FIXED_TEXT_LOCALES.ja.notExecuted },
        ],
      },
    });
    expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
    expect(h.model).toHaveBeenCalledTimes(2);
    expect(terminals()).toEqual(ids);
    expect(updateWriter).not.toHaveBeenCalled();
    h.notIssued();
  },
);

/** 付箋の控えを、試験が自分で答える回。 */
function setupHold(deliver: () => boolean = () => true) {
  const asked = deferred<MastraAgentTurnQuestionPayload>();
  const sendQuestion = vi.fn(
    (_sender: number, question: MastraAgentTurnQuestionPayload) => {
      asked.resolve(question);
      return deliver();
    },
  );
  const h = setup([remove], { options: { sendQuestion } });
  const reply = async (error?: string) =>
    h.owner.answer(h.context, screenAnswer(await asked.promise, error));
  // 承認の後なので許可は出ている。使っていない事と、削除を始めていない事を見る。
  const notStarted = () => {
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  };
  return { h, asked: asked.promise, sendQuestion, reply, notStarted };
}

it.each(["画面の断り", "Main の再検証失敗"])(
  "付箋の控えを待つ間の%sで進行中の次の送信を切る",
  async (why) => {
    const { h, asked, reply, notStarted } = setupHold();
    const next = deferred<string>();
    h.model.mockReturnValueOnce(next.promise);
    const abort = vi.spyOn(h.backend, "abortChatStream");
    const turn = h.start();
    await h.opened();
    await vi.waitFor(() => expect(h.model).toHaveBeenCalledTimes(2));
    expect(h.answer()).toBe("accepted");
    const { requestId } = await asked;
    if (why === "画面の断り") {
      await h.owner.answer(h.context, {
        requestId,
        refusal: "authority-revoked",
      });
    } else {
      vi.spyOn(h.backend, "dbExecute").mockRejectedValueOnce(new Error());
      await reply();
    }
    next.reject(new Error(AI_REQUEST_STOPPED_BY_USER));
    await expect(turn).resolves.toMatchObject({
      loopResult: { stoppedReason: "aborted" },
    });
    expect(abort).toHaveBeenCalledExactlyOnceWith(
      (h.model.mock.calls[1]![0] as AgentWireArgs).auditContext.executionId,
    );
    notStarted();
  },
);

it.each([ask, remove])(
  "送信のない $name の期限切れでは送信を切らない",
  async (call) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const h = setup([call], { omit: "flag" });
    const abort = vi.spyOn(h.backend, "abortChatStream");
    const turn = h.start();
    if (call === ask) await h.question;
    else await h.opened(false);
    await vi.advanceTimersByTimeAsync(
      call === ask
        ? MASTRA_AGENT_TURN_ASK_USER_TIMEOUT_MS
        : AGENT_APPROVAL_WAIT_TIMEOUT_MS,
    );
    await expect(turn).resolves.toMatchObject({
      loopResult: { stoppedReason: "aborted" },
    });
    expect(h.model).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
  },
);

it("切り出した削除も、承認の後に画面が付箋を控えてから始める", async () => {
  const { h, asked, sendQuestion, reply, notStarted } = setupHold();
  const turn = h.start();
  await h.opened();
  await h.loopEnd;
  await tick();
  expect(sendQuestion).not.toHaveBeenCalled();
  expect(h.answer()).toBe("accepted");
  expect(await asked).toMatchObject({
    toolName: HOLD_EVENT_STICKIES,
    toolCallId: remove.id,
    args: { eventId: "e1" },
  });
  await tick();
  notStarted();
  expect(h.outcomes()).toEqual(["pending_approval"]);
  expect(await reply()).toMatchObject({ status: "accepted" });
  await expect(turn).resolves.toMatchObject({
    loopResult: { stoppedReason: "completed", toolCallRecords: [written] },
  });
  expect(sendQuestion).toHaveBeenCalledOnce();
  expect(h.writer).toHaveBeenCalledOnce();
  expect(h.outcomes()).toEqual(["pending_approval", "confirmed"]);
});

it.each(["失敗の返事", "画面に届かない", "期限切れ", "停止"])(
  "切り出した削除は、付箋を控えられなければ始めず、失敗として閉じる: %s",
  async (why) => {
    const { h, asked, reply, notStarted } = setupHold(
      () => why !== "画面に届かない",
    );
    const turn = h.start();
    await h.opened();
    await h.loopEnd;
    if (why === "期限切れ")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    expect(h.answer()).toBe("accepted");
    await asked;
    if (why === "失敗の返事") await reply("not kept");
    // 画面が返事をしなくても、期限で自分から閉じる。
    if (why === "期限切れ")
      await vi.advanceTimersByTimeAsync(MASTRA_AGENT_TURN_UI_TOOL_TIMEOUT_MS);
    if (why === "停止") {
      expect(h.stop()).toBe(true);
      expect(await reply()).toMatchObject({ status: "refused" });
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: {
        stoppedReason: why === "停止" ? "aborted" : "completed",
        toolCallRecords: [
          { resultSummary: AGENT_RUN_FIXED_TEXT_LOCALES.ja.notExecuted },
        ],
      },
    });
    if (why === "期限切れ")
      expect(await reply()).toMatchObject({ status: "refused" });
    expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
    notStarted();
  },
);

it("切り出した関係の削除では、付箋の控えを頼まない", async () => {
  const sendQuestion = vi.fn(() => true);
  const h = setup([relation], { options: { sendQuestion } });
  const turn = h.start();
  await h.opened();
  h.answer();
  await turn;
  expect(h.writer).toHaveBeenCalledOnce();
  expect(sendQuestion).not.toHaveBeenCalled();
});

it.each(["failure", "overflow"])(
  "%s で未回答を閉じ、開始した分は結果を待つ",
  async (reason) => {
    for (const started of [false, true]) {
      const h = setup([remove], { holdLoop: true });
      const write = deferred<string>();
      h.writer.mockReturnValueOnce(write.promise);
      const turn = h.start();
      await h.opened();
      await h.loopEnd;
      if (started) {
        h.answer();
        await vi.waitFor(() => expect(h.writer).toHaveBeenCalledOnce());
      }
      h.release.reject(
        reason === "failure"
          ? new Error("failed")
          : new ContextWindowExceededError({
              systemTokens: 0,
              conversationTokens: 32001,
              toolTokens: 0,
              envelopeTokens: 0,
              safetyMarginTokens: 0,
              inputTokens: 32001,
              outputReservedTokens: 0,
              reservedTotalTokens: 32001,
              remainingTokens: -1,
            }),
      );
      await tick();
      if (started) expect(h.owner.activeTurnCount()).toBe(1);
      write.resolve(JSON.stringify(written.content));
      if (reason === "overflow")
        await expect(turn).resolves.toMatchObject({
          status: "context-window-exceeded",
        });
      else await expect(turn).rejects.toThrow();
      expect(h.outcomes()).toEqual([
        "pending_approval",
        started ? "confirmed" : "failed",
      ]);
      expect(h.owner.activeTurnCount()).toBe(0);
      expect(h.answer()).not.toBe("accepted");
    }
  },
);

for (const second of [{ ...relation, id: "second" }, tree, ask]) {
  it.each([false, true])(
    `同じ応答の ${second.name} は決着後だけ開く: 停止 %s`,
    async (stop) => {
      const h = setup([remove, second]);
      const recorded = deferred<string>();
      h.links
        .mockResolvedValueOnce('"recorded"')
        .mockReturnValueOnce(recorded.promise);
      const question = vi.fn();
      void h.question.then(question);
      const turn = h.start();
      await h.opened();
      await tick();
      if (stop) h.stop();
      else h.answer();
      await vi.waitFor(() => expect(h.links).toHaveBeenCalledTimes(2));
      expect(h.begin).toHaveBeenCalledOnce();
      expect(question).not.toHaveBeenCalled();
      recorded.resolve('"recorded"');
      if (!stop) {
        if (second === ask) {
          const q = await h.question;
          await h.owner.answer(h.context, {
            requestId: q.requestId,
            result: {
              name: q.toolName,
              toolCallId: q.toolCallId,
              summary: "done",
              tokensUsed: 1,
              content: {},
            },
          });
        } else {
          await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
          expect(h.open.mock.calls[1]![0].detached).toBeUndefined();
          h.answer("rejected", 1);
        }
      }
      await expect(turn).resolves.toMatchObject({
        loopResult: { stoppedReason: stop ? "aborted" : "completed" },
      });
      if (stop) {
        expect(h.begin).toHaveBeenCalledOnce();
        expect(question).not.toHaveBeenCalled();
      }
    },
  );
}

it("同じ出来事の二つ目の削除は、先の削除が済んだら承認を頼まずに断る", async () => {
  const h = setup([remove, { ...remove, id: "second" }]);
  const turn = h.start();
  await h.opened();
  expect(h.answer()).toBe("accepted");
  await expect(turn).resolves.toMatchObject({
    loopResult: {
      stoppedReason: "completed",
      toolCallRecords: [
        written,
        { resultSummary: expect.stringContaining("get_event_detail") },
      ],
    },
  });
  expect(h.begin).toHaveBeenCalledOnce();
  expect(h.open).toHaveBeenCalledOnce();
  expect(h.writer).toHaveBeenCalledOnce();
});

it("先の削除が却下されたら、同じ出来事の二つ目の削除は承認を頼む", async () => {
  const h = setup([remove, { ...remove, id: "second" }]);
  const turn = h.start();
  await h.opened();
  expect(h.answer("rejected")).toBe("accepted");
  await vi.waitFor(() => expect(h.open).toHaveBeenCalledTimes(2));
  expect(h.answer("approved", 1)).toBe("accepted");
  await expect(turn).resolves.toMatchObject({
    loopResult: { toolCallRecords: [{}, { ...written }] },
  });
  expect(h.writer).toHaveBeenCalledOnce();
});

it("切り出さない承認の書込みも、別の回が始めた書込みの後に並ぶ", async () => {
  const h = setup([remove], { omit: "flag", allowUpdate: true });
  const first = deferred<string>();
  const updateWriter = vi.fn(() => first.promise);
  h.backend.agentEventUpdate = updateWriter;
  const respond = (call: object) =>
    JSON.stringify({
      blocks: [{ type: "tool_use", ...call }],
      stopReason: "tool_use",
    });
  h.model.mockReset();
  h.model
    .mockResolvedValueOnce(respond(update))
    .mockResolvedValueOnce(respond(remove))
    .mockResolvedValue(
      JSON.stringify({
        blocks: [{ type: "text", content: "done" }],
        stopReason: "end_turn",
      }),
    );
  const other = h.startAs({
    turnId: "00000000-0000-4000-8000-00000000000b",
    chatSessionId: "other",
    chatMessageId: "other-message",
    userMessageId: "other-user",
  });
  await vi.waitFor(() => expect(updateWriter).toHaveBeenCalledOnce());
  const turn = h.start();
  await h.opened(false);
  expect(h.answer()).toBe("accepted");
  await vi.waitFor(() =>
    expect(h.recorder.updateToolCall).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ capabilityState: "issued" }),
    ),
  );
  await tick();
  expect(h.writer).not.toHaveBeenCalled();
  first.resolve(JSON.stringify({ entityId: "e1", undoJournalId: "update" }));
  await Promise.all([other, turn]);
  expect(h.writer).toHaveBeenCalledOnce();
});

it("詳細を読んでいない出来事の削除は、切り出さず、承認も頼まない", async () => {
  readEvents.delete("e1");
  onTestFinished(() => void readEvents.set("e1", 1));
  const h = setup();
  await expect(h.start()).resolves.toMatchObject({
    loopResult: {
      stoppedReason: "completed",
      toolCallRecords: [
        { resultSummary: expect.stringContaining("get_event_detail") },
      ],
    },
  });
  expect(h.begin).not.toHaveBeenCalled();
  expect(h.links).not.toHaveBeenCalled();
  h.notIssued();
});

it("引数の検査で断った削除は、切り出さず、承認も頼まない", async () => {
  inputCheck.error = "eventId is required";
  onTestFinished(() => void (inputCheck.error = null));
  const h = setup();
  await expect(h.start()).resolves.toMatchObject({
    loopResult: {
      stoppedReason: "completed",
      toolCallRecords: [{ resultSummary: inputCheck.error }],
    },
  });
  expect(h.work).not.toHaveBeenCalledWith(
    expect.objectContaining({ op: "proposal_candidate" }),
  );
  expect(h.begin).not.toHaveBeenCalled();
  expect(h.links).not.toHaveBeenCalled();
  h.notIssued();
});

it.each(["approved", "failed"])(
  "切り出した書込みの後の読みは、今の保存値から作る: %s",
  async (why) => {
    const clear = vi.fn();
    const h = setup(
      [remove, { id: "read", name: "get_event_detail", input: {} }],
      {
        options: {
          loadReadBindings: async () =>
            ({
              createTurnReadBindings: async () => ({
                bindings: [
                  {
                    name: "get_event_detail",
                    description: "read",
                    readOnly: true,
                    execute: async () => ({
                      text: "{}",
                      summary: "read",
                      tokensUsed: 1,
                    }),
                  },
                ],
                clear,
              }),
            }) as never,
        },
      },
    );
    if (why === "failed")
      h.writer.mockRejectedValueOnce(
        new Error("event 'e1' version conflict: expected 1, found 2"),
      );
    const recorded = deferred<string>();
    h.links
      .mockResolvedValueOnce('"recorded"')
      .mockReturnValueOnce(recorded.promise);
    const turn = h.start();
    await h.opened();
    await h.loopEnd;
    expect(h.answer()).toBe("accepted");
    await vi.waitFor(() => expect(h.links).toHaveBeenCalledTimes(2));
    // 結び付けの記録を待つ間も、書込みの前の控えは残っていない。
    expect(h.writer).toHaveBeenCalledOnce();
    expect(clear.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      h.writer.mock.invocationCallOrder[0]!,
    );
    recorded.resolve('"recorded"');
    await turn;
  },
);

it.each(["changed", "ttl"])(
  "先行の同じ対象への書込みの後に照合する: %s",
  async (why) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = setup([
      remove,
      {
        id: "update",
        name: "update_event",
        input: { eventId: "e1", title: "changed" },
      },
    ]);
    const write = deferred<string>();
    const update = vi.fn(() => write.promise);
    h.backend.agentEventUpdate = update;
    const turn = h.start();
    await h.opened();
    try {
      await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
      const before = h.version.mock.calls.length;
      expect(h.answer()).toBe("accepted");
      await tick();
      expect(h.version).toHaveBeenCalledTimes(before);
      if (why === "changed") h.version.mockReturnValue(2);
      else vi.setSystemTime(Date.now() + 61_000);
    } finally {
      write.resolve(
        JSON.stringify({ entityId: "e1", undoJournalId: "update" }),
      );
    }
    await turn;
    if (why === "changed")
      expect(h.recorder.invalidateApproval).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: "superseded" }),
      );
    expect(h.writer).not.toHaveBeenCalled();
    expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
  },
);

it.each(["slow", "throw", "refused"])(
  "結び付けを追い越さず、失敗時はその場で待つ: %s",
  async (mode) => {
    const h = setup();
    const first = deferred<string>();
    h.links.mockReturnValueOnce(first.promise);
    const turn = h.start();
    await h.opened();
    await vi.waitFor(() => expect(h.links).toHaveBeenCalledOnce());
    if (mode === "slow") {
      h.answer();
      await tick();
      expect(h.links).toHaveBeenCalledOnce();
      first.resolve('"unchanged"');
    } else {
      if (mode === "throw") first.reject(new Error());
      else first.resolve('"refused"');
      await tick();
      expect(h.model).toHaveBeenCalledOnce();
      h.answer();
    }
    await expect(turn).resolves.toMatchObject({
      loopResult: { toolCallRecords: [written] },
    });
    expect(h.writer).toHaveBeenCalledOnce();
    if (mode === "slow")
      expect(h.outcomes()).toEqual(["pending_approval", "confirmed"]);
    else
      expect(h.model.mock.calls[1]![0]).toMatchObject({
        messages: expect.arrayContaining([
          expect.objectContaining({
            toolUseId: remove.id,
            content: JSON.stringify(written.content),
          }),
        ]),
      });
  },
);

it.each([
  "flag",
  "plan flag",
  "tree",
  "recording",
  "hold",
  "candidate",
  "other",
  "read",
  "question",
])("条件が欠けたら切り出さない: %s", async (omit) => {
  const h = setup([omit === "tree" ? tree : remove], { omit });
  if (omit === "question") {
    h.model
      .mockReset()
      .mockImplementationOnce(async () => {
        const askFirst = h.owner.requestUiTool(
          "00000000-0000-4000-8000-00000000000a",
          ask.id,
          ask.name,
          ask.input,
        );
        void askFirst.catch(() => undefined);
        await h.question;
        return JSON.stringify({
          blocks: [{ type: "tool_use", ...remove }],
          stopReason: "tool_use",
        });
      })
      .mockResolvedValue(
        JSON.stringify({
          blocks: [{ type: "text", content: "done" }],
          stopReason: "end_turn",
        }),
      );
  }
  const turn = h.start();
  if (omit === "question") {
    const q = await h.question;
    await h.toolStarted;
    expect(h.open).not.toHaveBeenCalled();
    await h.owner.answer(h.context, {
      requestId: q.requestId,
      result: {
        name: q.toolName,
        toolCallId: q.toolCallId,
        summary: "done",
        tokensUsed: 1,
        content: {},
      },
    });
  }
  if (omit === "hold" || omit === "recording") {
    await turn;
    expect(h.open).not.toHaveBeenCalled();
  } else {
    await h.opened(false);
    h.answer("rejected");
    await turn;
  }
  if (omit === "flag" || omit === "plan flag")
    expect(h.work).not.toHaveBeenCalled();
  expect(h.links).not.toHaveBeenCalled();
  h.notIssued();
});

it.each(["switch", "sender", "profile", "quit"])(
  "loop 後の強制中断: %s",
  async (reason) => {
    const h = setup();
    const turn = h.start();
    await h.opened();
    await h.loopEnd;
    if (reason === "switch") await h.owner.quiesceForWorkspaceSwitch();
    if (reason === "sender") h.context.sender.emit("destroyed");
    if (reason === "profile") await h.owner.quiesceForProfileEgress();
    if (reason === "quit") await h.owner.shutdown();
    await expect(turn).rejects.toThrow(/ABORTED/);
    await tick();
    expect(h.close).toHaveBeenCalledWith(expect.anything(), "interrupted");
    expect(h.answer()).not.toBe("accepted");
    expect(h.outcomes()).toEqual(["pending_approval"]);
    h.notIssued();
  },
);

it("許可の消費後でも Native に渡す前に受付から60秒を過ぎたら書かない", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const h = setup();
  h.bindWriteCapability.mockImplementationOnce(async (...args) => {
    const bound = await consumeAndBindAgentAuthorityCapability(...args);
    vi.setSystemTime(Date.now() + 61_000);
    return bound;
  });
  const turn = h.start();
  await h.opened();
  h.answer();
  await turn;
  expect(h.bindWriteCapability).toHaveBeenCalledOnce();
  expect(h.writer).not.toHaveBeenCalled();
  expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
});

for (const language of ["ja", "en"] as const) {
  it.each([
    "approved",
    "rejected",
    "expired",
    "superseded",
    "stop",
    "switch",
    "quit",
    "failed",
    "unknown",
    "record-approved",
    "record-rejected",
    "record-expired",
  ])(
    `決着の行に承認待ちを残さず、承認の記録に失敗したら未決着を記録して次回の回収に残す: ${language} %s`,
    async (why) => {
      const expired = why.endsWith("expired");
      if (expired) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const h = setup();
      const start = h.owner.start;
      vi.spyOn(h.owner, "start").mockImplementation((context, request) =>
        start(context, { ...request, loop: { ...request.loop, language } }),
      );
      const recordFailed = why.startsWith("record-");
      if (recordFailed) {
        const record = expired
          ? h.recorder.invalidateApproval
          : h.recorder.decideApproval;
        vi.mocked(record).mockRejectedValueOnce(new Error());
      }
      if (why === "failed" || why === "unknown")
        h.writer.mockRejectedValueOnce(
          new Error(
            why === "failed"
              ? "event 'e1' version conflict: expected 1, found 2"
              : "unknown",
          ),
        );
      const turn = h.start();
      await h.opened();
      await h.loopEnd;
      if (why === "switch" || why === "quit") {
        if (why === "switch") await h.owner.quiesceForWorkspaceSwitch();
        else await h.owner.shutdown();
        await expect(turn).rejects.toThrow(/ABORTED/);
        return;
      }
      if (expired)
        await vi.advanceTimersByTimeAsync(AGENT_APPROVAL_WAIT_TIMEOUT_MS);
      else if (why === "stop") expect(h.stop()).toBe(true);
      else {
        if (why === "superseded") h.version.mockReturnValue(2);
        expect(
          h.answer(why.endsWith("rejected") ? "rejected" : "approved"),
        ).toBe("accepted");
      }
      const result = await turn;
      if (result.status !== "completed" || !result.loopResult)
        throw new Error("missing loop result");
      const { toolCallRecords, usage } = result.loopResult;
      expect(toolCallRecords).toHaveLength(1);
      if (recordFailed) {
        expect(h.failed).toHaveBeenCalledOnce();
        expect(h.outcomes()).toEqual(["pending_approval"]);
        h.notIssued();
        const tokens =
          AGENT_APPROVAL_FIXED_TEXT_LOCALES[language].pending.length;
        expect(usage.totalTokens).toBe(tokens);
        expect(toolCallRecords[0]).toMatchObject({
          resultSummary: AGENT_RUN_FIXED_TEXT_LOCALES[language].notExecuted,
          tokensUsed: tokens,
        });
      }
      if (why === "failed" || why === "unknown")
        expect(h.outcomes()).toEqual(["pending_approval", why]);
      for (const text of Object.values(AGENT_APPROVAL_FIXED_TEXT_LOCALES))
        expect(JSON.stringify(toolCallRecords)).not.toContain(text.pending);
    },
  );
}

it("承認の記録中に停止したら許可を発行しない", async () => {
  const h = setup();
  const decide = vi.mocked(h.recorder.decideApproval);
  const original = decide.getMockImplementation()!;
  decide.mockImplementationOnce(async (input) => {
    const result = await original(input);
    h.stop();
    return result;
  });
  const turn = h.start();
  await h.opened();
  await h.loopEnd;
  h.answer();
  await expect(turn).resolves.toMatchObject({
    loopResult: { stoppedReason: "aborted" },
  });
  expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
  h.notIssued();
});

it("確定の結び付けに失敗しても成功済みの結果を失わない", async () => {
  const h = setup();
  h.links
    .mockResolvedValueOnce('"recorded"')
    .mockRejectedValueOnce(new Error());
  const turn = h.start();
  await h.opened();
  h.answer();
  await expect(turn).resolves.toMatchObject({
    loopResult: { toolCallRecords: [written] },
  });
  expect(h.writer).toHaveBeenCalledOnce();
  expect(h.outcomes()).toEqual(["pending_approval", "confirmed"]);
});

it.each([
  [
    remove,
    "NEX_FIELD_AUTHORITY_DENIED: '/title' on event 'e1' is human-owned or locked",
    "failed",
  ],
  [
    remove,
    "EVENT_AUTHOR_REVEAL_DELETE_DENIED: author reveal scene is set",
    "failed",
  ],
  [remove, "event 'e1' version conflict: expected 1, found 2", "failed"],
  [remove, "event 'e1' version conflict: expected 1", "failed"],
  [
    remove,
    "event version conflict: participants, scene links, relations",
    "failed",
  ],
  [remove, "event 'e1' not found in project 'test-project'", "failed"],
  [
    relation,
    "NEX_FIELD_AUTHORITY_DENIED: '/title' on event 'e1' is human-owned or locked",
    "failed",
  ],
  [relation, "self-loop event relation forbidden", "failed"],
  [
    relation,
    "event relation version conflict: expected cause/effect versions 1/1, related true; found 2/1, related false",
    "failed",
  ],
  [relation, `lost result: ${refusals.remove_event_relation}`, "unknown"],
  [remove, "unknown", "unknown"],
  [
    remove,
    "lost result: NEX_FIELD_AUTHORITY_DENIED: '/title' on event 'e1' is human-owned or locked",
    "unknown",
  ],
  [remove, "event version conflict: unknown", "unknown"],
  [remove, "event version conflict: relations, relations", "unknown"],
  [
    relation,
    "AGENT_EVENT_RELATION_IDEMPOTENCY_CONFLICT: association state changed after original request",
    "unknown",
  ],
] as const)(
  "Native の断りと結果不明を区別する: %s %s",
  async (call, message, outcome) => {
    const h = setup([call]);
    h.writer.mockRejectedValueOnce(new Error(message));
    const turn = h.start();
    await h.opened();
    h.answer();
    const result = await turn;
    expect(h.outcomes()).toEqual(["pending_approval", outcome]);
    expect(result).toMatchObject({
      loopResult: {
        stoppedReason: "completed",
        toolCallRecords: [
          {
            resultSummary:
              outcome === "unknown"
                ? "MASTRA_AGENT_WRITE_RESULT_INVALID"
                : call === relation &&
                    message.startsWith("NEX_FIELD_AUTHORITY_DENIED")
                  ? ja
                  : AGENT_RUN_FIXED_TEXT_LOCALES.ja.executionFailed,
          },
        ],
      },
    });
    expect(h.writer).toHaveBeenCalledOnce();
  },
);

const sceneLink = { eventId: "e1", sceneId: "scene" };
const writes = [
  ["update_codex_entry", { id: "c", name: "new" }, "agentCodexUpdate"],
  [
    "update_foreshadow",
    { id: "h", baseVersion: 1, title: "new" },
    "agentForeshadowUpdate",
  ],
  [update.name, update.input, "agentEventUpdate"],
  ["stamp_scene_event", sceneLink, "agentSceneEventLink"],
  ["unstamp_scene_event", sceneLink, "agentSceneEventUnlink"],
  [
    "set_event_participants",
    { eventId: "e1", codexEntryIds: [] },
    "agentEventSetParticipants",
  ],
  ["add_event_relation", relation.input, "agentEventRelationAdd"],
  [relation.name, relation.input, "agentEventRelationRemove"],
  [tree.name, tree.input, null],
] as const;

for (const [name, input, method] of writes) {
  it.each([refusals[name], ...otherFailures])(
    `${name}: 行と次の送信を区別する %s`,
    async (message) => {
      const h = setup([{ id: "call", name, input }], {
        omit: "flag",
        options: {
          loadReadBindings: async () => ({
            ...(await import("./mastraTurnReadBindings.js")),
            canResolveCodexEntries: async () => true,
            canResolveForeshadow: async () => true,
          }),
        },
      });
      const read = h.backend.dbExecute;
      h.backend.dbExecute = async (sql, ...rest) =>
        sql.includes("SELECT version FROM codex_entries")
          ? JSON.stringify({ rows: [{ version: 1 }] })
          : read(sql, ...rest);
      if (method) {
        h.writer.mockRejectedValueOnce(new Error(message));
        Object.assign(h.backend, { [method]: h.writer });
      }
      const turn = h.start();
      if (name === relation.name || name === tree.name) {
        await h.opened(false);
        h.answer();
      }
      if (!method) {
        const q = await h.question;
        await h.owner.answer(h.context, {
          requestId: q.requestId,
          result: {
            name,
            toolCallId: q.toolCallId,
            summary: message,
            error: message,
            tokensUsed: 0,
            content: null,
          },
        });
      }
      const result = await turn;
      if (method) expect(h.writer).toHaveBeenCalledOnce();
      const error =
        (name === "update_event" || name === "set_event_participants") &&
        message === otherFailures[0]
          ? "Read event 'e1' with get_event_detail before changing its note or participants, or deleting it."
          : message;
      expect(h.model.mock.calls[1]?.[0]).toMatchObject({
        messages: expect.arrayContaining([
          {
            role: "tool_result",
            toolUseId: "call",
            isError: true,
            content: `Error: ${error}`,
          },
        ]),
      });
      expect(result).toMatchObject({
        loopResult: {
          toolCallRecords: [
            {
              name,
              resultSummary: message === refusals[name] ? ja : error,
              tokensUsed: 0,
            },
          ],
        },
      });
    },
  );
}

it("成功した出来事の題が権限の符号を含んでも行を保つ", async () => {
  const title = "題 NEX_FIELD_AUTHORITY_DENIED";
  // 通常の Native は completed だけを返すので、SDK の行にも題を載せて境界を確かめる。
  const h = setup([{ ...update, input: { eventId: "e1", title } }], {
    resultSummary: title,
  });
  h.backend.agentEventUpdate = h.writer;
  await expect(h.start()).resolves.toMatchObject({
    loopResult: {
      toolCallRecords: [{ resultSummary: title, undoId: "undo-first" }],
    },
  });
});

it("読み取りの結果に権限の符号があっても行を保つ", async () => {
  const resultSummary = "NEX_FIELD_AUTHORITY_DENIED";
  const h = setup([{ id: "plan", name: "get_session_plan", input: {} }], {
    resultSummary,
  });
  await expect(h.start()).resolves.toMatchObject({
    loopResult: { toolCallRecords: [{ resultSummary }] },
  });
});

it("委譲中に承認しても受付から60秒で決着し、後続は委譲の終了まで待つ", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const h = setup([remove, body], { allowUpdate: true });
  const write = vi.fn(async () =>
    JSON.stringify({ entityId: "e1", undoJournalId: "update" }),
  );
  h.backend.agentEventUpdate = write;
  const turn = h.start();
  const returned = vi.fn();
  void turn.then(returned, returned);
  await h.opened();
  const q = await h.question;
  await vi.advanceTimersByTimeAsync(10_001);
  await h.loopEnd;
  const reads = h.version.mock.calls.length;
  expect(h.answer()).toBe("accepted");
  await vi.advanceTimersByTimeAsync(59_999);
  expect(returned).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await tick();
  expect(returned).toHaveBeenCalledWith(
    expect.objectContaining({
      loopResult: expect.objectContaining({ stoppedReason: "completed" }),
    }),
  );
  expect(h.version).toHaveBeenCalledTimes(reads);
  expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
  h.notIssued();
  h.model.mockResolvedValueOnce(useTool(update));
  const following = h.start();
  await h.updateStarted;
  await tick();
  expect(write).not.toHaveBeenCalled();
  await h.owner.answer(h.context, {
    requestId: q.requestId,
    refusal: "authority-revoked",
  });
  await following;
  expect(write).toHaveBeenCalledOnce();
  expect(h.writer).not.toHaveBeenCalled();
});

it.each([
  [59_999, "confirmed", 1],
  [60_000, "failed", 0],
])(
  "順番が来た時の期限を、タイマーの前に見る: +%i",
  async (wait, outcome, deletes) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = setup([remove, update]);
    const previous = deferred<string>();
    const write = vi.fn(() => previous.promise);
    h.backend.agentEventUpdate = write;
    const turn = h.start();
    await h.opened();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(h.answer()).toBe("accepted");
    await tick();
    vi.setSystemTime(Date.now() + wait);
    previous.resolve(
      JSON.stringify({ entityId: "e1", undoJournalId: "update" }),
    );
    await turn;
    expect(h.outcomes()).toEqual(["pending_approval", outcome]);
    const issued = vi
      .mocked(h.recorder.updateToolCall)
      .mock.calls.filter(([, , row]) => row.capabilityState === "issued");
    expect(issued).toHaveLength(deletes);
    // 先行の更新も、許可を 1 回使う。
    expect(h.bindWriteCapability).toHaveBeenCalledTimes(1 + deletes);
    expect(h.writer).toHaveBeenCalledTimes(deletes);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["policy", "approval-and-policy", "approval"])(
  "本文提案の拒否回答を受け取り、提案の結び付きを閉じる: %s",
  async (mode) => {
    const settle = vi.fn(async () => undefined);
    const detached = mode !== "policy";
    const h = setup(detached ? [remove, body] : [body], {
      options: {
        sessionPlanProposal: {
          stagingIdOf: () => "s1",
          link: async () => ({ taskId: "one" }),
          settle,
        },
      },
    });
    const turn = h.start();
    if (detached) await h.opened();
    const q = await h.question;
    const read = h.backend.dbExecute;
    if (mode !== "approval") {
      h.backend.dbExecute = async (sql, ...rest) =>
        sql.includes("ai_policy")
          ? h.policyRow(true).replace('\\"chat\\":true', '\\"chat\\":false')
          : read(sql, ...rest);
    }
    const answer = await h.owner.answer(h.context, {
      requestId: q.requestId,
      refusal: "authority-revoked",
    });
    if (detached) {
      expect(h.close).toHaveBeenCalledWith(expect.anything(), "stopped");
      expect(h.answer()).not.toBe("accepted");
    }
    expect(answer).toEqual({ status: "accepted", requestId: q.requestId });
    await expect(turn).resolves.toMatchObject({
      loopResult: { stoppedReason: "aborted" },
    });
    expect(settle).toHaveBeenCalledWith(
      expect.objectContaining({ stagingId: "s1", outcome: "failed" }),
    );
    h.notIssued();
  },
);

it("許可の消費から Native の書込みまで同じ出来事の更新を割り込ませない", async () => {
  const h = setup([remove], { allowUpdate: true });
  const bound = deferred<void>();
  const dispatch = deferred<void>();
  const write = vi.fn(async () =>
    JSON.stringify({ entityId: "e1", undoJournalId: "update" }),
  );
  h.backend.agentEventUpdate = write;
  h.bindWriteCapability.mockImplementationOnce(async (...args) => {
    const result = await consumeAndBindAgentAuthorityCapability(...args);
    bound.resolve();
    await dispatch.promise;
    return result;
  });
  h.model.mockImplementationOnce(async () => {
    h.answer();
    await bound.promise;
    return useTool(update);
  });
  const turn = h.start();
  try {
    await h.updateStarted;
    await tick();
    expect(write).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  } finally {
    dispatch.resolve();
  }
  await turn;
  expect(h.writer).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledOnce();
  expect(h.writer).toHaveBeenCalledBefore(write);
});

it("次の応答の記録を拒まれたら承認の受付を閉じる", async () => {
  const recordResponse = vi
    .fn()
    .mockResolvedValueOnce("recorded")
    .mockResolvedValueOnce("failed");
  const recorder = {
    start: vi.fn(async () => ({ kind: "recorded", runId: "run" })),
    recordResponse,
    finishWithoutMessages: vi.fn(),
    interruptSender: vi.fn(),
    interrupt: vi.fn(),
  };
  const h = setup([remove], {
    options: {
      runRecording: {
        recordingState: "recording",
        legacyRunRecording: {
          enabled: true,
          recorder,
          lifecycle: { recorder },
        },
      } as unknown as MastraTurnOwnerOptions["runRecording"],
    },
  });
  onTestFinished(() =>
    forgetMastraRun({
      senderId: 7,
      operationId: "00000000-0000-4000-8000-00000000000a",
    }),
  );
  const turn = h.start();
  await h.loopEnd;
  expect(recordResponse).toHaveBeenCalledTimes(2);
  expect(h.answer()).not.toBe("accepted");
  await turn;
  expect(h.outcomes()).toEqual(["pending_approval", "failed"]);
  h.notIssued();
});

it("loop の失敗で決着中に起こされた質問は開かない", async () => {
  const h = setup([remove], { holdLoop: true });
  const link = deferred<string>();
  h.links.mockResolvedValueOnce('"recorded"').mockReturnValueOnce(link.promise);
  const turn = h.start();
  await h.loopEnd;
  const asked = vi.fn();
  void h.question.then(asked);
  const question = h.owner.requestUiTool(
    "00000000-0000-4000-8000-00000000000a",
    ask.id,
    ask.name,
    ask.input,
  );
  void question.catch(() => undefined);
  h.release.reject(new Error("failed"));
  await tick();
  link.resolve('"recorded"');
  await expect(turn).rejects.toThrow();
  await expect(question).rejects.toThrow();
  expect(asked).not.toHaveBeenCalled();
});

it("切替は未回答を閉じた後も進行中の結び付けが終わるまで待つ", async () => {
  const h = setup();
  const link = deferred<string>();
  h.links.mockReturnValueOnce(link.promise);
  const turn = h.start();
  await h.opened();
  expect(h.links).toHaveBeenCalledOnce();
  const switched = vi.fn();
  const switching = h.owner.quiesceForWorkspaceSwitch().then(switched);
  try {
    await expect(turn).rejects.toThrow(/ABORTED/);
    await tick();
    expect(switched).not.toHaveBeenCalled();
  } finally {
    link.resolve('"recorded"');
    await switching;
  }
  expect(switched).toHaveBeenCalledOnce();
  h.notIssued();
});

it("loop 後の決着で記憶の回が無効になったら返事を返さない", async () => {
  const resolveMastraMemoryRun = vi.fn(() => "run");
  const h = setup([remove], {
    options: {
      memoryOwner: new MemoryRuntimeOwner({
        memoryResourceRead: async () => '{"id":"resource"}',
        memoryThreadRead: async () =>
          '{"id":"chat","resourceId":"resource","title":"test"}',
        memoryMessageRead: async () =>
          '{"messages":[],"page":0,"perPage":10,"hasMore":false,"total":0}',
        memoryMessageWrite: async ({ messages }: { messages: unknown[] }) =>
          JSON.stringify({ messages }),
      } as unknown as NativeMemoryBackend),
      memoryRunRecorder: { resolveMastraMemoryRun },
    },
  });
  h.backend.authorMemorySettingsGet = async () =>
    JSON.stringify(DEFAULT_AUTHOR_MEMORY_SETTINGS);
  const turn = h.start();
  await Promise.race([h.loopEnd, turn]);
  await tick();
  h.failed.mockImplementation(() =>
    resolveMastraMemoryRun.mockReturnValue("other"),
  );
  vi.mocked(h.recorder.decideApproval).mockRejectedValueOnce(new Error());
  h.answer();
  await expect(turn).rejects.toThrow(/MASTRA_MEMORY_RUN_MISMATCH/);
  expect(h.failed).toHaveBeenCalledOnce();
  h.notIssued();
});
