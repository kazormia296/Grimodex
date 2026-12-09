import { describe, expect, it, vi } from "vitest";
import { parseAgentRunCheckpointRequest } from "./agentRunCheckpointWire.js";
import { AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES as maxBytes } from "./agentRunLimits.js";

const scope = {
  operationId: "operation",
  projectId: "project",
  expectedWorkspacePath: "/workspace",
};
const toolResult = {
  kind: "tool_result",
  toolUseId: "tool",
  content: "結果",
  isError: false,
  summary: "",
  tokensUsed: 0,
};
const basisEntry = {
  sourceKind: "tree_node",
  sourceId: "scene",
  version: "0",
};
const phase = { phaseId: "phase", phaseVersion: 1 };
const exposureItem = {
  entryId: "entry",
  entryVersion: 0,
  appliedPhases: [phase],
  released: true,
};
const injection = {
  kind: "injection",
  items: [exposureItem],
  unrecorded: false,
};
const counters = {
  totalCalls: 1,
  userQuestionCalls: 0,
  totalTokens: 2,
  limitMessageInserted: true,
  limitReason: "limit_calls",
  research: { callCount: 0 },
  uiOperations: { attempts: 0 },
  ir: { calls: 1, chars: 42 },
  tokensIn: 1,
  tokensOut: null,
  cost: 0.001,
};
const question = {
  question: "どれにしますか？",
  header: undefined,
  kind: "single",
  options: [" A ", "B"],
  allowFreeText: true,
};
const spec = { questions: [question] };
const ask = { kind: "question", toolUseId: "tool", spec };
const parseCut = (cut: unknown) =>
  parseAgentRunCheckpointRequest({ ...scope, cut });
const parseCounters = (fields: unknown) =>
  parseCut({ kind: "counters", counters: fields });
const parseQuestion = (item: unknown) =>
  parseCut({ ...ask, spec: { questions: [item] } });

