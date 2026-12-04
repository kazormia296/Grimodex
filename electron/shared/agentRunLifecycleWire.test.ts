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
  "abandoned",
] as const;

it("要求型で finalizing と closed の語を区別する", () => {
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

  it.each(otherWords)("%s を closed 専用の語として受け付ける", (word) => {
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

const w0 = {
  userCreatedAt: "2026-12-03T03:00:00.000Z",
  assistantCreatedAt: "2026-12-03T03:00:00.001Z",
  turn: {
    activeSceneId: "scene",
    effectiveSceneId: null,
    mentionedSceneIds: ["scene-2"],
    mentionedCodexIds: ["codex"],
    commandInstruction: "  指示\n",
  },
  limits: { tokenBudget: 10_000_000, maxToolCalls: 512, maxUserQuestions: 64 },
};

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
] as const)("start の %s は単独サロゲートを拒み、絵文字を保つ", (field) => {
  for (const invalid of ["a\uD800b", "a\uDC00b"]) {
    expect(
      parseAgentRunNotifyRequest({ ...start, w0, [field]: invalid }),
    ).toEqual({ ok: false });
  }
  const request = { ...start, w0, [field]: "a😀b" };
  expect(parseAgentRunNotifyRequest(request)).toEqual({
    ok: true,
    value: request,
  });
});

it("開始以外の ID と workspace パスは従来どおり受け付ける", () => {
  const request = {
    ...finalizing,
    operationId: "turn-\uD800",
    projectId: "project-\uDC00",
    expectedWorkspacePath: "/workspace/\uD800",
    assistantMessageId: "assistant-\uDC00",
  };
  expect(parseAgentRunNotifyRequest(request)).toEqual({
    ok: true,
    value: request,
  });
});

describe("start の w0", () => {
  it("前後の空白と配列順を保ち、開始以外では w0 を拒む", () => {
    const request = { ...start, w0 };
    const result = parseAgentRunNotifyRequest(request);
    expect(result).toEqual({ ok: true, value: request });
    if (result.ok && result.value.event === "start") {
      expect(result.value.w0?.turn.mentionedSceneIds).not.toBe(
        w0.turn.mentionedSceneIds,
      );
    }
    for (const event of [finalizing, finalized, closed]) {
      expect(parseAgentRunNotifyRequest({ ...event, w0 })).toEqual({
        ok: false,
      });
    }
  });

  it.each(["userCreatedAt", "assistantCreatedAt"] as const)(
    "%s は正規の UTC ISO 日時だけを受け付ける",
    (field) => {
      for (const invalid of [
        "2026-12-03",
        "2026-12-03T03:00:00Z",
        "2026-12-03T12:00:00.000+09:00",
        "2026-02-30T03:00:00.000Z",
        "2026-12-03T03:00:00.00\uD800Z",
        "2026-12-03T03:00:00.00\uDC00Z",
        "日時",
        0,
      ]) {
        expect(
          parseAgentRunNotifyRequest({
            ...start,
            w0: { ...w0, [field]: invalid },
          }),
        ).toEqual({ ok: false });
      }
      expect(
        parseAgentRunNotifyRequest({
          ...start,
          w0: {
            ...w0,
            [field]: "+010000-01-01T00:00:00.000Z",
          },
        }).ok,
      ).toBe(true);
    },
  );

  it.each([
    "activeSceneId",
    "effectiveSceneId",
    "mentionedSceneIds",
    "mentionedCodexIds",
  ] as const)("%s の ID は長さ・空白・サロゲートを検証する", (field) => {
    const parse = (id: unknown) =>
      parseAgentRunNotifyRequest({
        ...start,
        w0: {
          ...w0,
          turn: {
            ...w0.turn,
            [field]: field.startsWith("mentioned") ? [id] : id,
          },
        },
      });
    expect(parse("x".repeat(512)).ok).toBe(true);
    expect(parse("a😀b").ok).toBe(true);
    for (const invalid of [
      "",
      " x",
      "x ",
      "x".repeat(513),
      "a\uD800b",
      "a\uDC00b",
      1,
    ]) {
      expect(parse(invalid)).toEqual({ ok: false });
    }
  });

  it.each(["mentionedSceneIds", "mentionedCodexIds"] as const)(
    "%s は余分な own property の無い密な配列で 256 件まで",
    (field) => {
      const parse = (ids: unknown) =>
        parseAgentRunNotifyRequest({
          ...start,
          w0: {
            ...w0,
            turn: { ...w0.turn, [field]: ids },
          },
        });
      expect(parse([]).ok).toBe(true);
      expect(parse(Array(256).fill("id")).ok).toBe(true);
      const getter = vi.fn(() => "id");
      for (const invalid of [
        null,
        "id",
        [null],
        Array(257).fill("id"),
        Array(1),
        Object.setPrototypeOf(
          Array(1),
          Object.assign(Object.create(Array.prototype), { 0: "id" }),
        ),
        Object.assign(["id"], { extra: true }),
        Object.assign(["id"], { [Symbol("extra")]: true }),
        Object.defineProperty(["id"], "hidden", { value: true }),
        Object.defineProperty(["id"], "0", { get: getter }),
      ]) {
        expect(parse(invalid)).toEqual({ ok: false });
      }
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it("commandInstruction は UTF-8 で 64 KiB まで受け付ける", () => {
    const parse = (commandInstruction: unknown) =>
      parseAgentRunNotifyRequest({
        ...start,
        w0: { ...w0, turn: { ...w0.turn, commandInstruction } },
      });
    const boundary = "𠮷".repeat(16 * 1024);
    for (const value of [null, "", boundary, "a".repeat(64 * 1024)]) {
      expect(parse(value).ok).toBe(true);
    }
    for (const invalid of [
      boundary + "a",
      0,
      {},
      undefined,
      "\uD800",
      "a\uDC00",
    ]) {
      expect(parse(invalid)).toEqual({ ok: false });
    }
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(parse("a".repeat(64 * 1024 + 1))).toEqual({ ok: false });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it.each(["\uD800", "a\uDC00"])(
    "単独サロゲートを含む本文を拒む（%#）",
    (userMessage) => {
      expect(parseAgentRunNotifyRequest({ ...start, userMessage, w0 })).toEqual(
        { ok: false },
      );
      expect(parseAgentRunNotifyRequest({ ...start, userMessage })).toEqual({
        ok: false,
      });
    },
  );

  it.each(Object.entries(w0.limits))(
    "%s は正の safe integer で暫定上限まで",
    (field, max) => {
      const parse = (limit: unknown) =>
        parseAgentRunNotifyRequest({
          ...start,
          w0: { ...w0, limits: { ...w0.limits, [field]: limit } },
        });
      expect(parse(1).ok).toBe(true);
      expect(parse(max).ok).toBe(true);
      for (const invalid of [
        max + 1,
        0,
        -1,
        1.5,
        Infinity,
        NaN,
        Number.MAX_SAFE_INTEGER + 1,
        "1",
        null,
      ]) {
        expect(parse(invalid)).toEqual({ ok: false });
      }
    },
  );

  it.each(["w0", "turn", "limits"] as const)(
    "%s の欠落・余分な key・symbol・accessor・継承値を拒む",
    (layer) => {
      const fields = layer === "w0" ? w0 : w0[layer];
      const parse = (value: unknown) =>
        parseAgentRunNotifyRequest({
          ...start,
          w0: layer === "w0" ? value : { ...w0, [layer]: value },
        });
      const getter = vi.fn();
      for (const key of Object.keys(fields)) {
        const partial: Record<string, unknown> = { ...fields };
        const field = partial[key];
        delete partial[key];
        for (const invalid of [
          partial,
          Object.assign(Object.create({ [key]: field }), partial),
          Object.defineProperty({ ...partial }, key, { get: getter }),
        ]) {
          expect(parse(invalid)).toEqual({ ok: false });
        }
      }
      for (const invalid of [
        null,
        [],
        { ...fields, extra: true },
        { ...fields, [Symbol("extra")]: true },
        Object.defineProperty({ ...fields }, "hidden", { value: true }),
      ]) {
        expect(parse(invalid)).toEqual({ ok: false });
      }
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it("w0 自体の getter を呼び出さない", () => {
    const get = vi.fn(() => w0);
    expect(
      parseAgentRunNotifyRequest(
        Object.defineProperty({ ...start }, "w0", { get }),
      ),
    ).toEqual({ ok: false });
    expect(get).not.toHaveBeenCalled();
  });

  it("エスケープ込みの start 全体を UTF-8 JSON で 1 MiB まで受け付ける", () => {
    const ids = Array<string>(256).fill("\u0000".repeat(256));
    const request = {
      ...start,
      userMessage: "",
      w0: {
        ...w0,
        turn: { ...w0.turn, mentionedSceneIds: ids, mentionedCodexIds: ids },
      },
    };
    const emptyBytes = Buffer.byteLength(JSON.stringify(request), "utf8");
    request.userMessage = "é" + "a".repeat(1024 * 1024 - emptyBytes - 2);
    expect(Buffer.byteLength(JSON.stringify(request), "utf8")).toBe(
      1024 * 1024,
    );
    expect(parseAgentRunNotifyRequest(request).ok).toBe(true);
    expect(
      parseAgentRunNotifyRequest({
        ...request,
        userMessage: request.userMessage + "a",
      }),
    ).toEqual({ ok: false });
  });
});

it("resume_ack は既存の照合欄だけを受け付け、本文や語を拒む", () => {
  const ack = { ...scope, event: "resume_ack" };
  expect(parseAgentRunNotifyRequest(ack)).toEqual({ ok: true, value: ack });
  for (const extra of [
    { userMessage: "本文" },
    { w0: {} },
    { word: "completed" },
    { runId: "run" },
  ])
    expect(parseAgentRunNotifyRequest({ ...ack, ...extra })).toEqual({
      ok: false,
    });
});
