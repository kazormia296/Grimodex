import { describe, expect, it } from "vitest";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import {
  buildAgentApprovalEventDeleteCard,
  type AgentApprovalEventDeleteCardFacts,
} from "./agentApprovalEventDeleteCard.js";

const before = {
  title: "発見",
  note: "",
  kind: "point",
  precision: "minute",
  startGranularity: "day",
  endGranularity: "day",
  startTime: -5,
  endTime: Number.MAX_SAFE_INTEGER,
  startMinute: 0,
  endMinute: 35,
  primaryCodexId: "codex-2",
  locationCodexId: "codex-1",
  revealSceneId: "scene-2",
} satisfies AgentApprovalEventDeleteCardFacts["before"];

const participant = { codexEntryId: "codex-2", role: "視点" };
const relation = { causeEventId: "event-2", effectEventId: "event-1" };
const labelEntries = [
  ["codex-2", "旅人"],
  ["scene-2", "海岸"],
  ["event-1", "発見"],
  ["event-2", null],
] as const;

const valid: AgentApprovalEventDeleteCardFacts = {
  eventId: "event-1",
  eventTitle: "発見",
  before,
  participants: [participant],
  sceneIds: ["scene-2"],
  relations: [relation],
  complete: true,
  refLabels: new Map(labelEntries),
};

const unsupported = { kind: "refused", reason: "input_unsupported" };
const tooLarge = { kind: "refused", reason: "request_too_large" };

