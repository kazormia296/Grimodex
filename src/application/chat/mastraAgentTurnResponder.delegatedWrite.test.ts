import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  MASTRA_AGENT_TURN_ANSWER_COMMAND,
  MASTRA_AGENT_TURN_ANSWER_TEXT_UTF16_MAX,
  type MastraAgentTurnAnswerRequest,
  type MastraAgentTurnAnswerResult,
  type MastraAgentTurnQuestionPayload,
} from "@/../electron/shared/mastraAgentTurnWire";
import * as policy from "@/features/ai-policy/policyGuard";
import { runAiAuditExportBoundary } from "@/features/ai-audit/exportBoundary";
import * as tools from "@/features/chat/agent/toolExecutors";
import { acquireQuiescenceLease } from "@/application/lifecycle/quiescenceLease";
import { registerMastraAgentTurnResponder } from "./mastraAgentTurnResponder";

// 既存の Main 試験用の回を使用し、Electron の DOM 拡張を renderer に持ち込まない。
const fixturePath = "@/../electron/main/mastraTurnOwner.stopWrite.testSupport";
const approvalPath = "@/../electron/main/mastraApproval.testSupport";
const gatePath = "@/../electron/main/mastraAgentTurnGate";
interface Main {
  context: {
    win: {
      emit(event: "closed"): void;
      listenerCount(event: "closed"): number;
    };
  };
  owner: unknown;
  question: Promise<MastraAgentTurnQuestionPayload>;
  run(): Promise<{ stoppedReason: string }>;
  stop(): boolean;
  writer: ReturnType<typeof vi.fn>;
}
const {
  fixture,
  writes,
}: {
  fixture(calls: unknown[], text: string, options: unknown): Main;
  writes: unknown[];
} = await import(fixturePath);
const { approvalFixture }: { approvalFixture(): unknown } = await import(
  approvalPath
);
const {
  createMastraAgentTurnRoute,
}: {
  createMastraAgentTurnRoute(options: { open: boolean; owner: unknown }): {
    handlersFor(context: Main["context"]): {
      mastra_agent_turn_answer(
        request: MastraAgentTurnAnswerRequest,
      ): Promise<MastraAgentTurnAnswerResult>;
    };
  };
} = await import(gatePath);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function start(call: unknown) {
  const main = fixture([call, writes[0]], "", approvalFixture());
  const running = main.run();
  onTestFinished(async () => {
    main.stop();
    await running;
    main.context.win.emit("closed");
  });
  const question = await Promise.race([
    main.question,
    running.then(() => {
      throw new Error("委譲の前に回が終了しました");
    }),
  ]);
  const handlers = createMastraAgentTurnRoute({
    open: true,
    owner: main.owner,
  }).handlersFor(main.context);
  const answer = vi.fn(handlers.mastra_agent_turn_answer);
  let receive!: (payload: MastraAgentTurnQuestionPayload) => void;
  vi.stubGlobal("window", {
    grimodex: {
      listen: (_event: string, callback: typeof receive) => {
        receive = callback;
        return () => {};
      },
      invoke: async (
        command: string,
        request: MastraAgentTurnAnswerRequest,
      ) => {
        if (command !== MASTRA_AGENT_TURN_ANSWER_COMMAND)
          throw new Error(command);
        return { ok: true, value: await answer(request) };
      },
    },
  });
  const unregister = await registerMastraAgentTurnResponder(
    question.turnId,
    () => {},
    {} as never,
  );
  onTestFinished(unregister);
  receive(question);
  return { main, running, unregister, answer, question };
}

