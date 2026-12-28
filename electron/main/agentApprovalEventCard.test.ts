import { describe, expect, it } from "vitest";
import { parseAgentApprovalGetRequest } from "../shared/agentApprovalChannel.js";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";
import {
  buildAgentApprovalEventUpdateCard,
  type AgentApprovalEventCardFacts,
} from "./agentApprovalEventCard.js";

const unsupported = { kind: "refused", reason: "input_unsupported" };
const eventId = "event";
const eventTitle = "Departure";
const refLabels = Object.freeze(
  new Map<string, string | null>([
    ["codex", "人物"],
    ["old-scene", null],
    ["scene", "場面"],
  ]),
);

function change(
  path: string,
  before: unknown,
  after: unknown,
  derived = false,
) {
  return Object.freeze({ path, before, after, derived });
}

function touched(...paths: string[]) {
  return Object.freeze(paths.map((path) => Object.freeze({ eventId, path })));
}

function preview(
  fields: readonly unknown[] = [change("/title", "Departure", "Arrival")],
  overrides: Readonly<Record<string, unknown>> = {},
) {
  return Object.freeze({
    status: "preview",
    classification: "allow",
    approvalFields: Object.freeze([]),
    touchedFields: touched("/title"),
    eventVersion: 7,
    eventFingerprint: "cafe",
    eventTitle,
    plannedState: Object.freeze({ fields: Object.freeze([...fields]) }),
    ...overrides,
  });
}

function build(input: unknown) {
  return buildAgentApprovalEventUpdateCard({
    eventId,
    preview: input,
    refLabels,
  });
}

function text(value: string) {
  return { kind: "text", text: value };
}

function number(value: number) {
  return { kind: "number", value };
}

function refs(id: string, label: string | null) {
  return { kind: "refs", refs: [{ id, label }] };
}

