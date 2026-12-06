import { describe, expect, it, vi } from "vitest";
import {
  isAgentRunResumeResponse,
  parseAgentRunResumeRequest,
} from "./agentRunResumeWire.js";

const scope = {
  projectId: "project",
  chatSessionId: "chat",
  expectedWorkspacePath: "/workspace",
};
const target = { ...scope, runId: "run", expectedVersion: 0 };
const operation = { ...target, operationId: "operation" };
const resume = { ...operation, requestId: "request" };

describe.each([
  ["agent_run_interrupted_status", scope],
  ["agent_run_interrupted_content", target],
  ["agent_run_close_after_preserve", operation],
  ["agent_run_resume", resume],
] as const)("%s の入力", (command, request) => {
  it("必須欄を持つ入力を受け付ける", () => {
    expect(parseAgentRunResumeRequest(command, request)).toEqual(request);
  });

  it("未知の欄や必須欄の欠落を拒む", () => {
    for (const key of ["senderId", "payload", Symbol("extra")]) {
      expect(
        parseAgentRunResumeRequest(command, { ...request, [key]: "extra" }),
      ).toBeUndefined();
    }
    for (const key of Object.keys(request)) {
      const missing: Record<string, unknown> = { ...request };
      delete missing[key];
      expect(parseAgentRunResumeRequest(command, missing)).toBeUndefined();
    }
  });

  it("アクセサーや継承から値を読まない", () => {
    const get = vi.fn(() => request.projectId);
    const accessor = Object.defineProperty({ ...request }, "projectId", {
      get,
    });
    expect(parseAgentRunResumeRequest(command, accessor)).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(
      parseAgentRunResumeRequest(command, Object.create(request)),
    ).toBeUndefined();
  });

  it("文字列の型・空白・長さと版番号の範囲を検証する", () => {
    for (const [key, field] of Object.entries(request)) {
      // `agent_run_notify` と同じく、作業場所の path だけ上限が長い。
      const limit = key === "expectedWorkspacePath" ? 16_384 : 512;
      const invalid =
        typeof field === "string"
          ? [null, 1, "", " ", " a", "a ", "x".repeat(limit + 1)]
          : [-1, 0.5, "0", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
      for (const value of invalid) {
        expect(
          parseAgentRunResumeRequest(command, { ...request, [key]: value }),
        ).toBeUndefined();
      }
      const boundary =
        typeof field === "string" ? "x".repeat(limit) : Number.MAX_SAFE_INTEGER;
      expect(
        parseAgentRunResumeRequest(command, { ...request, [key]: boundary }),
      ).toEqual({ ...request, [key]: boundary });
    }
  });
});

it.each(["provider", "model", "endpointId"])(
  "再開に限り送信先の申告 %s を受け付ける",
  (key) => {
    const parse = (value: unknown) =>
      parseAgentRunResumeRequest("agent_run_resume", {
        ...resume,
        [key]: value,
      });
    expect(parse(undefined)).toEqual(resume);
    expect(parse(null)).toEqual({ ...resume, [key]: null });
    expect(parse("x".repeat(512))).toEqual({
      ...resume,
      [key]: "x".repeat(512),
    });
    for (const value of [1, {}, "", " x", "x".repeat(513)]) {
      expect(parse(value)).toBeUndefined();
    }
    expect(
      parseAgentRunResumeRequest("agent_run_close_after_preserve", {
        ...operation,
        [key]: null,
      }),
    ).toBeUndefined();
  },
);

it("読み取りの operationId と再開以外の requestId を拒む", () => {
  expect(
    parseAgentRunResumeRequest("agent_run_interrupted_status", {
      ...scope,
      operationId: "operation",
    }),
  ).toBeUndefined();
  expect(
    parseAgentRunResumeRequest("agent_run_interrupted_content", operation),
  ).toBeUndefined();
  expect(
    parseAgentRunResumeRequest("agent_run_close_after_preserve", resume),
  ).toBeUndefined();
});

it("再開の入力では resumeKind を拒む", () => {
  expect(
    parseAgentRunResumeRequest("agent_run_resume", {
      ...resume,
      resumeKind: "batch_resume",
    }),
  ).toBeUndefined();
});

describe("中断状態の resumeKind", () => {
  const status = {
    status: "found",
    runId: "run",
    version: 0,
    runStatus: "interrupted",
    phase: "resumable",
    waitingFor: null,
    resumable: true,
    contentAvailable: true,
    savedPendingDiscard: false,
    userMessageComplete: false,
    reason: null,
  };
  const notResumable = { phase: "not_resumable", resumable: false };

  it.each([
    ["応答前", { resumeKind: "before_response" }, true],
    [
      "応答前・承認待ち",
      { resumeKind: "before_response", waitingFor: "approval" },
      false,
    ],
    [
      "応答前・本文なし",
      { resumeKind: "before_response", contentAvailable: false },
      false,
    ],
    ["バッチ再開", { resumeKind: "batch_resume" }, true],
    [
      "バッチ再開・承認待ち",
      { resumeKind: "batch_resume", waitingFor: "approval" },
      true,
    ],
    [
      "バッチ再開・質問待ち",
      { resumeKind: "batch_resume", waitingFor: "user_question" },
      false,
    ],
    [
      "バッチ再開・本文なし",
      { resumeKind: "batch_resume", contentAvailable: false },
      false,
    ],
    ["再開不可", { ...notResumable, resumeKind: null }, true],
    [
      "再開不可・承認待ち",
      { ...notResumable, resumeKind: null, waitingFor: "approval" },
      true,
    ],
    [
      "再開不可・質問待ち",
      { ...notResumable, resumeKind: null, waitingFor: "user_question" },
      true,
    ],
    [
      "再開不可・応答前",
      { ...notResumable, resumeKind: "before_response" },
      false,
    ],
    [
      "再開不可・バッチ再開",
      { ...notResumable, resumeKind: "batch_resume" },
      false,
    ],
    ["再開可能なのに null", { resumeKind: null }, false],
    [
      "resumable と phase が不一致",
      { resumable: false, resumeKind: "before_response" },
      false,
    ],
    ["resumeKind が欠落", {}, false],
    ["resumeKind が未知の語", { resumeKind: "unknown" }, false],
  ] as const)("%s", (_name, fields, accepted) => {
    expect(
      isAgentRunResumeResponse("agent_run_interrupted_status", {
        ...status,
        ...fields,
      }),
    ).toBe(accepted);
  });
});

it("履歴切断の対象 ID は close に限って省略または有効な文字列を受け付ける", () => {
  const command = "agent_run_close_after_preserve";
  const input = { ...operation, historyCutMessageId: "x".repeat(512) };
  expect(parseAgentRunResumeRequest(command, operation)).toEqual(operation);
  expect(parseAgentRunResumeRequest(command, input)).toEqual(input);
  for (const historyCutMessageId of [
    null,
    undefined,
    1,
    {},
    "",
    " id",
    "id ",
    "x".repeat(513),
  ]) {
    expect(
      parseAgentRunResumeRequest(command, {
        ...operation,
        historyCutMessageId,
      }),
    ).toBeUndefined();
  }
  const get = vi.fn(() => "cut");
  expect(
    parseAgentRunResumeRequest(
      command,
      Object.defineProperty({ ...operation }, "historyCutMessageId", { get }),
    ),
  ).toBeUndefined();
  expect(get).not.toHaveBeenCalled();
  expect(
    parseAgentRunResumeRequest(command, {
      ...input,
      originUserCreatedAt: "時刻",
    }),
  ).toBeUndefined();
  for (const [other, request] of [
    ["agent_run_interrupted_status", scope],
    ["agent_run_interrupted_content", target],
    ["agent_run_resume", resume],
  ] as const) {
    expect(
      parseAgentRunResumeRequest(other, {
        ...request,
        historyCutMessageId: "cut",
      }),
    ).toBeUndefined();
  }
});

it("再開応答には閉じた理由語と、起点・turn の引数だけを許す", () => {
  const valid = (value: unknown) =>
    isAgentRunResumeResponse("agent_run_resume", value);
  for (const status of ["conflict", "unavailable", "not_resumable"]) {
    expect(valid({ status })).toBe(true);
    expect(valid({ status, detail: "本文" })).toBe(false);
  }
  expect(valid({ status: "blocked", reason: "endpoint_changed" })).toBe(true);
  expect(valid({ status: "blocked", reason: "内部の URL" })).toBe(false);
  expect(valid({ status: "blocked", reason: "ai_policy", key: "秘密" })).toBe(
    false,
  );
  const ref = { id: "message", createdAt: "2026-12-04T00:00:00.000Z" };
  const bundle = {
    userMessage: { ...ref, content: "作者の依頼", mentionedSceneIds: [] },
    assistantMessage: ref,
    turn: {
      activeSceneId: null,
      effectiveSceneId: null,
      mentionedSceneIds: [],
      mentionedCodexIds: [],
      commandInstruction: null,
    },
  };
  const claimed = { status: "claimed", runId: "run", version: 2, bundle };
  expect(valid(claimed)).toBe(true);
  expect(valid({ ...claimed, version: -1 })).toBe(false);
  expect(valid({ ...claimed, bundle: { ...bundle, capability: "権限" } })).toBe(
    false,
  );
  expect(
    valid({
      ...claimed,
      bundle: { ...bundle, assistantMessage: { ...ref, content: "本文" } },
    }),
  ).toBe(false);
  expect(
    valid({
      ...claimed,
      bundle: { ...bundle, turn: { ...bundle.turn, endpoint: "内部の URL" } },
    }),
  ).toBe(false);
});
