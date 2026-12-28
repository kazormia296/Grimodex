import { describe, expect, expectTypeOf, it } from "vitest";
import {
  AGENT_APPROVAL_ID_MAX_LENGTH,
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
  CARD_LAYOUTS,
  parseAgentApprovalAnswerRequest,
  parseAgentApprovalAnswerResult,
  parseAgentApprovalBeginRequest,
  parseAgentApprovalBeginResult,
  parseAgentApprovalChangedEvent,
  parseAgentApprovalGetRequest,
  parseAgentApprovalGetResult,
} from "./agentApprovalChannel.js";

const begin = { executionId: "execution", toolCallId: "tool-call" };
const scope = { projectId: "project", interactionId: "interaction" };
const byCall = { projectId: scope.projectId, ...begin };

describe.each([
  {
    parse: parseAgentApprovalBeginRequest,
    request: begin,
    idKey: "executionId",
  },
  {
    parse: parseAgentApprovalAnswerRequest,
    request: { ...scope, decision: "approved" },
    idKey: "projectId",
  },
  {
    parse: parseAgentApprovalGetRequest,
    request: scope,
    idKey: "interactionId",
  },
  {
    parse: parseAgentApprovalGetRequest,
    request: byCall,
    idKey: "executionId",
  },
  {
    parse: parseAgentApprovalChangedEvent,
    request: scope,
    idKey: "interactionId",
  },
])("$parse", ({ parse, request, idKey }) => {
  it("accepts own data fields and the maximum ID length", () => {
    const boundary = {
      ...request,
      [idKey]: "x".repeat(AGENT_APPROVAL_ID_MAX_LENGTH),
    };
    expect(parse(request)).toEqual(request);
    expect(parse({ __proto__: null, ...boundary })).toEqual(boundary);
  });

  it.each([
    1,
    null,
    "",
    " ",
    " leading",
    "trailing\n",
    "x".repeat(AGENT_APPROVAL_ID_MAX_LENGTH + 1),
  ])("rejects an invalid ID (%s)", (id) => {
    expect(parse({ ...request, [idKey]: id })).toBeNull();
  });

  it("requires exactly the expected own data properties on a plain object", () => {
    const missing: Record<string, unknown> = { ...request };
    delete missing[idKey];
    expect(parse(missing)).toBeNull();
    expect(parse(null)).toBeNull();
    expect(parse(Object.assign([], request))).toBeNull();
    expect(parse({ ...request, senderId: 17 })).toBeNull();
    expect(parse({ ...request, constructor: 0 })).toBeNull();
    expect(parse({ ...request, ["__proto__"]: 0 })).toBeNull();
    expect(parse({ ...request, __proto__: { custom: true } })).toBeNull();
    expect(parse({ ...request, [Symbol("extra")]: 0 })).toBeNull();
    const accessor = Object.defineProperty({ ...request }, idKey, {
      get() {
        throw new Error("request getters must stay unread");
      },
    });
    expect(parse(accessor)).toBeNull();
  });
});

it("rejects mixed and incomplete get requests", () => {
  expect(parseAgentApprovalGetRequest({ ...scope, ...begin })).toBeNull();
  expect(
    parseAgentApprovalGetRequest({ ...scope, executionId: begin.executionId }),
  ).toBeNull();
  expect(parseAgentApprovalGetRequest(begin)).toBeNull();
  expect(
    parseAgentApprovalGetRequest({
      projectId: byCall.projectId,
      executionId: byCall.executionId,
    }),
  ).toBeNull();
});

it("通知だけに会話 ID を許し、get の鍵は増やさない", () => {
  const event = { ...scope, conversationId: "chat" };
  expect(parseAgentApprovalChangedEvent(event)).toStrictEqual(event);
  expect(parseAgentApprovalChangedEvent(scope)).toStrictEqual(scope);
  expect(parseAgentApprovalGetRequest(event)).toBeNull();
  for (const conversationId of [undefined, null, 1, " "]) {
    expect(
      parseAgentApprovalChangedEvent({ ...scope, conversationId }),
    ).toBeNull();
  }
});

it("rejects by-call requests as changed events", () => {
  expect(parseAgentApprovalChangedEvent(byCall)).toBeNull();
});

it("lists all 14 card tools exactly once", () => {
  expectTypeOf<
    (typeof AGENT_APPROVAL_PROTECTED_TOOL_NAMES)[number]
  >().toEqualTypeOf<keyof typeof CARD_LAYOUTS>();
  expect(AGENT_APPROVAL_PROTECTED_TOOL_NAMES).toHaveLength(14);
  const names = new Set(AGENT_APPROVAL_PROTECTED_TOOL_NAMES);
  expect(names.size).toBe(14);
  expect(names).toEqual(new Set(Object.keys(CARD_LAYOUTS)));
});

it("accepts the approval resolutions and rejects unknown decisions", () => {
  for (const decision of ["approved", "rejected"]) {
    expect(parseAgentApprovalAnswerRequest({ ...scope, decision })).toEqual({
      ...scope,
      decision,
    });
  }
  expect(
    parseAgentApprovalAnswerRequest({ ...scope, decision: "accept" }),
  ).toBeNull();
  expect(
    parseAgentApprovalAnswerRequest({ ...scope, decision: true }),
  ).toBeNull();
});

