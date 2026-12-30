import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_START_COMMAND,
  MASTRA_AGENT_WRITE_TOOL_NAMES,
} from "../shared/mastraAgentTurnWire.js";
import {
  createMastraUiToolDefinitions,
  MASTRA_UI_TOOL_NAMES,
} from "../shared/mastraUiToolDefinitions.js";
import { createMastraWriteToolDefinitions } from "../shared/mastraWriteToolDefinitions.js";
import { deferred } from "../test-fixtures/deferred.js";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { boot } from "./mastraTurnOwner.wiring.testSupport.js";

// 起動を実際に行うため、負荷の高い時の既定の 5 秒では時間切れになり得る。
vi.setConfig({ testTimeout: 30_000 });

afterEach(() => {
  vi.doUnmock("@mastra/core/tools");
  vi.doUnmock("ai");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("index.ts の Mastra turn owner", () => {
  it("同じ起動情報と閉じた門を loader、owner、IPC で共有し、計画の道具を渡さない", async () => {
    const h = await boot();
    expect(h.gate.MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN).toBe(false);
    expect(h.owners.SESSION_PLAN_TOOLS_OPEN).toBe(false);
    expect(h.options.sessionPlanToolsOpen).toBeUndefined();
    expect(h.options.sessionPlanProposal).toBeUndefined();
    expect(h.parse).toHaveBeenCalledOnce();
    expect(h.open).toHaveBeenCalledExactlyOnceWith({
      seam: h.parse.mock.results[0].value,
      isPackaged: true,
    });
    expect(h.create).toHaveBeenCalledOnce();
    expect(h.options.open).toBe(false);
    expect(h.loader).toHaveBeenCalledOnce();
    expect(h.loader.mock.calls[0][0].isOpen()).toBe(false);
    expect(h.router).toHaveBeenCalledOnce();
    const args = h.router.mock.calls[0];
    expect(args[12]).toBe(h.parse.mock.calls[0][0]);
    expect(args[13]).toBe(h.owner);
    expect(args[14]).toEqual({ enabled: false });
    expect(args[17]).toBe(h.approval.mock.results[0].value);
    expect(h.approval.mock.calls[0][0].runs).toBe(h.options.approval?.runs);
    expect(h.route.mock.calls[0][0].owner).toBe(h.owner);
    expect(h.route.mock.calls[0][0].open).toBe(false);
    expect(h.owner.setSuccessfulWriteProcessor).toHaveBeenCalledExactlyOnceWith(
      expect.any(Function),
    );
    expect(h.options.tokenizer).toBe(h.tokenizer.mock.results[0].value);
    const load = vi.spyOn(h.loader.mock.results[0].value, "load");
    expect(load).not.toHaveBeenCalled();
    await expect(h.options.loadRuntime()).rejects.toMatchObject({
      code: "gate-closed",
    });
    expect(load).toHaveBeenCalledOnce();
    const bindings = await h.options.loadReadBindings!();
    expect(bindings.createTurnReadBindings).toBe(
      (await import("./mastraTurnReadBindings.js")).createTurnReadBindings,
    );
    await expect(
      h.invoke(MASTRA_AGENT_TURN_START_COMMAND, {}),
    ).resolves.toMatchObject({
      ok: true,
      value: { status: "refused", reason: "gate-closed" },
    });
    expect(h.profile.issueCallerIdentity).not.toHaveBeenCalled();
  });

  it("egress に一度登録し、停止の文脈と強制停止を owner に届ける", async () => {
    const { profile, owner } = await boot();
    const quiesce = vi.spyOn(owner, "quiesceForProfileEgress");
    const force = vi.spyOn(owner, "forceStopForProfileEgress");
    const calls = profile.registerMainEgressParticipant.mock.calls;
    expect(calls.map(([name]) => name)).toContain("cli-ai");
    const turns = calls.filter(([name]) => name === "mastra-turn-owner");
    expect(turns).toHaveLength(1);
    const [, stop, forceStop] = turns[0];
    const context = { abortNativeInFlight: vi.fn(() => true) };
    await stop(context);
    expect(quiesce).toHaveBeenCalledOnce();
    expect(quiesce.mock.calls[0][0]).toBe(context);
    forceStop!();
    expect(force).toHaveBeenCalledOnce();
  });

  it("egress が利用不能な起動では登録しない", async () => {
    const { profile } = await boot({ unavailable: true });
    expect(profile.registerMainEgressParticipant).not.toHaveBeenCalled();
  });

  it("backend の workspace 通知を profile と保守の観測後に同じ owner へ渡す", async () => {
    const { backend, profile, maintenance, owner } = await boot();
    const observe = vi.spyOn(owner, "handleBackendEvent");
    const payload = { path: "next" };
    expect(backend.onEvent).toHaveBeenCalledOnce();
    backend.onEvent.mock.calls[0][0](
      "workspace:opened",
      JSON.stringify(payload),
    );
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      "workspace:opened",
      payload,
    );
    expect(profile.observeBackendEvent).toHaveBeenCalledBefore(observe);
    expect(maintenance.handleBackendEvent).toHaveBeenCalledBefore(observe);
    expect(observe.mock.calls[0][1]).toBe(
      profile.observeBackendEvent.mock.calls[0][1],
    );
  });

  it.each(["owner", "window"])(
    "will-quit は %s の終了を待ち、記録、Native の順で閉じる。complete も owner を閉じる",
    async (pending) => {
      const {
        app,
        win,
        owner,
        recording,
        backend,
        finalizer,
        finalize,
        profile,
      } = await boot({ exposeRecording: true });
      const event = { preventDefault: vi.fn() };
      app.emit("will-quit", event);
      expect(profile.noteAppQuitting).toHaveBeenCalledBefore(finalize);
      expect(finalize).toHaveBeenCalledExactlyOnceWith(event);
      const [{ dispose, complete }] = finalizer.mock.calls[0];
      const turns = deferred<void>();
      const runs = deferred<void>();
      const shutdown = vi
        .spyOn(owner, "shutdown")
        .mockReturnValueOnce(turns.promise);
      const endRecording = vi
        .spyOn(recording!, "shutdown")
        .mockReturnValue(runs.promise);
      const native = backend.shutdownWorkspaceLifecycle;
      const done = dispose();
      try {
        if (pending === "owner") win.emit("closed");
        else turns.resolve();
        await setImmediate();
        expect(shutdown).toHaveBeenCalledOnce();
        expect(endRecording).not.toHaveBeenCalled();
        expect(native).not.toHaveBeenCalled();
        if (pending === "owner") turns.resolve();
        else win.emit("closed");
        await setImmediate();
        expect(endRecording).toHaveBeenCalledOnce();
        expect(native).not.toHaveBeenCalled();
      } finally {
        win.emit("closed");
        turns.resolve();
        runs.resolve();
        await done;
      }
      expect(native).toHaveBeenCalledOnce();
      await complete.mastraTurnOwner();
      expect(shutdown).toHaveBeenCalledTimes(2);
      expect(endRecording).toHaveBeenCalledOnce();
    },
  );
});

describe("IPC と owner の接続", () => {
  it("回答に送信元・窓・発行した識別子を渡し、承認情報を UI 回答として受け付けない", async () => {
    const { turnRoute, sender, win, profile, invoke, owner } = await boot();
    const handlersFor = vi.spyOn(turnRoute, "handlersFor");
    const answer = vi.spyOn(owner, "answer");
    const args = {
      requestId: "0f14e45f-ceea-467e-a5d4-1b9c6d0e2f3a",
      refusal: "authority-revoked",
    };
    await expect(
      invoke(MASTRA_AGENT_TURN_ANSWER_COMMAND, args),
    ).resolves.toEqual({
      ok: true,
      value: { status: "refused", reason: "no-pending" },
    });
    expect(handlersFor).toHaveBeenCalledOnce();
    const [context] = handlersFor.mock.calls[0];
    expect(context.sender).toBe(sender);
    expect(context.win).toBe(win);
    expect(context.callerIdentity).toBe(
      profile.issueCallerIdentity.mock.results[0].value,
    );
    for (const key of [
      "approved",
      "resumeData",
      "requireApproval",
      "suspend",
    ]) {
      await expect(
        invoke(MASTRA_AGENT_TURN_ANSWER_COMMAND, { ...args, [key]: true }),
      ).resolves.toEqual({
        ok: true,
        value: { status: "refused", reason: "invalid" },
      });
    }
    expect(answer).not.toHaveBeenCalled();
  });

  it("adapter は SDK の再開・承認情報を UI の回答に流用しない", async () => {
    const createTool = vi.fn(
      (tool: { execute(args: unknown, context: unknown): Promise<unknown> }) =>
        tool,
    );
    vi.doMock("@mastra/core/tools", () => ({ createTool }));
    vi.doMock("ai", () => ({ jsonSchema: (schema: unknown) => schema }));
    const { createMastraAgentTools } =
      await import("./mastra/agentToolAdapter.js");
    const signal = new AbortController().signal;
    const execute = vi.fn(async () => ({
      text: "answer",
      tokensUsed: 1,
      summary: "ok",
    }));
    createMastraAgentTools({
      names: ["ask_user"],
      bindings: [{ name: "ask_user", description: "ask", execute }],
      tokenBudget: 100,
      countTokens: (text) => text.length,
      signal,
    });
    const args = { question: "test" };
    const agent = {
      toolCallId: "one",
      approved: true,
      resumeData: "other",
      suspend: vi.fn(),
    };
    const [tool] = createTool.mock.calls[0];
    await expect(tool.execute(args, { agent })).resolves.toBe("answer");
    expect(execute).toHaveBeenCalledExactlyOnceWith(args, {
      toolCallId: "one",
      signal,
    });
    expect(agent.suspend).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "切替時は保守・Native より先に owner を止め、結果 %s で再開する",
    async (ok) => {
      const { owner, maintenance, backend, invoke } = await boot();
      const resume = vi.fn(async () => undefined);
      const acquire = vi
        .spyOn(owner, "quiesceForWorkspaceSwitch")
        .mockResolvedValue({ resume });
      if (!ok)
        backend.openWorkspace.mockRejectedValueOnce(new Error("open failed"));
      expect(await invoke("open_workspace", { path: "next" })).toMatchObject({
        ok,
      });
      expect(acquire).toHaveBeenCalledBefore(
        maintenance.quiesceForWorkspaceSwitch,
      );
      expect(maintenance.quiesceForWorkspaceSwitch).toHaveBeenCalledBefore(
        backend.openWorkspace,
      );
      expect(backend.openWorkspace).toHaveBeenCalledBefore(resume);
      expect(resume).toHaveBeenCalledExactlyOnceWith(ok);
    },
  );

  it("共有の UI 定義と書込み定義に対応する Main の発行・束縛口を渡す", async () => {
    const { options, ipc } = await boot();
    const args = { chatMessageId: "chat" } as AgentWireArgs;
    const response = { blocks: [], stopReason: "end_turn" };
    const issue = vi
      .spyOn(ipc, "issueAgentAuthorityCapabilitiesForSender")
      .mockResolvedValue(response);
    const identity = { senderId: 7 };
    const defer = vi.fn();
    await options.issueWriteCapabilities!(
      7,
      args,
      response,
      options.backend!,
      identity,
      defer,
    );
    expect(issue).toHaveBeenCalledExactlyOnceWith(
      7,
      args,
      response,
      options.backend,
      identity,
      defer,
      { issuer: "mastra" },
    );
    expect(options.bindWriteCapability).toBe(
      ipc.consumeAndBindAgentAuthorityCapability,
    );
    expect(
      createMastraUiToolDefinitions()
        .map(({ name }) => name)
        .sort(),
    ).toEqual([...MASTRA_UI_TOOL_NAMES].sort());
    expect(createMastraWriteToolDefinitions().map(({ name }) => name)).toEqual(
      MASTRA_AGENT_WRITE_TOOL_NAMES,
    );
    expect(
      MASTRA_AGENT_WRITE_TOOL_NAMES.map(
        (name) => ipc.AGENT_TOOL_COMMANDS[name].command,
      ),
    ).toEqual([
      "agent_codex_create",
      "agent_codex_update",
      "agent_foreshadow_create",
      "agent_foreshadow_update",
      "agent_snippet_create",
      "ai_tree_plan_apply",
      "agent_propose_scene_body",
      "agent_event_create",
      "agent_event_update",
      "agent_event_delete",
      "agent_scene_event_link",
      "agent_scene_event_unlink",
      "agent_event_set_participants",
      "agent_event_relation_add",
      "agent_event_relation_remove",
    ]);
  });
});
