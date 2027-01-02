import { expect, it, vi } from "vitest";
import { createMastraAgentTurnRoute } from "./mastraAgentTurnGate.js";
import { fixture } from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: { handle: vi.fn() },
}));
vi.mock("./shellCommands.js", () => ({
  buildShellCommandHandlers: () => ({}),
  registerShellBridgeHandlers: vi.fn(),
}));

it("Main の質問通知に既存の回答経路で一度だけ応答する", async () => {
  const h = fixture([{ id: "ui", name: "get_ui_state", input: {} }]);
  const route = createMastraAgentTurnRoute({
    open: true,
    owner: h.owner,
    profileEgress: h.profile,
  });
  h.context.win.webContents = h.context.sender;
  expect(route.admit("mastra_agent_turn_start", h.context)).toBeNull();
  const answer = route.handlersFor(h.context).mastra_agent_turn_answer!;
  const turn = h.run();
  try {
    const { requestId, toolCallId, toolName } = await Promise.race([
      h.question,
      turn.then(() => {
        throw new Error("質問がありません");
      }),
    ]);
    const args = {
      requestId,
      result: {
        toolCallId,
        name: toolName,
        content: {},
        summary: "ok",
        tokensUsed: 1,
      },
    };
    await expect(answer(args)).resolves.toEqual({
      status: "accepted",
      requestId,
    });
    await expect(answer(args)).resolves.toEqual({
      status: "refused",
      reason: "no-pending",
    });
    await expect(turn).resolves.toMatchObject({
      toolCallRecords: [{ name: toolName, resultSummary: "ok" }],
    });
  } finally {
    h.stop();
    await turn.catch(() => undefined);
  }
});
