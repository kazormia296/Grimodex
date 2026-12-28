import { describe, expect, it } from "vitest";
import { toSdkMessages } from "./toSdkMessages.js";

describe("toSdkMessages", () => {
  it("clones permitted text and tool history into SDK messages", () => {
    const messages = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "working" },
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "search",
            input: { query: "x" },
          },
          {
            type: "reasoning",
            text: "brief",
            providerMetadata: { p: { signature: "s" } },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "search",
            output: { type: "json", value: { ok: true } },
          },
        ],
      },
    ];
    const result = toSdkMessages(messages);
    expect(result).toEqual(messages);
    expect(result).not.toBe(messages);
    expect(result[1]).not.toBe(messages[1]);
    expect((result[1] as { content: unknown[] }).content[1]).not.toBe(
      (messages[1] as { content: unknown[] }).content[1],
    );
  });

  it.each([
    { messages: [{ role: "user", content: "x", extra: true }] },
    {
      messages: [
        {
          role: "assistant",
          content: [{ type: "file", url: "http://127.0.0.1" }],
        },
      ],
    },
    {
      messages: [
        {
          role: "assistant",
          content: [{ type: "image", image: "http://127.0.0.1" }],
        },
      ],
    },
    {
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: "x", url: "http://127.0.0.1" }],
        },
      ],
    },
    {
      messages: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "x",
              toolName: "t",
              output: "x",
              extra: true,
            },
          ],
        },
      ],
    },
    { messages: [{ role: "other", content: "x" }] },
  ])("refuses unapproved message data", ({ messages }) => {
    expect(() => toSdkMessages(messages)).toThrow("MASTRA_SDK_MESSAGE_INVALID");
  });
});