it("ツリーの検証で error と summary が 4,000 字を超えても、省略した回答を Main が受理して次を書き込む", async () => {
  vi.spyOn(policy, "blockIfPolicyOff").mockReturnValue(false);
  const execute = vi.spyOn(tools, "executeTool");
  const ops = Array.from({ length: 105 }, (_, i) => ({
    op: "create",
    tempId: `tmp:${i}`,
    nodeType: "scene",
    title: "",
    parentRef: "p",
    pos: { afterRef: "a" },
  }));
  const { main, running, answer } = await start({
    id: "tree",
    name: "apply_ai_tree_plan",
    input: { kind: "scaffold", ops },
  });
  await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
  const original = await execute.mock.results[0]!.value;
  const max = MASTRA_AGENT_TURN_ANSWER_TEXT_UTF16_MAX;
  expect(original.error.length).toBeGreaterThan(max);
  expect(original.summary.length).toBeGreaterThan(max);
  expect(answer.mock.calls[0]![0]).toMatchObject({
    result: {
      error: original.error.slice(0, max - 1) + "…",
      summary: original.summary.slice(0, max - 1) + "…",
    },
  });
  await expect(answer.mock.results[0]!.value).resolves.toMatchObject({
    status: "accepted",
  });
  await running;
  expect(main.writer).toHaveBeenCalledOnce();
});

const proposal = {
  id: "body",
  name: "propose_scene_body",
  input: { sceneId: "scene", text: "test", mode: "append" },
};

it.each(["遮断解除", "窓の消失"])(
  "停止後に監査の遮断が先に閉じても、%sで作品列が空く",
  async (release) => {
    let finish!: () => void;
    const writing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const execute = vi
      .spyOn(tools, "executeTool")
      .mockImplementation(async () => {
        await writing;
        return {
          toolCallId: proposal.id,
          name: proposal.name,
          content: null,
          summary: "done",
          tokensUsed: 1,
        };
      });
    const { main, running, unregister, answer, question } =
      await start(proposal);
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    expect(main.stop()).toBe(true);
    expect((await running).stoppedReason).toBe("aborted");
    unregister();
    const identity = {
      projectId: "test-project",
      workspace: { path: "/fixture", openRevision: 1 },
    };
    await runAiAuditExportBoundary(
      identity,
      async () => {
        finish();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(answer).not.toHaveBeenCalled();
        expect(main.context.win.listenerCount("closed")).toBe(1);
        if (release === "窓の消失") {
          main.context.win.emit("closed");
          expect(main.context.win.listenerCount("closed")).toBe(0);
          // 画面からの通知が届かないままでも、Main の列は進む。
          await main.run();
          expect(main.writer).toHaveBeenCalledOnce();
          expect(answer).not.toHaveBeenCalled();
        }
      },
      {
        acquireLease: acquireQuiescenceLease,
        getLoadedProjectId: () => identity.projectId,
        getCurrentWorkspaceIdentity: () => identity.workspace,
        flushStrictQuiescence: async () => {},
      },
    );
    await vi.waitFor(() => expect(answer).toHaveBeenCalledOnce());
    expect(answer.mock.calls[0]![0]).toMatchObject({
      requestId: question.requestId,
      result: { summary: "done" },
    });
    await expect(answer.mock.results[0]!.value).resolves.toEqual({
      status: "refused",
      reason: "no-pending",
    });
    if (release === "遮断解除") await main.run();
    expect(main.writer).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  },
);

it("不正な結果を拒否されたら未実行とせず失敗を通知し、同じ書込みを繰り返さない", async () => {
  const execute = vi.spyOn(tools, "executeTool").mockResolvedValue({
    toolCallId: proposal.id,
    name: proposal.name,
    content: null,
    summary: "done",
    tokensUsed: -1,
  });
  const { main, running, answer } = await start(proposal);
  await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(2));
  await expect(answer.mock.results[0]!.value).resolves.toEqual({
    status: "refused",
    reason: "invalid",
  });
  expect(answer.mock.calls[1]![0]).toMatchObject({
    result: { error: expect.any(String) },
  });
  await expect(answer.mock.results[1]!.value).resolves.toMatchObject({
    status: "accepted",
  });
  await running;
  expect(main.writer).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledOnce();
});
