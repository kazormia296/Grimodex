import { expect, it, vi } from "vitest";
import { TOOL_INPUT_NOT_OBJECT_MESSAGE } from "../shared/agentToolFailure.js";
import { approvalFixture } from "./mastraApproval.testSupport.js";
import { fixture, writes } from "./mastraTurnOwner.stopWrite.testSupport.js";

const malformed = [
  ["配列", ["title"]],
  ["文字列", "title"],
  ["数", 3],
  ["null", null],
] as const;
const refusal = (toolUseId: string) => ({
  role: "tool_result",
  toolUseId,
  isError: true,
  content: `Error: ${TOOL_INPUT_NOT_OBJECT_MESSAGE}`,
});

it.each(malformed)(
  "引数が object でない書込み（%s）は実行せず、同じ応答の正しい書込みは実行して、会話を続ける",
  async (_, input) => {
    const h = fixture([[{ ...writes[0]!, id: "bad", input }, writes[1]!]]);
    const send = vi.spyOn(h.backend, "sendAgentMessage");
    const result = await h.run();
    expect(result.stoppedReason).toBe("completed");
    expect(h.writer).toHaveBeenCalledOnce();
    expect(h.bindWriteCapability).toHaveBeenCalledOnce();
    expect(
      result.toolCallRecords.map(({ params, resultSummary }) => ({
        params,
        resultSummary,
      })),
    ).toEqual([
      { params: {}, resultSummary: TOOL_INPUT_NOT_OBJECT_MESSAGE },
      {
        params: writes[1]!.input,
        resultSummary: "create_foreshadow completed",
      },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    const { messages } = send.mock.calls[1]![0] as {
      messages: { role: string; toolUses?: object[]; toolUseId?: string }[];
    };
    expect(messages.find(({ toolUses }) => toolUses)?.toolUses).toEqual([
      { id: "bad", name: "create_foreshadow", input: {} },
      writes[1],
    ]);
    expect(messages.filter(({ role }) => role === "tool_result")).toEqual([
      refusal("bad"),
      expect.objectContaining({ toolUseId: writes[1]!.id, isError: false }),
    ]);
  },
);

it("object でない引数を送り続けても、断った回を数えて道具の上限で終わる", async () => {
  const h = fixture(
    Array.from({ length: 12 }, (_, i) => ({
      ...writes[0]!,
      id: `bad-${i}`,
      input: "title",
    })),
  );
  const result = await h.run();
  expect(result.stoppedReason).toBe("limit_calls");
  expect(result.toolCallRecords).toHaveLength(10);
  expect(h.writer).not.toHaveBeenCalled();
  expect(h.bindWriteCapability).not.toHaveBeenCalled();
});

const good = writes[0]!;
const bad = { ...good, input: "title" };
const refused = { params: {}, resultSummary: TOOL_INPUT_NOT_OBJECT_MESSAGE };
const written = {
  params: good.input,
  resultSummary: "create_foreshadow completed",
};
it.each([
  ["断る → 実行する", [bad, good], [refused, written]],
  ["実行する → 断る", [good, bad], [written, refused]],
])(
  "同じ ID が次の応答で使い回されても、その応答の引数で決める：%s",
  async (_, calls, expected) => {
    const h = fixture(calls);
    const result = await h.run();
    expect(h.writer).toHaveBeenCalledOnce();
    expect(result.toolCallRecords).toMatchObject(expected);
  },
);

it.each([
  ["断る物が先", [bad, good]],
  ["断る物が後", [good, bad]],
])("同じ応答で ID が重なる時は、どちらも実行しない：%s", async (_, calls) => {
  const h = fixture([calls]);
  const result = await h.run();
  expect(result.stoppedReason).toBe("completed");
  expect(h.writer).not.toHaveBeenCalled();
  expect(h.bindWriteCapability).not.toHaveBeenCalled();
});

it("引数が object でない呼出しでは、承認の用意も札の表示もしない", async () => {
  const { approval } = approvalFixture(false);
  const held = vi.spyOn(approval.runs, "holdForMain");
  const resolveRun = vi.spyOn(approval.recorder, "resolveRun");
  const h = fixture(
    [{ id: "call", name: "apply_ai_tree_plan", input: "plan" }],
    "",
    { approval },
  );
  const send = vi.spyOn(h.backend, "sendAgentMessage");
  const result = await h.run();
  expect(result.stoppedReason).toBe("completed");
  expect(resolveRun).not.toHaveBeenCalled();
  expect(held).not.toHaveBeenCalled();
  expect(approval.recorder.openApproval).not.toHaveBeenCalled();
  expect(send.mock.calls.at(-1)![0]).toMatchObject({
    messages: expect.arrayContaining([refusal("call")]),
  });
});

it.each([
  ["応答が無い", null],
  ["並びが配列でない", { blocks: "text", stopReason: "end_turn" }],
  [
    "並びに空の要素と書込みがある",
    { blocks: [null, { type: "tool_use", ...good }], stopReason: "tool_use" },
  ],
])(
  "応答の形が違う回は、許可の発行も書込みもせず、形の違いとして監査に残す：%s",
  async (_, response) => {
    const h = fixture([good]);
    vi.spyOn(h.backend, "sendAgentMessage").mockResolvedValue(
      JSON.stringify(response),
    );
    const append = vi.spyOn(h.backend, "aiAuditAppendBatch");
    await expect(h.run()).rejects.toThrow();
    const rows = JSON.stringify(append.mock.calls);
    expect(rows).toContain("execution.failed");
    expect(rows).toContain('"agentErrorKind":"invalid-response"');
    expect(h.issueWriteCapabilities).not.toHaveBeenCalled();
    expect(h.bindWriteCapability).not.toHaveBeenCalled();
    expect(h.writer).not.toHaveBeenCalled();
  },
);
