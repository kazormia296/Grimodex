// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import type { SceneProposalItem } from "@/application/narrative-extraction/nativeApi";
import type { ChronicleProposalActionResult } from "@/features/chronicle/extraction/chronicleProposalActions";
import {
  sceneCardButtons,
  type SceneCardResult,
} from "./sceneProposalPresentation";

type Duplicate = Extract<
  ChronicleProposalActionResult,
  { kind: "duplicate-review-required" }
>;

// The duplicate result the card's approval returns, bound to the item below.
const duplicate: Duplicate = {
  kind: "duplicate-review-required",
  ref: {
    projectId: "proj",
    runId: "run1",
    proposalId: "p1",
    revisionId: "r1",
    proposalSetId: "set1",
  },
  origin: "review",
  approvalRecorded: false,
  applied: false,
};

// The list item, built with a cast like the section tests' fixture.
const BASE: Record<string, unknown> = {
  proposalId: "p1",
  runId: "run1",
  revisionId: "r1",
  title: "転校生が来る",
  evidence: [],
  evidenceTruncated: false,
  otherSceneIds: [],
  reviewState: "unreviewed",
  sourceState: "fresh",
  chronicleState: "not-applied",
  probableDuplicate: "probable",
  relatedUse: { likely: true, reasons: [] },
  rejectedBy: null,
  removedVia: null,
  rejectedAt: null,
  reapproval: { available: false, reason: null },
};

function item(
  existingEvents: readonly { eventId: string; reasons: string[] }[],
): SceneProposalItem {
  return { ...BASE, existingEvents } as unknown as SceneProposalItem;
}

const approvalResult: SceneCardResult = {
  action: { kind: "approve" },
  result: duplicate,
};

// The card's choices by label, for the given candidate rows and titles.
function choicesOf(
  existingEvents: readonly { eventId: string; reasons: string[] }[],
  titles: ReadonlyMap<string, string> | null,
) {
  const buttons = sceneCardButtons(
    item(existingEvents),
    approvalResult,
    titles,
  );
  return Object.fromEntries(
    buttons.map((button) => [button.label, button.action]),
  );
}

const hint = (eventId: string) => ({ eventId, reasons: ["same-title"] });
const titlesOf = (...ids: string[]) =>
  new Map(ids.map((id) => [id, `出来事 ${id}`]));

describe("sceneCardButtons — 行の番号（同じ・作る）", () => {
  it("sends the one row's number with 同じ as the existing event, as before", () => {
    expect(
      choicesOf([hint("e1")], titlesOf("e1"))["choices.skip-as-same"],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "skip-as-same",
      candidateEventIds: ["e1"],
      existingEventId: "e1",
    });
  });

  it("sends the one row's number with 作る as a different event, and no existing event", () => {
    expect(
      choicesOf([hint("e1")], titlesOf("e1"))["choices.create-as-new"],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "create-as-new",
      candidateEventIds: ["e1"],
    });
  });

  it("sends no number with 作る when the titles cannot be read, so no row is on screen", () => {
    expect(
      choicesOf([hint("e1")], null)["choices.create-as-new"],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "create-as-new",
    });
  });

  it("sends no number with 作る when the card has no row", () => {
    expect(
      choicesOf([], titlesOf("e1"))["choices.create-as-new"],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "create-as-new",
    });
  });

  it("sends no number with 作る when two rows are on screen", () => {
    expect(
      choicesOf([hint("e1"), hint("e2")], titlesOf("e1", "e2"))[
        "choices.create-as-new"
      ],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "create-as-new",
    });
  });

  it("sends no number with 作る when the one row's id is empty", () => {
    expect(
      choicesOf([hint("")], new Map([["", "題なし"]]))["choices.create-as-new"],
    ).toStrictEqual({
      kind: "resolve",
      review: duplicate,
      choice: "create-as-new",
    });
  });

  it("sends no number with 保留, even with one row", () => {
    expect(
      choicesOf([hint("e1")], titlesOf("e1"))["choices.hold"],
    ).toStrictEqual({ kind: "resolve", review: duplicate, choice: "hold" });
  });
});
