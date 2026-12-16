import { describe, expect, it } from "vitest";
import { sameAsBeforeEventId, sameCandidateIds } from "./chronicleSameBatch";

const unapplied = { unapplied: true, currentChoice: null } as const;

describe("sameAsBeforeEventId (U4d, 問383)", () => {
  it("is the one candidate answered 'same' before, when no candidate says 'different'", () => {
    expect(
      sameAsBeforeEventId({
        ...unapplied,
        candidates: [
          { eventId: "event-10", reasons: ["same-title", "previously-same"] },
          { eventId: "event-11", reasons: ["same-quote"] },
        ],
      }),
    ).toBe("event-10");
  });

  it("is null when two candidates were answered 'same' before", () => {
    expect(
      sameAsBeforeEventId({
        ...unapplied,
        candidates: [
          { eventId: "event-10", reasons: ["previously-same"] },
          { eventId: "event-11", reasons: ["previously-same"] },
        ],
      }),
    ).toBeNull();
  });

  it("is null when no candidate was answered 'same' before", () => {
    expect(
      sameAsBeforeEventId({
        ...unapplied,
        candidates: [{ eventId: "event-10", reasons: ["same-title"] }],
      }),
    ).toBeNull();
  });

  it("is null when a candidate other than the 'same' one was answered 'different' (strict)", () => {
    expect(
      sameAsBeforeEventId({
        ...unapplied,
        candidates: [
          { eventId: "event-10", reasons: ["previously-same"] },
          {
            eventId: "event-11",
            reasons: ["same-quote", "previously-different"],
          },
        ],
      }),
    ).toBeNull();
  });

  it("is null when the 'same' candidate was also answered 'different'", () => {
    expect(
      sameAsBeforeEventId({
        ...unapplied,
        candidates: [
          {
            eventId: "event-10",
            reasons: ["previously-same", "previously-different"],
          },
        ],
      }),
    ).toBeNull();
  });

  it("is null for a proposal that is already applied or satisfied", () => {
    expect(
      sameAsBeforeEventId({
        unapplied: false,
        currentChoice: null,
        candidates: [{ eventId: "event-10", reasons: ["previously-same"] }],
      }),
    ).toBeNull();
  });

  it("is null when the current revision was answered 'different' or 'same' already", () => {
    const candidates = [{ eventId: "event-10", reasons: ["previously-same"] }];
    expect(
      sameAsBeforeEventId({
        unapplied: true,
        currentChoice: "create-as-new",
        candidates,
      }),
    ).toBeNull();
    expect(
      sameAsBeforeEventId({
        unapplied: true,
        currentChoice: "skip-as-same",
        candidates,
      }),
    ).toBeNull();
  });

  it("keeps the target when the current revision is on hold", () => {
    expect(
      sameAsBeforeEventId({
        unapplied: true,
        currentChoice: "hold",
        candidates: [{ eventId: "event-10", reasons: ["previously-same"] }],
      }),
    ).toBe("event-10");
  });
});

describe("sameCandidateIds", () => {
  it("compares the numbers, not their order", () => {
    expect(
      sameCandidateIds(["event-11", "event-10"], ["event-10", "event-11"]),
    ).toBe(true);
  });

  it("is false for a missing, an added or a repeated number", () => {
    expect(sameCandidateIds(["event-10"], ["event-10", "event-11"])).toBe(
      false,
    );
    expect(sameCandidateIds(["event-10", "event-11"], ["event-10"])).toBe(
      false,
    );
    expect(
      sameCandidateIds(["event-10", "event-10"], ["event-10", "event-11"]),
    ).toBe(false);
  });
});