describe("approval begin result", () => {
  const grant = {
    capability: "capability",
    executionId: "execution",
    chatMessageId: "message",
    mainOwnedProvenanceId: "provenance",
  };
  const approved = { kind: "approved", interactionId: "interaction", grant };

  it("accepts the grant with and without the optional entity ID", () => {
    expect(parseAgentApprovalBeginResult(approved)).toEqual(approved);
    const withEntity = {
      ...approved,
      grant: { ...grant, expectedEntityId: "entity" },
    };
    expect(parseAgentApprovalBeginResult(withEntity)).toEqual(withEntity);
  });

  it("rejects a missing grant or invalid grant fields", () => {
    expect(
      parseAgentApprovalBeginResult({ ...approved, grant: null }),
    ).toBeNull();
    for (const key of Object.keys(grant)) {
      const incomplete: Record<string, unknown> = { ...grant };
      delete incomplete[key];
      expect(
        parseAgentApprovalBeginResult({ ...approved, grant: incomplete }),
      ).toBeNull();
      expect(
        parseAgentApprovalBeginResult({
          ...approved,
          grant: { ...grant, [key]: 1 },
        }),
      ).toBeNull();
    }
    expect(
      parseAgentApprovalBeginResult({
        ...approved,
        grant: { ...grant, expectedEntityId: 1 },
      }),
    ).toBeNull();
  });

  it.each([
    { kind: "rejected" },
    { kind: "superseded" },
    { kind: "timeout" },
    { kind: "aborted" },
    { kind: "refused", reason: "policy" },
    { kind: "refused", reason: "unavailable" },
  ])("accepts $kind", (result) => {
    expect(parseAgentApprovalBeginResult(result)).toEqual(result);
  });

  it.each([
    "not_protected",
    "duplicate",
    "policy",
    "input_unsupported",
    "event_field_locked",
    "event_no_change",
    "target_unreadable",
    "target_changed",
    "model_version_mismatch",
    "version_missing",
    "request_too_large",
    "port_failed",
    "unavailable",
  ])("accepts refusal reason %s", (reason) => {
    const result = { kind: "refused", reason };
    expect(parseAgentApprovalBeginResult(result)).toStrictEqual(result);
  });

  it("rejects unknown kinds, refusal codes, and extra fields", () => {
    expect(parseAgentApprovalBeginResult({ kind: "other" })).toBeNull();
    expect(
      parseAgentApprovalBeginResult({ kind: "refused", reason: "other" }),
    ).toBeNull();
    expect(
      parseAgentApprovalBeginResult({ kind: "rejected", grant }),
    ).toBeNull();
  });
});

describe("approval get result", () => {
  const awaiting = {
    kind: "awaiting",
    interactionId: "interaction",
    executionId: "execution",
    chatMessageId: "message",
    toolCallId: "call",
    expiresAt: "2026-12-06T12:00:00.000Z",
  };

  it.each([
    ["fields", "create_codex_entry"],
    ["fields", "update_codex_entry"],
    ["fields", "create_foreshadow"],
    ["fields", "update_foreshadow"],
    ["fields", "create_snippet"],
    ["fields", "create_event"],
    ["fields", "update_event"],
    ["delete", "delete_event"],
    ["scene_link", "stamp_scene_event"],
    ["scene_link", "unstamp_scene_event"],
    ["event_relation", "add_event_relation"],
    ["event_relation", "remove_event_relation"],
    ["participants", "set_event_participants"],
    ["tree", "apply_ai_tree_plan"],
  ])("accepts the %s / %s card discriminator", (layout, toolName) => {
    const result = { ...awaiting, card: { layout, toolName } };
    expect(parseAgentApprovalGetResult(result)).toEqual(result);
  });

  it.each([
    [null],
    [[]],
    [{}],
    [{ layout: "unknown", toolName: "delete_event" }],
    [{ layout: "delete", toolName: "unknown" }],
    [{ layout: "fields", toolName: "delete_event" }],
    [{ layout: "fields", toolName: "constructor" }],
  ])("rejects an invalid card (%j)", (card) => {
    expect(parseAgentApprovalGetResult({ ...awaiting, card })).toBeNull();
  });

  it("checks the top-level awaiting and closed fields", () => {
    const card = { layout: "tree", toolName: "apply_ai_tree_plan" };
    expect(
      parseAgentApprovalGetResult({ ...awaiting, expiresAt: 1, card }),
    ).toBeNull();
    expect(
      parseAgentApprovalGetResult({ ...awaiting, toolCallId: null, card }),
    ).toBeNull();
    const closed = {
      kind: "closed",
      interactionId: "interaction",
      state: "suspended",
    };
    expect(parseAgentApprovalGetResult(closed)).toEqual(closed);
    expect(
      parseAgentApprovalGetResult({ ...closed, state: "unknown" }),
    ).toBeNull();
    expect(parseAgentApprovalGetResult({ ...closed, card })).toBeNull();
    const unavailable = { kind: "unavailable" };
    expect(parseAgentApprovalGetResult(unavailable)).toEqual(unavailable);
    expect(parseAgentApprovalGetResult({ kind: "unknown" })).toBeNull();
  });
});

it("accepts only the three answer result codes", () => {
  for (const result of ["accepted", "unknown", "mismatch"]) {
    expect(parseAgentApprovalAnswerResult(result)).toBe(result);
  }
  expect(parseAgentApprovalAnswerResult("approved")).toBeNull();
  expect(parseAgentApprovalAnswerResult({ kind: "accepted" })).toBeNull();
});
