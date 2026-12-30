import { expect, it, vi } from "vitest";
import type { AgentWireArgs } from "./mastra/agentWire.js";
import { fixture } from "./mastraTurnOwner.stopWrite.testSupport.js";

vi.mock("../shared/chatPageAvailability.js", () => ({ CHAT_PAGES_OPEN: true }));
const name = "show_page";
const native = { resolvedToolProtocol: "native" } as const;
const args = {
  title: "題",
  summary: "概要",
  html: "文".repeat(18000),
  refs: [],
};

it("対象外の提供元にはページの宣言を渡さない", async () => {
  const h = fixture([{ id: "call", name, input: args }]);
  const route = { ...native, provider: "ollama" };
  await expect(
    h.start(route as Parameters<typeof h.start>[0]),
  ).resolves.toMatchObject({ status: "refused" });
  expect(h.sends()).toBe(0);
});

it("Mastra は訂正を一度受け、検査済みページを一枚だけ記録する", async () => {
  const h = fixture(
    [null, args, {}].map((input, i) => ({
      id: `p${i}`,
      name,
      input: input as object,
    })),
  );
  const send = vi.spyOn(h.backend, "sendAgentMessage");
  const start = h.start(native);
  const { requestId, toolCallId, toolName } = await h.question;
  const page = { version: 1, kind: "html", ...args } as const;
  const content = { shown: true, fixes: [] };
  await h.owner.answer(h.context, {
    requestId,
    result: {
      toolCallId,
      name: toolName,
      content,
      page,
      summary: "Page shown.",
      tokensUsed: 1,
    },
  });
  await expect(start).resolves.toMatchObject({
    status: "completed",
    loopResult: {
      toolCallRecords: [
        { name, params: { title: "", kind: "html" } },
        { name, params: { title: "題", kind: "html" }, page },
        { name, resultSummary: expect.stringContaining("Only one") },
      ],
    },
  });
  const messages = (send.mock.calls.at(-1)![0] as AgentWireArgs).messages;
  expect(messages.filter((m) => m.role === "tool_result")).toMatchObject([
    { content: expect.stringContaining("retry once") },
    { content: JSON.stringify(content) },
    { content: expect.stringContaining("Only one") },
  ]);
});
