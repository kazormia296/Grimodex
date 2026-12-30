import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { loadToolCatalog } from "@/features/chat/agent/toolCatalog";

// 道具の一覧は送信の前に読み込まれる。書き換えの経路は読み込み後に試す。
beforeAll(async () => {
  await loadToolCatalog();
});
import type {
  AgentToolAuthorization,
  ToolResult,
} from "@/features/chat/agent/agentTypes";
import { seedWritableProject } from "@/test-utils/writableProject";
import type { ApprovalGateTurn } from "./agentApprovalGate";
import { createGuardedExecuteTool } from "./chatAgentToolHandlers";

const disabledGateFactory = vi.hoisted(() =>
  vi.fn(() => ({ runApprovalGate: vi.fn() })),
);
vi.mock("./agentApprovalGate", disabledGateFactory);

const writeTool = "update_codex_entry";
const toolCallId = "call-1";
const chatMessageId = "assistant-1";
const writeCall = [
  writeTool,
  toolCallId,
  { id: "entry-1", name: "改名" },
] as const;
const authorization: AgentToolAuthorization = {
  capability: "capability-1",
  executionId: "execution-1",
  mainOwnedProvenanceId: "provenance-1",
  toolCallId,
  chatMessageId,
};
const approval = {
  projectId: "project-1",
  getConversationId: () => "conversation-1",
  getExecutionId: () => "execution-1",
  getSignal: () => new AbortController().signal,
  abortTurn: vi.fn(),
} satisfies Omit<ApprovalGateTurn, "assertTurnAuthority">;
const authorizationRequired = {
  name: writeTool,
  toolCallId,
  content: null,
  tokensUsed: 0,
  error: "Tool execution requires authorization.",
};

function setup(
  createGuarded: typeof createGuardedExecuteTool,
  approvalInput: Pick<
    Parameters<typeof createGuardedExecuteTool>[0],
    "approval"
  > = {
    approval,
  },
) {
  const executeTool = vi.fn<ReturnType<typeof createGuardedExecuteTool>>(
    async (name, id) => ({
      name,
      toolCallId: id,
      content: null,
      summary: "実行済み",
      tokensUsed: 0,
    }),
  );
  const assertTurnAuthority = vi.fn<() => void>();
  const beforeExecute = vi.fn(async () => null);
  const guarded = createGuarded({
    executeTool,
    assertTurnAuthority,
    handleAskUserTool: () => null,
    runResearchSubagent: () => null,
    beforeExecute,
    fullyInjectedIds: new Set(),
    chatMessageId,
    ...approvalInput,
  });
  return { guarded, executeTool, assertTurnAuthority, beforeExecute };
}

