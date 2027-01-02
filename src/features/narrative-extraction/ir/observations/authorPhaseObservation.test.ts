import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StateAssertionValue } from "./stateAssertion";
import { createAuthorPhaseObservation } from "./authorPhaseObservation";

const base = {
  phaseId: "phase-1",
  itemId: "facet-1",
  subject: { kind: "local", localId: "entity-1" } as const,
  quote: "彼は騎士になった",
  quotePosition: { sourceRef: "doc-1", start: 12, end: 20 },
  previousValue: { kind: "text", text: "従者" } satisfies StateAssertionValue,
  nextValue: { kind: "text", text: "騎士" } satisfies StateAssertionValue,
  assertion: {
    attribution: "narrator",
    narrativeFrame: "story-world",
  } as const,
  localId: "observation-1",
};

describe("createAuthorPhaseObservation", () => {
  it("preserves the selected phase, item, quote position, and change", () => {
    const result = createAuthorPhaseObservation(base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.observation.phaseId).toBe("phase-1");
    expect(result.observation.itemId).toBe("facet-1");
    expect(result.observation.evidence[0]).toEqual({
      sourceRef: "doc-1",
      quote: "彼は騎士になった",
      canonicalRange: { start: 12, end: 20 },
    });
    expect(result.observation.payload).toMatchObject({
      facetKey: "facet-1",
      aspect: "changes",
      value: { kind: "text", text: "騎士" },
    });
  });

  it.each([
    ["recalled", "historical"],
    ["unknown", "unknown"],
    ["current", "current"],
    [undefined, "unknown"],
  ] as const)(
    "maps temporal selection %s",
    (temporalSelection, temporalMode) => {
      const result = createAuthorPhaseObservation({
        ...base,
        temporalSelection,
      });
      expect(result.ok && result.observation.payload.temporalMode).toBe(
        temporalMode,
      );
    },
  );

  it("does not turn a missing previous value into clear", () => {
    const result = createAuthorPhaseObservation({
      ...base,
      previousValue: null,
    });
    expect(result.ok && result.observation.payload.aspect).toBe("begins");
    expect(result.ok && result.observation.payload.value).toEqual(
      base.nextValue,
    );
  });

  it.each([
    ["missing", undefined, "missing-quote"],
    ["empty", "", "empty-quote"],
    ["whitespace", " \n ", "empty-quote"],
    ["too long", "x".repeat(4097), "quote-too-long"],
  ] as const)(
    "rejects %s quotes with a distinct reason",
    (_label, quote, reason) => {
      const result = createAuthorPhaseObservation({ ...base, quote });
      expect(result).toEqual({ ok: false, reason });
    },
  );

  it("has no I/O or AI imports", () => {
    const source = readFileSync(
      new URL("./authorPhaseObservation.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\b(?:invoke|fetch|ai)\b|window\.grimodex/i);
  });
});
