import { expect, it, vi } from "vitest";
import * as events from "@/features/agent-writes/event";
import * as chronicle from "@/features/chat/agent/chronicleWriteTools";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import * as executors from "@/features/chat/agent/toolExecutors";
import { useChatStore } from "@/features/chat/chatStore";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN } from "./mastraAgentTurnProductGate";
import { prepare, start, valid } from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));

function watchLegacyWrite() {
  return {
    dispatch: vi.spyOn(executors, "executeTool"),
    create: vi.spyOn(chronicle, "createEventTool"),
    write: vi
      .spyOn(events, "agentCreateEvent")
      .mockResolvedValue({ id: "event", title: "A" }),
  };
}

it("Mastra で完了した回は返答を反映し、旧ループにも書込みにも渡さない", async () => {
  const h = prepare(valid);
  const legacy = watchLegacyWrite();
  await h.send();

  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0].tools).toEqual(["search_codex"]);
  expect(useChatStore.getState().messages.at(-1)).toMatchObject({
    role: "assistant",
    content: "reply",
  });
  expect(h.fallback).not.toHaveBeenCalled();
  expect(legacy.dispatch).not.toHaveBeenCalled();
  expect(legacy.create).not.toHaveBeenCalled();
  expect(legacy.write).not.toHaveBeenCalled();
});

it("門が閉じた製品の create_event は Mastra を開始せず旧経路で一度だけ書く", async () => {
  const h = prepare(valid);
  const legacy = watchLegacyWrite();
  useChatStore.setState({
    sessionAgentToolsSnapshot: snapshotAgentTools().filter(
      ({ name }) => name === "create_event",
    ),
  });
  const reply = h.fallback.getMockImplementation()!;
  h.fallback.mockImplementationOnce(async (options) => {
    await options.executeTool(
      "create_event",
      "call",
      { title: "A", startTime: 1, precision: "exact" },
      {
        capability: "grant",
        executionId: "exec",
        mainOwnedProvenanceId: "source",
        chatMessageId: useChatStore.getState().messages.at(-1)!.id,
      },
    );
    return reply(options);
  });
  await h.send();

  expect(MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN).toBe(false);
  expect(h.attempt).toHaveReturnedWith(null);
  expect(start).not.toHaveBeenCalled();
  expect(h.fallback).toHaveBeenCalledOnce();
  expect(h.fallback.mock.calls[0][0].tools.map(({ name }) => name)).toEqual([
    "create_event",
  ]);
  expect(legacy.dispatch).toHaveBeenCalledOnce();
  expect(legacy.create).toHaveBeenCalledOnce();
  expect(legacy.write).toHaveBeenCalledOnce();
});