describe("承認の旗が閉じているとき", () => {
  beforeEach(() => seedWritableProject());

  it("許可なしの書き換えを関門の読み込みなしで断る", async () => {
    const { guarded, beforeExecute, executeTool } = setup(
      createGuardedExecuteTool,
    );

    await expect(guarded(...writeCall)).resolves.toMatchObject(
      authorizationRequired,
    );
    expect(disabledGateFactory).not.toHaveBeenCalled();
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("許可付きの書き換えを関門の読み込みなしで実行する", async () => {
    const { guarded, beforeExecute, executeTool } = setup(
      createGuardedExecuteTool,
    );

    await guarded(...writeCall, authorization);
    expect(disabledGateFactory).not.toHaveBeenCalled();
    expect(beforeExecute).toHaveBeenCalledExactlyOnceWith(
      writeTool,
      toolCallId,
      true,
    );
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(
      ...writeCall,
      authorization,
    );
  });
});

describe("承認の旗が開いているとき", () => {
  const runApprovalGate =
    vi.fn<typeof import("./agentApprovalGate").runApprovalGate>();
  const gateFactory = vi.fn(() => ({ runApprovalGate }));
  let createGuarded: typeof createGuardedExecuteTool;

  beforeEach(async () => {
    vi.resetModules();
    runApprovalGate.mockReset().mockResolvedValue({ kind: "pass" });
    gateFactory.mockReset();
    vi.doMock("./agentApprovalAvailability", () => ({
      AGENT_APPROVAL_ENABLED: true,
    }));
    vi.doMock("./agentApprovalGate", gateFactory);
    ({ createGuardedExecuteTool: createGuarded } =
      await import("./chatAgentToolHandlers"));
    // 再読込したストアに利用方針を設定し、許可の照合結果が現れるようにする。
    await (await import("@/features/chat/agent/toolCatalog")).loadToolCatalog();
    (await import("@/test-utils/writableProject")).seedWritableProject();
  });

  afterEach(() => {
    // doMock／doUnmock は次の import まで溜まり、同じ経路への登録が負荷で前後する。
    // 戻す側の登録を残さず、次の beforeEach の doMock だけを有効にする。
    vi.resetModules();
  });

  it("既に許可がある書き換えは関門を通さず実行する", async () => {
    const { guarded, executeTool } = setup(createGuarded);

    await guarded(...writeCall, authorization);
    expect(runApprovalGate).not.toHaveBeenCalled();
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(
      ...writeCall,
      authorization,
    );
  });

  it("承認用の入力が無い書き換えは関門を通さず断る", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded, {});

    await expect(guarded(...writeCall)).resolves.toMatchObject(
      authorizationRequired,
    );
    expect(runApprovalGate).not.toHaveBeenCalled();
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it.each([
    ["検索", "search_codex", { query: "人物" }],
    ["本文の提案", "propose_scene_body", { sceneId: "scene-1", text: "本文" }],
  ])("保護対象外の%sは関門を通さず実行する", async (_label, name, params) => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);

    await guarded(name, toolCallId, params);
    expect(runApprovalGate).not.toHaveBeenCalled();
    expect(beforeExecute).toHaveBeenCalledExactlyOnceWith(
      name,
      toolCallId,
      false,
    );
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(
      name,
      toolCallId,
      params,
    );
  });

  it("関門が返した許可を照合し、メッセージに結び付けて実行する", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);
    runApprovalGate.mockResolvedValue({ kind: "granted", authorization });

    await guarded(...writeCall);
    expect(runApprovalGate).toHaveBeenCalledTimes(1);
    expect(beforeExecute).toHaveBeenCalledExactlyOnceWith(
      writeTool,
      toolCallId,
      true,
    );
    expect(executeTool).toHaveBeenCalledExactlyOnceWith(...writeCall, {
      ...authorization,
      chatMessageId,
    });
    expect(runApprovalGate).toHaveBeenCalledBefore(beforeExecute);
    expect(beforeExecute).toHaveBeenCalledBefore(executeTool);
  });

  it("関門が返した許可でも別のメッセージ宛てなら断る", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);
    runApprovalGate.mockResolvedValue({
      kind: "granted",
      authorization: { ...authorization, chatMessageId: "assistant-2" },
    });

    await expect(guarded(...writeCall)).resolves.toMatchObject(
      authorizationRequired,
    );
    expect(runApprovalGate).toHaveBeenCalledTimes(1);
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("関門が結果を返したら準備も実行もせずにその結果を返す", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);
    const result: ToolResult = {
      name: writeTool,
      toolCallId,
      content: null,
      summary: "作者が拒否しました",
      tokensUsed: 0,
    };
    runApprovalGate.mockResolvedValue({ kind: "result", result });

    await expect(guarded(...writeCall)).resolves.toBe(result);
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("関門が素通しした書き換えを通常の許可照合で断る", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);

    await expect(guarded(...writeCall)).resolves.toMatchObject(
      authorizationRequired,
    );
    expect(runApprovalGate).toHaveBeenCalledTimes(1);
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("関門の読み込みに失敗しても通常の許可照合で断る", async () => {
    const { guarded, beforeExecute, executeTool } = setup(createGuarded);
    gateFactory.mockImplementationOnce(() => {
      throw new Error("関門の読み込みに失敗");
    });

    await expect(guarded(...writeCall)).resolves.toMatchObject(
      authorizationRequired,
    );
    expect(gateFactory).toHaveBeenCalledTimes(1);
    expect(runApprovalGate).not.toHaveBeenCalled();
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("ターンの権限を先に確認してから関門にターンの情報を渡す", async () => {
    const { guarded, assertTurnAuthority } = setup(createGuarded);

    await guarded(...writeCall);
    expect(runApprovalGate).toHaveBeenCalledExactlyOnceWith({
      name: writeTool,
      toolCallId,
      turn: { ...approval, assertTurnAuthority },
    });
    expect(assertTurnAuthority).toHaveBeenCalledBefore(runApprovalGate);
  });

  it("ターンの権限確認が失敗したら関門を呼ばずに同じ例外を返す", async () => {
    const { guarded, assertTurnAuthority, beforeExecute, executeTool } =
      setup(createGuarded);
    const error = new Error("ターンが切り替わった");
    assertTurnAuthority.mockImplementation(() => {
      throw error;
    });

    await expect(guarded(...writeCall)).rejects.toBe(error);
    expect(runApprovalGate).not.toHaveBeenCalled();
    expect(beforeExecute).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
  });
});