describe("buildAgentApprovalEventDeleteCard", () => {
  it("preserves all field and removal orders for deeply frozen facts", () => {
    const facts = Object.freeze({
      ...valid,
      before: Object.freeze({ ...before }),
      participants: Object.freeze([
        Object.freeze({ ...participant }),
        Object.freeze({ codexEntryId: "codex-1", role: null }),
      ]),
      sceneIds: Object.freeze(["scene-2", "scene-1"]),
      relations: Object.freeze([
        Object.freeze({ ...relation }),
        Object.freeze({ causeEventId: "event-1", effectEventId: "event-2" }),
        Object.freeze({ causeEventId: "event-1", effectEventId: "event-3" }),
      ]),
      refLabels: Object.freeze(new Map(labelEntries)),
    });
    const expected = {
      kind: "card",
      card: {
        layout: "delete",
        toolName: "delete_event",
        target: { id: "event-1", label: "発見" },
        fields: [
          {
            field: "title",
            before: { kind: "text", text: "発見" },
            after: null,
          },
          { field: "note", before: { kind: "text", text: "" }, after: null },
          {
            field: "kind",
            before: { kind: "text", text: "point" },
            after: null,
          },
          {
            field: "precision",
            before: { kind: "text", text: "minute" },
            after: null,
          },
          {
            field: "startGranularity",
            before: { kind: "text", text: "day" },
            after: null,
          },
          {
            field: "endGranularity",
            before: { kind: "text", text: "day" },
            after: null,
          },
          {
            field: "startTime",
            before: { kind: "number", value: -5 },
            after: null,
          },
          {
            field: "endTime",
            before: { kind: "number", value: Number.MAX_SAFE_INTEGER },
            after: null,
          },
          {
            field: "startMinute",
            before: { kind: "number", value: 0 },
            after: null,
          },
          {
            field: "endMinute",
            before: { kind: "number", value: 35 },
            after: null,
          },
          {
            field: "primaryCodexId",
            before: { kind: "refs", refs: [{ id: "codex-2", label: "旅人" }] },
            after: null,
          },
          {
            field: "locationCodexId",
            before: { kind: "refs", refs: [{ id: "codex-1", label: null }] },
            after: null,
          },
          {
            field: "revealSceneId",
            before: { kind: "refs", refs: [{ id: "scene-2", label: "海岸" }] },
            after: null,
          },
        ],
        removals: {
          complete: true,
          participants: [
            { entry: { id: "codex-2", label: "旅人" }, role: "視点" },
            { entry: { id: "codex-1", label: null }, role: null },
          ],
          scenes: [
            { id: "scene-2", label: "海岸" },
            { id: "scene-1", label: null },
          ],
          relations: [
            {
              cause: { id: "event-2", label: null },
              effect: { id: "event-1", label: "発見" },
            },
            {
              cause: { id: "event-1", label: "発見" },
              effect: { id: "event-2", label: null },
            },
            {
              cause: { id: "event-1", label: "発見" },
              effect: { id: "event-3", label: null },
            },
          ],
        },
      },
    };
    expect(buildAgentApprovalEventDeleteCard(facts)).toEqual(expected);
    expect(buildAgentApprovalEventDeleteCard(facts)).toEqual(expected);
    expect([...facts.refLabels]).toEqual(labelEntries);
  });

  it("omits null fields and empty reference IDs", () => {
    expect(
      buildAgentApprovalEventDeleteCard({
        ...valid,
        eventTitle: null,
        before: {
          ...before,
          note: null,
          endTime: null,
          primaryCodexId: "",
          locationCodexId: null,
        },
        participants: [],
        sceneIds: [],
        relations: [],
      }),
    ).toMatchObject({
      kind: "card",
      card: {
        target: { id: "event-1", label: null },
        fields: [
          { field: "title" },
          { field: "kind" },
          { field: "precision" },
          { field: "startGranularity" },
          { field: "endGranularity" },
          { field: "startTime" },
          { field: "startMinute" },
          { field: "endMinute" },
          { field: "revealSceneId" },
        ],
        removals: {
          complete: true,
          participants: [],
          scenes: [],
          relations: [],
        },
      },
    });
  });

  it.each([
    ["empty event ID", { eventId: "" }],
    ["event ID type", { eventId: 42 }],
    ["target label type", { eventTitle: false }],
    ["incomplete removals", { complete: false }],
    ["missing completeness", { complete: undefined }],
    ["before type", { before: null }],
    ["participant list type", { participants: {} }],
    ["scene list type", { sceneIds: "scene-2" }],
    ["relation list type", { relations: null }],
    ["participant row type", { participants: [null] }],
    [
      "empty participant ID",
      { participants: [{ ...participant, codexEntryId: "" }] },
    ],
    [
      "participant ID type",
      { participants: [{ ...participant, codexEntryId: 42 }] },
    ],
    ["role type", { participants: [{ ...participant, role: false }] }],
    ["empty scene ID", { sceneIds: [""] }],
    ["scene ID type", { sceneIds: [42] }],
    ["relation row type", { relations: [null] }],
    ["empty cause ID", { relations: [{ ...relation, causeEventId: "" }] }],
    ["cause ID type", { relations: [{ ...relation, causeEventId: 42 }] }],
    ["empty effect ID", { relations: [{ ...relation, effectEventId: "" }] }],
    ["effect ID type", { relations: [{ ...relation, effectEventId: 42 }] }],
    [
      "duplicate participant ID",
      { participants: [participant, { ...participant, role: "同行" }] },
    ],
    ["duplicate scene ID", { sceneIds: ["scene-2", "scene-2"] }],
    ["duplicate relation pair", { relations: [relation, { ...relation }] }],
    ["reference map type", { refLabels: null }],
    [
      "label type",
      { refLabels: new Map<string, unknown>(labelEntries).set("codex-2", 42) },
    ],
  ] as const)("refuses an invalid %s", (_name, change) => {
    expect(buildAgentApprovalEventDeleteCard(valid).kind).toBe("card");
    expect(
      buildAgentApprovalEventDeleteCard({
        ...valid,
        ...change,
      } as AgentApprovalEventDeleteCardFacts),
    ).toEqual(unsupported);
  });

  it.each([
    ["title", 42],
    ["note", false],
    ["kind", {}],
    ["precision", 42],
    ["startGranularity", false],
    ["endGranularity", 42],
    ["startTime", "5"],
    ["endTime", false],
    ["startMinute", "0"],
    ["endMinute", {}],
    ["primaryCodexId", 42],
    ["locationCodexId", []],
    ["revealSceneId", false],
    ["title", undefined],
    ["startTime", NaN],
    ["startTime", Infinity],
    ["startTime", 1.5],
    ["startTime", Number.MAX_SAFE_INTEGER + 1],
  ] as const)("refuses an invalid before.%s value %s", (field, value) => {
    expect(buildAgentApprovalEventDeleteCard(valid).kind).toBe("card");
    expect(
      buildAgentApprovalEventDeleteCard({
        ...valid,
        before: {
          ...before,
          [field]: value,
        } as AgentApprovalEventDeleteCardFacts["before"],
      }),
    ).toEqual(unsupported);
  });

  it("counts the target, fields, references and roles at the character limit", () => {
    const note = "記".repeat(AGENT_APPROVAL_CARD_MAX_CHARS - 7);
    const atLimit: AgentApprovalEventDeleteCardFacts = {
      ...valid,
      eventTitle: "題",
      before: {
        ...before,
        note,
        title: "",
        kind: null,
        precision: null,
        startGranularity: null,
        endGranularity: null,
        locationCodexId: null,
        revealSceneId: null,
      },
      participants: [{ ...participant, role: "役" }],
      refLabels: new Map([
        ["codex-2", "名"],
        ["scene-2", "場"],
        ["event-2", "因"],
        ["event-1", "果"],
      ]),
    };
    expect(buildAgentApprovalEventDeleteCard(atLimit).kind).toBe("card");
    expect(
      buildAgentApprovalEventDeleteCard({
        ...atLimit,
        before: { ...atLimit.before, note: note + "記" },
      }),
    ).toEqual(tooLarge);
  });

  it.each([
    {
      list: "participants",
      atSize: (length: number) => ({
        participants: Array.from({ length }, (_, index) => ({
          codexEntryId: `codex-${index}`,
          role: null,
        })),
      }),
    },
    {
      list: "scenes",
      atSize: (length: number) => ({
        sceneIds: Array.from({ length }, (_, index) => `scene-${index}`),
      }),
    },
    {
      list: "relations",
      atSize: (length: number) => ({
        relations: Array.from({ length }, (_, index) => ({
          causeEventId: `cause-${index}`,
          effectEventId: valid.eventId,
        })),
      }),
    },
  ])("allows 64 removals and refuses 65 in $list", ({ list, atSize }) => {
    const exact = buildAgentApprovalEventDeleteCard({
      ...valid,
      ...atSize(64),
    });
    expect(exact).toHaveProperty(`card.removals.${list}.length`, 64);
    expect(
      buildAgentApprovalEventDeleteCard({ ...valid, ...atSize(65) }),
    ).toEqual(tooLarge);
  });

  it("refuses a throwing fact getter", () => {
    expect(buildAgentApprovalEventDeleteCard(valid).kind).toBe("card");
    expect(
      buildAgentApprovalEventDeleteCard({
        ...valid,
        before: {
          ...before,
          get note(): never {
            throw new Error("unreadable note");
          },
        },
      }),
    ).toEqual(unsupported);
  });
});
