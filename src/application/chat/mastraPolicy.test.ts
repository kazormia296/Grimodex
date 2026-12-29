import { expect, it, vi } from "vitest";
import { snapshotAgentTools } from "@/features/chat/agent/toolDefinitions";
import * as chatApi from "@/features/chat/chatApi";
import { useChatStore } from "@/features/chat/chatStore";
import { chatTurnMastraEngine } from "./chatTurnMastraEngine";
import {
  damaged,
  denial,
  notice,
  prepare,
  start,
  valid,
} from "./mastraPolicy.testSupport";

vi.mock("@/lib/mastraAgentTurn", () => ({ startMastraAgentTurn: start }));

it.each([valid, damaged])(
  "製品設定では要約と方針の読みを決まった回数だけ行う: %s",
  async (policy) => {
    const h = prepare(policy);
    await h.send();
    expect(start).toHaveBeenCalledOnce();
    expect(h.summarize).toHaveBeenCalledOnce();
    expect(h.classify).toHaveBeenCalledTimes(20);
    expect(h.fallback).not.toHaveBeenCalled();
  },
);

it("本体だけが有効なときも本体の停止理由を表示する", async () => {
  const h = prepare(damaged);
  start.mockRejectedValue(denial);
  await h.send();
  expect(start).toHaveBeenCalledOnce();
  expect(h.summarize).toHaveBeenCalledOnce();
  expect(h.toastError).toHaveBeenCalledWith(notice);
  expect(h.fallback).not.toHaveBeenCalled();
});

it("門が閉じていると本文提案は Mastra を開始せず旧経路で扱う", async () => {
  const h = prepare(valid);
  useChatStore.setState({
    sessionAgentToolsSnapshot: snapshotAgentTools().filter(
      ({ name }) => name === "propose_scene_body",
    ),
  });
  await h.send();
  expect(h.attempt).toHaveReturnedWith(null);
  expect(start).not.toHaveBeenCalled();
  expect(h.fallback).toHaveBeenCalledOnce();
});

it("製品の道具には Mastra で扱わないものがある", () => {
  const allowed = new Set<string>(chatTurnMastraEngine.mainToolNames);
  expect(snapshotAgentTools().some((tool) => !allowed.has(tool.name))).toBe(
    true,
  );
});

it.each([valid, null, damaged])(
  "製品の道具全件では Mastra を使わず、runAgentLoop で返答する: %s",
  async (policy) => {
    const h = prepare(policy, "all");
    await h.send();
    expect(h.attempt).toHaveBeenCalledOnce();
    expect(h.attempt.mock.calls[0]![0].tools).toEqual(snapshotAgentTools());
    expect(h.attempt).toHaveReturnedWith(null);
    expect(start).not.toHaveBeenCalled();
    expect(h.getProject).toHaveBeenCalledTimes(1);
    expect(h.classify).toHaveBeenCalledTimes(18);
    expect(h.summarize).toHaveBeenCalledOnce();
    expect(h.fallback).toHaveBeenCalledOnce();
  },
);

it("Agent オフのときは通常の要約と送信を行う", async () => {
  const h = prepare(damaged, "plain");
  const stream = vi
    .spyOn(chatApi, "sendChatMessageStream")
    .mockImplementation(async (_, __, callbacks) => {
      callbacks.onDone({ stopReason: "end_turn" });
      return () => {};
    });
  await h.send();
  expect(h.attempt).not.toHaveBeenCalled();
  expect(h.summarize).toHaveBeenCalledOnce();
  expect(stream).toHaveBeenCalledOnce();
  expect(h.accepted).toHaveBeenCalledOnce();
});
