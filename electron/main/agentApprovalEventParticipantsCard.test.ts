import { describe, expect, it } from "vitest";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import { buildAgentApprovalEventParticipantsCard } from "./agentApprovalEventParticipantsCard.js";

const unsupported = { kind: "refused", reason: "input_unsupported" };
const eventId = "event";
const eventTitle = "Departure";

function row(overrides: Readonly<Record<string, unknown>> = {}) {
  return Object.freeze({
    codexEntryId: "c1",
    name: "Alice",
    role: "lead",
    hidden: false,
    ...overrides,
  });
}

function preview(
  before: readonly unknown[] = [row()],
  after: readonly unknown[] = [row({ retained: false })],
) {
  return Object.freeze({
    status: "preview",
    classification: "allow",
    eventVersion: 7,
    eventTitle,
    before: Object.freeze([...before]),
    after: Object.freeze([...after]),
  });
}

function build(input: unknown) {
  return buildAgentApprovalEventParticipantsCard(
    Object.freeze({ eventId, preview: input }),
  );
}

describe("buildAgentApprovalEventParticipantsCard", () => {
  it("keeps order, roles, and names from deeply frozen input", () => {
    const alice = row();
    const bob = row({
      codexEntryId: "c2",
      name: "Bob",
      role: null,
      hidden: true,
    });
    const unnamed = row({ codexEntryId: "c3", name: null, role: null });
    const afterBob = Object.freeze({ ...bob, retained: true });
    const input = preview(
      [alice, bob, unnamed],
      [afterBob, row({ role: null, retained: false })],
    );
    const original = JSON.stringify(input);
    const aliceCard = { entry: { id: "c1", label: "Alice" }, role: "lead" };
    const bobCard = { entry: { id: "c2", label: "Bob" }, role: null };
    const bobAfterCard = { ...bobCard, retained: true };

    const result = build(input);
    expect(result).toStrictEqual({
      kind: "card",
      card: {
        layout: "participants",
        toolName: "set_event_participants",
        event: { id: eventId, label: eventTitle },
        complete: true,
        before: [
          aliceCard,
          bobCard,
          { entry: { id: "c3", label: null }, role: null },
        ],
        after: [bobAfterCard, { ...aliceCard, role: null, retained: false }],
      },
    });
    expect(build(input)).toStrictEqual(result);
    expect(JSON.stringify(input)).toBe(original);
  });

  it("accepts a null event title and empty participant lists", () => {
    expect(build({ ...preview([], []), eventTitle: null })).toMatchObject({
      kind: "card",
      card: { event: { id: eventId, label: null }, before: [], after: [] },
    });
  });

  it.each([
    { classification: "locked" },
    { classification: "unexpected" },
    { status: "not-found" },
    { status: "denied", reason: "invalid-input" },
    { status: "unexpected" },
  ])("refuses preview overrides %j", (overrides) => {
    expect(build({ ...preview(), ...overrides })).toStrictEqual(unsupported);
  });

  it.each(["7", null, undefined, NaN, Infinity, 1.5, 1e100, 2 ** 53])(
    "refuses invalid eventVersion %s",
    (eventVersion) => {
      expect(build({ ...preview(), eventVersion })).toStrictEqual(unsupported);
    },
  );

  it("refuses a malformed event label or participant list", () => {
    expect(build({ ...preview(), eventTitle: 7 })).toStrictEqual(unsupported);
    expect(build({ ...preview(), before: {} })).toStrictEqual(unsupported);
    expect(build({ ...preview(), after: null })).toStrictEqual(unsupported);
  });

  it.each([
    { codexEntryId: "" },
    { codexEntryId: 7 },
    { name: false },
    { name: undefined },
    { role: [] },
    { role: undefined },
    { hidden: "false" },
    { hidden: undefined },
  ])("refuses invalid row values %j on either list", (overrides) => {
    expect(build(preview([row(overrides)]))).toStrictEqual(unsupported);
    expect(
      build(preview([], [row({ retained: false, ...overrides })])),
    ).toStrictEqual(unsupported);
  });

  it.each([undefined, null, "false", 1])(
    "refuses invalid retained %s",
    (retained) => {
      expect(build(preview([], [row({ retained })]))).toStrictEqual(
        unsupported,
      );
    },
  );

  it("refuses a retained mark on a visible participant", () => {
    expect(
      build(preview([], [row({ hidden: false, retained: true })])),
    ).toStrictEqual(unsupported);
    expect(
      build(preview([], [row({ hidden: true, retained: true })])).kind,
    ).toBe("card");
  });

  it("refuses duplicate participants on either list", () => {
    expect(build(preview([row(), row()]))).toStrictEqual(unsupported);
    expect(
      build(
        preview(
          [],
          [row({ retained: false }), row({ role: null, retained: false })],
        ),
      ),
    ).toStrictEqual(unsupported);
  });

  it("refuses more than 64 participants on either list", () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        row({ codexEntryId: `c${index}`, retained: false }),
      );
    expect(build(preview(rows(64), rows(64))).kind).toBe("card");
    const tooLarge = { kind: "refused", reason: "request_too_large" };
    expect(build(preview(rows(65), []))).toStrictEqual(tooLarge);
    expect(build(preview([], rows(65)))).toStrictEqual(tooLarge);
    // 件数が多くても、形の誤りは先に input_unsupported として断る。
    expect(
      build(preview([], [...rows(65), row({ hidden: "no" })])),
    ).toStrictEqual(unsupported);
  });

  it("refuses polluted or inherited rows and throwing getters", () => {
    const inherited: unknown = Object.create(row());
    const polluted = row({ ["__proto__"]: {} });
    const throwing = {
      ...row(),
      get hidden(): never {
        throw new Error("Cannot read hidden");
      },
    };
    expect(build(preview([inherited]))).toStrictEqual(unsupported);
    expect(build(preview([polluted]))).toStrictEqual(unsupported);
    expect(build(preview([throwing]))).toStrictEqual(unsupported);
  });

  it("counts event and participant labels and both roles at the exact limit", () => {
    const role = "x".repeat(
      AGENT_APPROVAL_CARD_MAX_CHARS - eventTitle.length - "Alicelead🌙".length,
    );
    const input = (nextRole: string) =>
      preview(undefined, [
        row({ name: "🌙", role: nextRole, retained: false }),
      ]);
    expect(build(input(role)).kind).toBe("card");
    expect(build(input(role + "x"))).toStrictEqual({
      kind: "refused",
      reason: "request_too_large",
    });
  });
});
