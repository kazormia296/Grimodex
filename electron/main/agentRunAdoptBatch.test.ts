import { expect, it } from "vitest";
import { buildAgentRunAdoptBatch } from "./agentRunAdoptBatch.js";

const conversation = [
  {
    executionId: "first",
    text: "",
    thinkingBlocks: [],
    toolUseIds: ["shared", "first-only"],
    results: [],
  },
  {
    executionId: "last",
    text: "",
    thinkingBlocks: [],
    toolUseIds: ["shared", "question", "missing", "duplicate", "empty"],
    results: [],
  },
];

it("応答ごとに台帳の名前を照合し、計数は累積しながら道具名は最後の応答だけ復元する", () => {
  expect(
    buildAgentRunAdoptBatch({ conversation }, [
      { executionId: "first", toolCallId: "shared", name: "ask_user" },
      { executionId: "first", toolCallId: "first-only", name: "get_scene" },
      { executionId: "first", toolCallId: "missing", name: "ask_user" },
      { executionId: "last", toolCallId: "shared", name: "search_events" },
      { executionId: "last", toolCallId: "question", name: "ask_user" },
      { executionId: "last", toolCallId: "duplicate", name: "get_scene" },
      { executionId: "last", toolCallId: "duplicate", name: "get_scene" },
      { executionId: "last", toolCallId: "empty", name: "" },
    ]),
  ).toEqual({
    tools: new Map([
      ["shared", { name: "search_events" }],
      ["question", { name: "ask_user" }],
      ["missing", undefined],
      ["duplicate", undefined],
      ["empty", undefined],
    ]),
    totalCalls: 5,
    userQuestionCalls: 2,
  });
});

it("応答がなければ台帳に行があっても計数はゼロになる", () => {
  expect(
    buildAgentRunAdoptBatch({ conversation: [] }, [
      { executionId: "other", toolCallId: "call", name: "ask_user" },
    ]),
  ).toEqual({ tools: new Map(), totalCalls: 0, userQuestionCalls: 0 });
});

it("空の台帳ではすべての tool_use を通常の計数に含める", () => {
  expect(buildAgentRunAdoptBatch({ conversation }, [])).toEqual({
    tools: new Map(conversation[1].toolUseIds.map((id) => [id, undefined])),
    totalCalls: 7,
    userQuestionCalls: 0,
  });
});