describe("agent_run_checkpoint の入力", () => {
  it.each([toolResult, { kind: "counters", counters }, ask])(
    "$kind の必須欄を持つ入力を受け付ける",
    (cut) => {
      expect(parseCut(cut)).toStrictEqual({ ...scope, cut });
    },
  );

  it("basis・露出・注入の許可された欄を受け付け、空の配列も残す", () => {
    const basis = [
      basisEntry,
      ...["codex_entry", "codex_detail_definition", "codex_detail_value"].map(
        (sourceKind) => ({
          ...basisEntry,
          sourceKind,
          version: String(Number.MAX_SAFE_INTEGER),
        }),
      ),
    ];
    for (const cut of [
      { ...toolResult, basis, exposure: [exposureItem] },
      { ...toolResult, basis: [], exposure: [] },
      injection,
      { ...injection, items: [], unrecorded: true },
    ]) {
      expect(parseCut(cut)).toStrictEqual({ ...scope, cut });
    }
  });

  it.each([0, 4, Number.MAX_SAFE_INTEGER])(
    "注入の世代 %s を受け付ける",
    (generation) => {
      const cut = { ...injection, generation };
      expect(parseCut(cut)).toStrictEqual({ ...scope, cut });
    },
  );

  it.each([
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    NaN,
    Infinity,
    "4",
    null,
    undefined,
  ])("注入で不正な世代 %s を拒む", (generation) => {
    expect(parseCut({ ...injection, generation })).toBeUndefined();
  });

  it("basis の許可外の種類・キー・ID・版を拒む", () => {
    for (const changes of [
      { sourceKind: "phase" },
      { contentHash: "abc" },
      { name: "場面" },
      { sourceId: " x" },
      { sourceId: "x".repeat(513) },
      ...["-1", "1.5", "1e1", " 1", "", "9007199254740992", 1].map(
        (version) => ({ version }),
      ),
    ]) {
      expect(
        parseCut({ ...toolResult, basis: [{ ...basisEntry, ...changes }] }),
      ).toBeUndefined();
    }
  });

  it("露出・注入の許可外のキー・ID・版を拒む", () => {
    for (const changes of [
      { source: "tool" },
      { toolCallId: "tool" },
      { entryId: " x" },
      { released: 1 },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1"].flatMap((version) => [
        { entryVersion: version },
        { appliedPhases: [{ ...phase, phaseVersion: version }] },
      ]),
      { appliedPhases: [{ ...phase, phaseId: "" }] },
      { appliedPhases: [{ ...phase, summary: "本文" }] },
    ]) {
      const items = [{ ...exposureItem, ...changes }];
      expect(parseCut({ ...toolResult, exposure: items })).toBeUndefined();
      expect(parseCut({ ...injection, items })).toBeUndefined();
    }
    expect(parseCut({ ...injection, complete: true })).toBeUndefined();
    expect(parseCut({ ...injection, unrecorded: 0 })).toBeUndefined();
    expect(parseCut({ ...toolResult, basis: undefined })).toBeUndefined();
    expect(parseCut({ ...toolResult, exposure: undefined })).toBeUndefined();
  });

  it("basis・露出・注入・適用 Phase の件数に上限を設ける", () => {
    for (const extra of [0, 1]) {
      const basis = Array.from({ length: 8192 + extra }, () => basisEntry);
      const exposure = Array.from({ length: 4096 + extra }, () => exposureItem);
      const appliedPhases = Array.from({ length: 512 + extra }, () => phase);
      for (const cut of [
        { ...toolResult, basis },
        { ...toolResult, exposure },
        { ...injection, items: exposure },
        { ...injection, items: [{ ...exposureItem, appliedPhases }] },
      ]) {
        expect(parseCut(cut) !== undefined).toBe(extra === 0);
      }
    }
  });

  it("scope と toolUseId の長さと前後の空白を検証する", () => {
    for (const [key, limit] of [
      ["operationId", 512],
      ["projectId", 512],
      ["expectedWorkspacePath", 16_384],
      ["toolUseId", 512],
    ] as const) {
      const request = (value: string) =>
        key === "toolUseId"
          ? { ...scope, cut: { ...toolResult, [key]: value } }
          : { ...scope, [key]: value, cut: toolResult };
      const atLimit = request("x".repeat(limit));
      expect(parseAgentRunCheckpointRequest(atLimit)).toEqual(atLimit);
      for (const value of ["", " x", "x ", "x".repeat(limit + 1)]) {
        expect(parseAgentRunCheckpointRequest(request(value))).toBeUndefined();
      }
    }
  });

  it.each(["extra", Symbol("extra")])("余分な欄 %s を入れ子でも拒む", (key) => {
    const extra = { [key]: true };
    expect(
      parseAgentRunCheckpointRequest({ ...scope, cut: toolResult, ...extra }),
    ).toBeUndefined();
    expect(parseCut({ ...toolResult, ...extra })).toBeUndefined();
    expect(parseCounters({ ...counters, ...extra })).toBeUndefined();
    expect(
      parseCounters({ ...counters, ir: { ...counters.ir, ...extra } }),
    ).toBeUndefined();
    expect(parseCut({ ...ask, spec: { ...spec, ...extra } })).toBeUndefined();
    expect(parseQuestion({ ...question, ...extra })).toBeUndefined();
    expect(
      parseQuestion({ ...question, options: Object.assign(["A"], extra) }),
    ).toBeUndefined();
  });

  it("アクセサーや継承から値を読まない", () => {
    const get = vi.fn(() => "text");
    const accessor = (value: object, key: string) =>
      Object.defineProperty(value, key, { get });
    expect(
      parseAgentRunCheckpointRequest(
        accessor({ ...scope, cut: toolResult }, "projectId"),
      ),
    ).toBeUndefined();
    expect(parseCut(accessor({ ...toolResult }, "kind"))).toBeUndefined();
    expect(parseCut(Object.create(toolResult))).toBeUndefined();
    expect(
      parseCounters({ ...counters, research: Object.create({ callCount: 1 }) }),
    ).toBeUndefined();
    expect(parseQuestion(accessor({ ...question }, "header"))).toBeUndefined();
    expect(parseQuestion(Object.create(question))).toBeUndefined();
    expect(
      parseQuestion({ ...question, options: accessor(["A"], "0") }),
    ).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it("request 全体の JSON の UTF-8 byte 数を検証する", () => {
    const request = { ...scope, cut: { ...toolResult, content: "" } };
    const room = maxBytes - Buffer.byteLength(JSON.stringify(request));
    // 日本語と JSON escape を含め、UTF-16 の長さだけでは判定できないようにする。
    request.cut.content = "字" + "\n" + "x".repeat(room - 5);
    expect(parseAgentRunCheckpointRequest(request)).toEqual(request);
    request.cut.content += "x";
    expect(parseAgentRunCheckpointRequest(request)).toBeUndefined();
  });

  it("上限より長い文字列を符号化する前に拒む", () => {
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(
        parseCut({ ...toolResult, content: "x".repeat(maxBytes + 1) }),
      ).toBeUndefined();
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it.each([-1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "計数に %s を許さない",
    (value) => {
      expect(parseCut({ ...toolResult, tokensUsed: value })).toBeUndefined();
      for (const key of [
        "totalCalls",
        "userQuestionCalls",
        "totalTokens",
        "tokensIn",
        "tokensOut",
      ]) {
        expect(parseCounters({ ...counters, [key]: value })).toBeUndefined();
      }
      for (const nested of [
        { research: { callCount: value } },
        { uiOperations: { attempts: value } },
        { ir: { calls: value, chars: 0 } },
        { ir: { calls: 0, chars: value } },
      ]) {
        expect(parseCounters({ ...counters, ...nested })).toBeUndefined();
      }
    },
  );

  it("上限理由と cost の範囲を検証する", () => {
    for (const limitReason of [null, "limit_tokens", "limit_questions"]) {
      const fields = { ...counters, limitReason, tokensIn: null, cost: null };
      expect(parseCounters(fields)).toEqual({
        ...scope,
        cut: { kind: "counters", counters: fields },
      });
    }
    expect(
      parseCounters({ ...counters, limitReason: "other" }),
    ).toBeUndefined();
    for (const cost of [-1, NaN, Infinity, "0"]) {
      expect(parseCounters({ ...counters, cost })).toBeUndefined();
    }
  });

  it("未知の kind と欠けた欄を拒む", () => {
    expect(parseCut({ ...toolResult, kind: "answer" })).toBeUndefined();
    expect(
      parseCut({ kind: "tool_result", toolUseId: "tool" }),
    ).toBeUndefined();
  });

  it("壊れた質問仕様を拒む", () => {
    for (const value of [null, {}, { questions: [] }, { questions: {} }]) {
      expect(parseCut({ ...ask, spec: value })).toBeUndefined();
    }
    for (const invalid of [
      { question: " " },
      { header: null },
      { kind: "unknown" },
      { options: [] },
      { options: Array(1) },
      { options: [" "] },
      { options: [1] },
      { allowFreeText: 1 },
    ]) {
      expect(parseQuestion({ ...question, ...invalid })).toBeUndefined();
    }
  });
});