describe("buildAgentApprovalEventUpdateCard", () => {
  it("preserves planned order and converts all 13 fields from frozen input", () => {
    const fields = [
      change("/endTime", 10, 11),
      change("/title", "Departure", " Arrival "),
      change("/note", null, ""),
      change("/kind", "event", "period"),
      change("/precision", "day", null),
      change("/startGranularity", "day", "hour"),
      change("/endGranularity", null, "hour", true),
      change("/startTime", null, -10),
      change("/startMinute", 15, null),
      change("/endMinute", 0, 45),
      change("/primaryCodexId", "missing", "codex"),
      change("/locationCodexId", "", null),
      change("/revealSceneId", "old-scene", "scene"),
    ];
    const input = preview(fields, {
      touchedFields: touched(...fields.map(({ path }) => path)),
    });
    const facts: AgentApprovalEventCardFacts = Object.freeze({
      eventId,
      preview: input,
      refLabels,
    });
    const original = JSON.stringify(input);
    const originalLabels = [...refLabels];

    const result = buildAgentApprovalEventUpdateCard(facts);
    expect(result).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_event",
        target: { id: eventId, label: eventTitle },
        fields: [
          {
            field: "endTime",
            owner: "ai",
            before: number(10),
            after: number(11),
          },
          {
            field: "title",
            owner: "ai",
            before: text("Departure"),
            after: text(" Arrival "),
          },
          { field: "note", owner: "ai", before: null, after: text("") },
          {
            field: "kind",
            owner: "ai",
            before: text("event"),
            after: text("period"),
          },
          { field: "precision", owner: "ai", before: text("day"), after: null },
          {
            field: "startGranularity",
            owner: "ai",
            before: text("day"),
            after: text("hour"),
          },
          {
            field: "endGranularity",
            owner: "ai",
            before: null,
            after: text("hour"),
          },
          { field: "startTime", owner: "ai", before: null, after: number(-10) },
          {
            field: "startMinute",
            owner: "ai",
            before: number(15),
            after: null,
          },
          {
            field: "endMinute",
            owner: "ai",
            before: number(0),
            after: number(45),
          },
          {
            field: "primaryCodexId",
            owner: "ai",
            before: refs("missing", null),
            after: refs("codex", "人物"),
          },
          { field: "locationCodexId", owner: "ai", before: null, after: null },
          {
            field: "revealSceneId",
            owner: "ai",
            before: refs("old-scene", null),
            after: refs("scene", "場面"),
          },
        ],
      },
    });
    expect(buildAgentApprovalEventUpdateCard(facts)).toEqual(result);
    expect(JSON.stringify(input)).toBe(original);
    expect([...refLabels]).toEqual(originalLabels);
  });

  it("does not accept an owner from the renderer's card request", () => {
    const request = { projectId: "project", interactionId: "interaction" };
    expect(parseAgentApprovalGetRequest(request)).toEqual(request);
    expect(
      parseAgentApprovalGetRequest({ ...request, owner: "ai" }),
    ).toBeNull();
  });

  it("uses Main's approval paths even if input supplies the opposite owners", () => {
    const input = {
      eventId,
      owner: "ai",
      approvalFields: [{ eventId, path: "/note" }],
      fields: [
        { field: "title", owner: "ai" },
        { field: "note", owner: "protected" },
      ],
    };
    const eventPreview = preview(
      [
        { ...change("/title", "Departure", "Arrival"), owner: "ai" },
        { ...change("/note", null, "A note"), owner: "protected" },
      ],
      {
        classification: "needs-approval",
        approvalFields: [{ eventId, path: "/title" }],
        touchedFields: touched("/title", "/note"),
      },
    );
    expect(
      buildAgentApprovalCard("update_event", input, {
        eventPreview,
        refLabels,
      }),
    ).toMatchObject({
      kind: "card",
      card: {
        fields: [
          { field: "title", owner: "protected" },
          { field: "note", owner: "ai" },
        ],
      },
    });
  });

  describe.each(["approvalFields", "touchedFields"])("%s", (list) => {
    it.each([
      [undefined],
      ["fields"],
      [[null]],
      [[{ eventId }]],
      [[Object.defineProperty({ eventId }, "path", { get: () => "/title" })]],
      [[{ eventId, path: "/unknown" }]],
      [
        [
          { eventId, path: "/title" },
          { eventId, path: 1 },
        ],
      ],
    ])(
      "protects all fields when paths are missing or unreadable (case %#)",
      (invalid) => {
        const fields = [change("/title", "a", "b"), change("/note", null, "c")];
        const input = preview(fields, {
          touchedFields: touched("/title", "/note"),
          [list]: invalid,
        });
        expect(build(input)).toMatchObject({
          kind: "card",
          card: {
            fields: [
              { field: "title", owner: "protected" },
              { field: "note", owner: "protected" },
            ],
          },
        });
      },
    );
  });

  it("protects even unlisted fields when approval is needed but touched fields are missing", () => {
    const input = preview(
      [change("/title", "a", "b"), change("/note", null, "c")],
      {
        classification: "needs-approval",
        approvalFields: [{ eventId, path: "/title" }],
        touchedFields: undefined,
      },
    );
    expect(build(input)).toMatchObject({
      kind: "card",
      card: {
        fields: [
          { field: "title", owner: "protected" },
          { field: "note", owner: "protected" },
        ],
      },
    });
  });

  it("protects date repairs outside the touched fields even with no approval paths", () => {
    const input = preview(
      [
        change("/title", "Departure", "Arrival"),
        change("/precision", "unknown", "exact", true),
        change("/dateOrigin", "app-provisional", null, true),
      ],
      { touchedFields: touched("/title") },
    );
    expect(build(input)).toMatchObject({
      kind: "card",
      card: {
        fields: [
          { field: "title", owner: "ai" },
          { field: "precision", owner: "protected" },
          { field: "dateOrigin", owner: "protected" },
        ],
      },
    });
  });

  it("shows the provisional date origin as a planned field", () => {
    expect(
      build(preview([change("/dateOrigin", "app-provisional", null)])),
    ).toMatchObject({
      kind: "card",
      card: {
        fields: [
          {
            field: "dateOrigin",
            owner: "protected",
            before: text("app-provisional"),
            after: null,
          },
        ],
      },
    });
  });

  it("keeps a null target title and accepts field lists without an event ID", () => {
    expect(
      build(
        preview([change("/revealSceneId", "scene", "")], {
          eventTitle: null,
          approvalFields: [{ path: "/revealSceneId" }],
          touchedFields: [{ path: "/revealSceneId" }],
        }),
      ),
    ).toMatchObject({
      kind: "card",
      card: {
        target: { id: eventId, label: null },
        fields: [
          {
            field: "revealSceneId",
            before: refs("scene", "場面"),
            after: null,
          },
        ],
      },
    });
  });

  it.each(["no-change", "not-found", "denied", "unexpected"])(
    "refuses status %s",
    (status) => {
      expect(
        build(preview(undefined, { status, reason: "invalid-input" })),
      ).toEqual(unsupported);
    },
  );

  it.each(["locked", "unexpected"])(
    "refuses classification %s",
    (classification) => {
      expect(build(preview(undefined, { classification }))).toEqual(
        unsupported,
      );
    },
  );

  it("shows both AI and author fields in planned order when approval is needed", () => {
    expect(
      build(
        preview(
          [
            change("/note", null, "A note"),
            change("/title", "Departure", "Arrival"),
            change("/revealSceneId", null, "scene"),
          ],
          {
            classification: "needs-approval",
            touchedFields: touched("/note", "/title", "/revealSceneId"),
            approvalFields: [
              { eventId, path: "/title" },
              { eventId, path: "/revealSceneId" },
            ],
          },
        ),
      ),
    ).toMatchObject({
      kind: "card",
      card: {
        fields: [
          { field: "note", owner: "ai", before: null, after: text("A note") },
          {
            field: "title",
            owner: "protected",
            before: text("Departure"),
            after: text("Arrival"),
          },
          {
            field: "revealSceneId",
            owner: "protected",
            before: null,
            after: refs("scene", "場面"),
          },
        ],
      },
    });
  });

  it.each([
    [undefined],
    [[]],
    ["fields"],
    [[null]],
    [[{ eventId, path: 1 }]],
    [[{ eventId: "other", path: "/title" }]],
    [[{ path: "/title" }]],
    [
      [
        { eventId, path: "/title" },
        { eventId, path: "/note" },
      ],
    ],
  ])(
    "refuses to show a card for invalid approval fields %j",
    (approvalFields) => {
      expect(
        build(
          preview(undefined, {
            classification: "needs-approval",
            approvalFields,
          }),
        ),
      ).toEqual(unsupported);
    },
  );

  it.each(["/detail", "/participants", "/__proto__", "/constructor", "title"])(
    "refuses unknown path %s",
    (path) => {
      expect(build(preview([change(path, "before", "after")]))).toEqual(
        unsupported,
      );
    },
  );

  it.each([
    ["/startTime", "10"],
    ["/title", 10],
    ["/primaryCodexId", 10],
    ["/startTime", NaN],
    ["/startTime", Infinity],
    ["/startTime", 1.5],
    ["/startTime", Number.MAX_SAFE_INTEGER + 1],
    ["/note", undefined],
  ])(
    "refuses invalid values for %s (%s) in either direction",
    (path, value) => {
      expect(build(preview([change(path, value, null)]))).toEqual(unsupported);
      expect(build(preview([change(path, null, value)]))).toEqual(unsupported);
    },
  );

  it("refuses duplicate paths", () => {
    expect(
      build(preview([change("/title", "a", "b"), change("/title", "b", "c")])),
    ).toEqual(unsupported);
  });

  it.each(["approvalFields", "touchedFields"])(
    "refuses a mismatched event ID in %s",
    (list) => {
      expect(
        build(
          preview(undefined, {
            [list]: [{ eventId: "other", path: "/title" }],
          }),
        ),
      ).toEqual(unsupported);
    },
  );

  it("still refuses a mismatched event ID before an unreadable entry", () => {
    const touchedFields = [{ eventId: "other", path: "/title" }, null];
    expect(build(preview(undefined, { touchedFields }))).toEqual(unsupported);
  });

  it.each([[null], ["fields"], [[]], [{}]])(
    "refuses malformed plannedState %j",
    (plannedState) => {
      expect(build(preview(undefined, { plannedState }))).toEqual(unsupported);
    },
  );

  it.each([[null], ["fields"], [{}], [[]]])(
    "refuses malformed or empty fields %j",
    (fields) => {
      expect(build(preview(undefined, { plannedState: { fields } }))).toEqual(
        unsupported,
      );
    },
  );

  it("refuses inherited properties and a throwing getter", () => {
    const inherited: unknown = Object.create(preview());
    const polluted = { ...preview(), ["__proto__"]: { status: "preview" } };
    const throwing = {
      ...preview(),
      get plannedState(): never {
        throw new Error("Cannot read planned state");
      },
    };
    expect(build(inherited)).toEqual(unsupported);
    expect(build(polluted)).toEqual(unsupported);
    expect(build(throwing)).toEqual(unsupported);
  });

  it("counts the target label and both values, including reference labels, at the exact limit", () => {
    const before = "🌙";
    const after = "x".repeat(
      AGENT_APPROVAL_CARD_MAX_CHARS -
        eventTitle.length -
        before.length -
        "人物".length -
        "場面".length,
    );
    const atLimit = (note: string) =>
      preview([
        change("/note", before, note),
        change("/primaryCodexId", "codex", "scene"),
      ]);

    expect(build(atLimit(after)).kind).toBe("card");
    expect(build(atLimit(after + "x"))).toEqual({
      kind: "refused",
      reason: "request_too_large",
    });
  });
});
