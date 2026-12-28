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
            providerOptions: { p: { signature: "s" } },
          },
        ],
        toolUses: [{ id: "call-1", name: "search", input: { query: "x" } }],
      },
      {
        role: "tool_result",
        toolUseId: "call-1",
        content: "done",
        isError: false,
      },
    ];
    const result = toSdkMessages(messages);
    expect(result[0]).toEqual(messages[0]);
    expect(result[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "text", text: "working" },
        { type: "tool-call", toolCallId: "call-1", toolName: "search" },
        {
          type: "reasoning",
          text: "brief",
          providerOptions: { p: { signature: "s" } },
        },
        { type: "tool-call", toolCallId: "call-1", toolName: "search" },
      ],
    });
    expect(result[2]).toEqual({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call-1",
          toolName: "search",
          output: { type: "text", value: "done" },
        },
      ],
    });
    expect(result).not.toBe(messages);
    expect(result[1]).not.toBe(messages[1]);
    expect((result[1] as { content: unknown[] }).content[1]).not.toBe(
      (messages[1] as { content: unknown[] }).content[1],
    );
  });

  it("keeps an empty tool name when its call is present", () => {
    expect(
      toSdkMessages([
        {
          role: "assistant",
          content: "",
          toolUses: [{ id: "call-empty", name: "", input: {} }],
        },
        {
          role: "tool_result",
          toolUseId: "call-empty",
          content: "done",
        },
      ]),
    ).toMatchObject([
      { role: "assistant", content: [{ type: "tool-call", toolName: "" }] },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolName: "", output: { value: "done" } },
        ],
      },
    ]);
  });

  it.each([
    { messages: [{ role: "user", content: "x", extra: true }] },
    {
      messages: [
        {
          role: "user",
          content: [{ type: "image", image: "http://127.0.0.1" }],
        },
      ],
    },
    {
      messages: [
        {
          role: "user",
          content: [
            { type: "file", data: "http://127.0.0.1", mediaType: "image/png" },
          ],
        },
      ],
    },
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
    ...[
      { type: "file", data: "http://127.0.0.1", mediaType: "text/plain" },
      { type: "image", image: "http://127.0.0.1" },
      { type: "text", value: "http://127.0.0.1" },
      { type: "error-text", value: "http://127.0.0.1" },
      { type: "json", value: { url: "http://127.0.0.1" } },
      { type: "text", value: "ok" },
    ].map((output) => ({
      messages: [
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "x", toolName: "t", output },
          ],
        },
      ],
    })),
    {
      messages: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "x",
              toolName: "t",
              output: { type: "text", value: "x" },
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
