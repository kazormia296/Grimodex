import { expect, it, vi } from "vitest";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "@/../electron/shared/mastraAgentTurnWire";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import { useChatStore } from "@/features/chat/chatStore";
import { prepare, start, valid } from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));

it("閉門時は本文提案を除く書換え14本の回を Mastra で開始せず旧経路に送る", async () => {
  const h = prepare(valid);
  const writes = new Set<string>(MASTRA_AGENT_WRITE_TOOL_NAMES);
  writes.delete("propose_scene_body");
  const tools = snapshotAgentTools().filter(({ name }) => writes.has(name));
  expect(tools).toHaveLength(14);
  useChatStore.setState({ sessionAgentToolsSnapshot: tools });

  await h.send();

  expect(h.attempt.mock.calls[0]![0].tools).toEqual(tools);
  expect(h.attempt).toHaveReturnedWith(null);
  expect(start).not.toHaveBeenCalled();
  expect(h.fallback).toHaveBeenCalledOnce();
});
