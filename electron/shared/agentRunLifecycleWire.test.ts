import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  AGENT_RUN_NOTIFY_COMMAND,
  AGENT_RUN_USER_MESSAGE_MAX_BYTES,
  parseAgentRunNotifyRequest,
  type AgentRunNotifyRequest,
  type AgentRunNotifyResponse,
} from "./agentRunLifecycleWire.js";

const scope = {
  operationId: "turn-1",
  projectId: "project-1",
  expectedWorkspacePath: "/workspace/story",
};
const start = {
  ...scope,
  event: "start",
  chatSessionId: "chat-1",
  userMessageId: "user-1",
  assistantMessageId: "assistant-1",
} as const;
const finalizing = {
  ...scope,
  event: "finalizing",
  assistantMessageId: start.assistantMessageId,
  word: "author_stop",
} as const;
const finalized = { ...scope, event: "finalized" } as const;
const closed = { ...scope, event: "closed", word: "window_close" } as const;
const requests = [
  start,
  finalizing,
  finalized,
  closed,
] satisfies AgentRunNotifyRequest[];
const savingWords = [
  "completed",
  "limit_calls",
  "limit_questions",
  "limit_tokens",
  "output_truncated",
  "author_stop",
] as const;
const otherWords = [
  "context_window_exceeded",
  "provider_error",
  "record_failed",
  "timeout",
  "project_switch",
  "workspace_switch",
  "window_close",
] as const;

it("keeps finalizing and closed words distinct in the request type", () => {
  expectTypeOf<
    Extract<AgentRunNotifyRequest, { event: "finalizing" }>["word"]
  >().toEqualTypeOf<(typeof savingWords)[number]>();
  expectTypeOf<
    Extract<AgentRunNotifyRequest, { event: "closed" }>["word"]
  >().toEqualTypeOf<
    (typeof savingWords)[number] | (typeof otherWords)[number]
  >();
});

describe("agent_run_notify request", () => {
  it("uses the internal command name", () => {
    expect(AGENT_RUN_NOTIFY_COMMAND).toBe("agent_run_notify");
  });

  it.each(requests)("accepts exactly the fields for $event", (request) => {
    expect(parseAgentRunNotifyRequest(request)).toEqual({
      ok: true,
      value: request,
    });
    for (const [missingKey] of Object.entries(request)) {
      const incomplete = Object.fromEntries(
        Object.entries(request).filter(([key]) => key !== missingKey),
      );
      expect(parseAgentRunNotifyRequest(incomplete), missingKey).toEqual({
        ok: false,
      });
    }
    expect(parseAgentRunNotifyRequest({ ...request, extra: "value" })).toEqual({
      ok: false,
    });
  });

  it("returns only validated own fields in a fresh object", () => {
    try {
      Object.defineProperties(Object.prototype, {
        model: { value: "inherited-model", configurable: true },
        senderId: { value: 1, configurable: true },
      });
      for (const request of requests) {
        const result = parseAgentRunNotifyRequest(request);
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        expect(result.value).not.toBe(request);
        expect(Reflect.ownKeys(result.value).sort()).toEqual(
          Reflect.ownKeys(request).sort(),
        );
        expect("model" in result.value).toBe(false);
        expect("senderId" in result.value).toBe(false);
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, "model");
      Reflect.deleteProperty(Object.prototype, "senderId");
    }
  });

  it.each([
    {
      provider: "openai-compatible",
      model: "model-1",
      endpointId: "endpoint-1",
    },
    { provider: null, model: null, endpointId: null },
    { model: undefined },
  ])("accepts send_agent_message overrides only on start (%j)", (overrides) => {
    const request = { ...start, ...overrides };
    const result = parseAgentRunNotifyRequest(request);
    expect(result).toEqual({
      ok: true,
      value: request,
    });
    if (result.ok && overrides.model === undefined) {
      expect(Object.hasOwn(result.value, "model")).toBe(false);
    }
    for (const other of [finalizing, finalized, closed]) {
      expect(parseAgentRunNotifyRequest({ ...other, ...overrides })).toEqual({
        ok: false,
      });
    }
  });

  it.each([
    "operationId",
    "projectId",
    "expectedWorkspacePath",
    "chatSessionId",
    "userMessageId",
    "assistantMessageId",
    "provider",
    "model",
    "endpointId",
  ])("requires exact bounded strings for %s", (key) => {
    const limit = key === "expectedWorkspacePath" ? 16_384 : 512;
    expect(
      parseAgentRunNotifyRequest({ ...start, [key]: "x".repeat(limit) }).ok,
    ).toBe(true);
    for (const value of [
      "",
      " ",
      " x",
      "x ",
      "x".repeat(limit + 1),
      0,
      {},
      [],
    ]) {
      expect(parseAgentRunNotifyRequest({ ...start, [key]: value })).toEqual({
        ok: false,
      });
    }
  });

  it.each([
    "senderId",
    "runId",
    "version",
    "callerIdentity",
    "authoritySessionId",
    "route",
    "supersede",
    "replace",
    "replaceRunId",
    "replaceExisting",
    "status",
    "terminalReason",
    "interruptReason",
  ])("refuses renderer-supplied %s for every event", (key) => {
    for (const request of requests) {
      expect(
        parseAgentRunNotifyRequest({ ...request, [key]: undefined }),
      ).toEqual({ ok: false });
    }
  });

  it.each(savingWords)("accepts %s for finalizing and closed", (word) => {
    for (const request of [
      { ...finalizing, word },
      { ...closed, word },
    ]) {
      expect(parseAgentRunNotifyRequest(request)).toEqual({
        ok: true,
        value: request,
      });
    }
  });

  it.each(otherWords)("accepts %s only for closed", (word) => {
    expect(parseAgentRunNotifyRequest({ ...finalizing, word })).toEqual({
      ok: false,
    });
    const request = { ...closed, word };
    expect(parseAgentRunNotifyRequest(request)).toEqual({
      ok: true,
      value: request,
    });
  });

  it("rejects unknown or ill-typed events and words", () => {
    for (const value of [
      "unknown",
      "constructor",
      "__proto__",
      "",
      " completed",
      null,
      0,
    ]) {
      expect(
        parseAgentRunNotifyRequest({ ...finalized, event: value }),
      ).toEqual({ ok: false });
      for (const request of [finalizing, closed]) {
        expect(parseAgentRunNotifyRequest({ ...request, word: value })).toEqual(
          { ok: false },
        );
      }
    }
  });

  it("rejects non-records, inherited fields, and hidden extra fields", () => {
    for (const value of [
      undefined,
      null,
      false,
      "start",
      0,
      [],
      Object.create(start),
    ]) {
      expect(parseAgentRunNotifyRequest(value)).toEqual({ ok: false });
    }
    const inheritedId = Object.assign(Object.create(scope), {
      event: "finalized",
    });
    expect(parseAgentRunNotifyRequest(inheritedId)).toEqual({ ok: false });
    const hidden = Object.defineProperty({ ...start }, "senderId", {
      value: 1,
    });
    expect(parseAgentRunNotifyRequest(hidden)).toEqual({ ok: false });
    expect(
      parseAgentRunNotifyRequest({ ...start, [Symbol("extra")]: 1 }),
    ).toEqual({ ok: false });
  });

  it.each(["event", "operationId", "model"])(
    "rejects accessors for %s without reading them",
    (key) => {
      const request = Object.defineProperty({ ...start }, key, {
        get() {
          throw new Error("The parser read an accessor");
        },
      });
      expect(parseAgentRunNotifyRequest(request)).toEqual({ ok: false });
    },
  );
});

