import { expect, it, vi } from "vitest";
import type { MastraAgentTurnLoopResult } from "@/../electron/shared/mastraAgentTurnWire";
import * as events from "@/features/agent-writes/event";
import * as chronicle from "@/features/chat/agent/chronicleWriteTools";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import * as executors from "@/features/chat/agent/toolExecutors";
import { useChatStore } from "@/features/chat/chatStore";
import * as ipc from "@/lib/tauri";
import { parseMetadataRecord } from "./chatMessageMetadata";
import { chatTurnMastraEngine } from "./chatTurnMastraEngine";
import { MASTRA_AGENT_WRITE_TOOL_NAMES } from "@/../electron/shared/mastraAgentTurnWire";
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

it("Mastra の完了時に create_event の記録を返答に反映し、再実行しない", async () => {
  const h = prepare(valid);
  const legacy = watchLegacyWrite();
  const invoke = vi.spyOn(ipc, "invoke");
  const record = {
    name: "create_event",
    params: { title: "A", startTime: 1, precision: "exact" },
    resultSummary: "作成済み",
    tokensUsed: 1,
    undoId: "undo",
  };
  // 開始時の許可一覧は変えず、Main が書込み済みの記録を返す場合を模擬する。
  start.mockResolvedValueOnce({
    kind: "completed",
    response: { blocks: [] },
    loopResult: {
      finalText: "reply",
      toolCallRecords: [record],
      stoppedReason: "completed",
      usage: { totalTokens: 2, tokensIn: 1, tokensOut: 1, cost: null },
      citations: [],
      finalThinkingBlocks: [],
    } satisfies MastraAgentTurnLoopResult,
  });
  await h.send();

  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0][0].tools).toEqual(["search_codex"]);
  const reply = useChatStore.getState().messages.at(-1);
  expect(reply).toMatchObject({ role: "assistant", content: "reply" });
  expect(parseMetadataRecord(reply?.metadata).tool_calls).toEqual([record]);
  expect(h.fallback).not.toHaveBeenCalled();
  expect(legacy.dispatch).not.toHaveBeenCalled();
  expect(legacy.create).not.toHaveBeenCalled();
  expect(legacy.write).not.toHaveBeenCalled();
  const commands = invoke.mock.calls.map(([command]) => command);
  expect(commands).not.toContainEqual(expect.stringMatching(/^agent_/));
});

it("画面の許可一覧にない create_event は Mastra を開始せず旧経路で一度だけ書く", async () => {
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

  expect(chatTurnMastraEngine.mainToolNames).not.toContain("create_event");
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
