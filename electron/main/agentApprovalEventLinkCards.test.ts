import { describe, expect, it } from "vitest";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import {
  buildAgentApprovalEventRelationCard,
  buildAgentApprovalSceneLinkCard,
  type AgentApprovalEventRelationCardFacts,
  type AgentApprovalSceneLinkCardFacts,
} from "./agentApprovalEventLinkCards.js";

const sceneLink = {
  toolName: "stamp_scene_event",
  sceneId: "scene-1",
  eventId: "event-1",
  linkedBefore: false,
  refLabels: Object.freeze(new Map([["scene-1", "海岸"]])),
} satisfies AgentApprovalSceneLinkCardFacts;

const relation = {
  toolName: "add_event_relation",
  causeEventId: "event-1",
  effectEventId: "event-2",
  relatedBefore: false,
  refLabels: Object.freeze(
    new Map([
      ["event-1", null],
      ["event-2", "帰還"],
    ]),
  ),
} satisfies AgentApprovalEventRelationCardFacts;

const unsupported = { kind: "refused", reason: "input_unsupported" };
const tooLarge = { kind: "refused", reason: "request_too_large" };

describe("buildAgentApprovalSceneLinkCard", () => {
  it.each([
    ["stamp_scene_event", false],
    ["stamp_scene_event", true],
    ["unstamp_scene_event", false],
    ["unstamp_scene_event", true],
  ] as const)("builds %s with linkedBefore=%s", (toolName, linkedBefore) => {
    const facts = Object.freeze({ ...sceneLink, toolName, linkedBefore });
    const expected = {
      kind: "card",
      card: {
        layout: "scene_link",
        toolName,
        scene: { id: "scene-1", label: "海岸" },
        event: { id: "event-1", label: null },
        linkedBefore,
        kind: "unclassified",
      },
    };
    expect(buildAgentApprovalSceneLinkCard(facts)).toEqual(expected);
    expect(buildAgentApprovalSceneLinkCard(facts)).toEqual(expected);
    expect([...facts.refLabels]).toEqual([["scene-1", "海岸"]]);
  });

  it.each([
    ["tool name", { toolName: "delete_event" }],
    ["empty scene ID", { sceneId: "" }],
    ["empty event ID", { eventId: "" }],
    ["scene ID type", { sceneId: 42 }],
    ["event ID type", { eventId: null }],
    ["link state type", { linkedBefore: 0 }],
    ["reference map type", { refLabels: null }],
    ["label type", { refLabels: new Map([["scene-1", 42]]) }],
  ] as const)("refuses an invalid %s", (_name, change) => {
    expect(buildAgentApprovalSceneLinkCard(sceneLink).kind).toBe("card");
    expect(
      buildAgentApprovalSceneLinkCard({
        ...sceneLink,
        ...change,
      } as AgentApprovalSceneLinkCardFacts),
    ).toEqual(unsupported);
  });

  it("counts both reference labels at the character limit", () => {
    const sceneLabel = "場".repeat(AGENT_APPROVAL_CARD_MAX_CHARS - 1);
    const atLimit = {
      ...sceneLink,
      refLabels: new Map([
        ["scene-1", sceneLabel],
        ["event-1", "題"],
      ]),
    };
    expect(buildAgentApprovalSceneLinkCard(atLimit).kind).toBe("card");
    expect(
      buildAgentApprovalSceneLinkCard({
        ...atLimit,
        refLabels: new Map(atLimit.refLabels).set("event-1", "題名"),
      }),
    ).toEqual(tooLarge);
  });

  it("refuses a throwing fact getter", () => {
    expect(buildAgentApprovalSceneLinkCard(sceneLink).kind).toBe("card");
    expect(
      buildAgentApprovalSceneLinkCard({
        ...sceneLink,
        get sceneId(): never {
          throw new Error("unreadable scene ID");
        },
      }),
    ).toEqual(unsupported);
  });

  it("includes the requested kind in the approval card", () => {
    expect(
      buildAgentApprovalSceneLinkCard({ ...sceneLink, kind: "draw" }),
    ).toMatchObject({ kind: "card", card: { kind: "draw" } });
  });
});

describe("buildAgentApprovalEventRelationCard", () => {
  it.each([
    ["add_event_relation", false],
    ["add_event_relation", true],
    ["remove_event_relation", false],
    ["remove_event_relation", true],
  ] as const)("builds %s with relatedBefore=%s", (toolName, relatedBefore) => {
    const facts = Object.freeze({ ...relation, toolName, relatedBefore });
    const expected = {
      kind: "card",
      card: {
        layout: "event_relation",
        toolName,
        cause: { id: "event-1", label: null },
        effect: { id: "event-2", label: "帰還" },
        relatedBefore,
      },
    };
    expect(buildAgentApprovalEventRelationCard(facts)).toEqual(expected);
    expect(buildAgentApprovalEventRelationCard(facts)).toEqual(expected);
    expect([...facts.refLabels]).toEqual([
      ["event-1", null],
      ["event-2", "帰還"],
    ]);
  });

  it.each([
    ["tool name", { toolName: "stamp_scene_event" }],
    ["empty cause ID", { causeEventId: "" }],
    ["empty effect ID", { effectEventId: "" }],
    ["cause ID type", { causeEventId: 42 }],
    ["effect ID type", { effectEventId: null }],
    ["relation state type", { relatedBefore: "true" }],
    ["self-relation", { effectEventId: relation.causeEventId }],
    ["reference map type", { refLabels: null }],
    ["label type", { refLabels: new Map([["event-2", false]]) }],
  ] as const)("refuses an invalid %s", (_name, change) => {
    expect(buildAgentApprovalEventRelationCard(relation).kind).toBe("card");
    expect(
      buildAgentApprovalEventRelationCard({
        ...relation,
        ...change,
      } as AgentApprovalEventRelationCardFacts),
    ).toEqual(unsupported);
  });

  it("counts both reference labels at the character limit", () => {
    const causeLabel = "因".repeat(AGENT_APPROVAL_CARD_MAX_CHARS - 1);
    const atLimit = {
      ...relation,
      refLabels: new Map([
        ["event-1", causeLabel],
        ["event-2", "果"],
      ]),
    };
    expect(buildAgentApprovalEventRelationCard(atLimit).kind).toBe("card");
    expect(
      buildAgentApprovalEventRelationCard({
        ...atLimit,
        refLabels: new Map(atLimit.refLabels).set("event-2", "結果"),
      }),
    ).toEqual(tooLarge);
  });

  it("refuses a throwing fact getter", () => {
    expect(buildAgentApprovalEventRelationCard(relation).kind).toBe("card");
    expect(
      buildAgentApprovalEventRelationCard({
        ...relation,
        get effectEventId(): never {
          throw new Error("unreadable effect ID");
        },
      }),
    ).toEqual(unsupported);
  });
});