it("exposes exactly the six response statuses and no other fields", () => {
  expectTypeOf<AgentRunNotifyResponse>().toEqualTypeOf<{
    status:
      | "recorded"
      | "not_recording"
      | "unrecorded"
      | "interrupted"
      | "invalid"
      | "refused";
  }>();
});

describe("start の作者本文", () => {
  it("UTF-8 で 256 KiB ちょうどを受け付け、1 byte 超過を拒む", () => {
    const limit = 256 * 1024;
    expect(AGENT_RUN_USER_MESSAGE_MAX_BYTES).toBe(limit);
    for (const userMessage of [
      "a".repeat(limit),
      "𠮷".repeat(limit / 4),
      "  本文\n",
    ]) {
      expect(parseAgentRunNotifyRequest({ ...start, userMessage })).toEqual({
        ok: true,
        value: { ...start, userMessage },
      });
    }
    for (const userMessage of [
      "a".repeat(limit + 1),
      "𠮷".repeat(limit / 4) + "a",
    ]) {
      expect(parseAgentRunNotifyRequest({ ...start, userMessage })).toEqual({
        ok: false,
      });
    }
  });

  it("文字数の超過は UTF-8 に符号化する前に拒む", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(
        parseAgentRunNotifyRequest({
          ...start,
          userMessage: "a".repeat(AGENT_RUN_USER_MESSAGE_MAX_BYTES + 1),
        }),
      ).toEqual({ ok: false });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it("省略を許し、空文字・文字列以外・start 以外の本文を拒む", () => {
    expect(
      parseAgentRunNotifyRequest({ ...start, userMessage: undefined }),
    ).toEqual({
      ok: true,
      value: start,
    });
    for (const userMessage of ["", null, 1, {}]) {
      expect(parseAgentRunNotifyRequest({ ...start, userMessage })).toEqual({
        ok: false,
      });
    }
    expect(
      parseAgentRunNotifyRequest({ ...closed, userMessage: "本文" }),
    ).toEqual({ ok: false });
  });
});
