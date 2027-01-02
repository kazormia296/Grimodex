import { describe, expect, it } from "vitest";
import {
  AGENT_APPROVAL_PROTECTED_TOOL_NAMES,
  CARD_LAYOUTS,
} from "../shared/agentApprovalChannel.js";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  type AgentApprovalCardFacts,
} from "./agentApprovalCard.js";
import { buildAgentApprovalCard } from "./agentApprovalCardDispatch.js";

type ToolName = (typeof AGENT_APPROVAL_PROTECTED_TOOL_NAMES)[number];
type Fixture = {
  modelInput: Readonly<Record<string, unknown>>;
  facts?: Omit<AgentApprovalCardFacts, "refLabels">;
  idFields?: readonly string[];
};

const unsupported = { kind: "refused", reason: "input_unsupported" };
const refLabels = new Map<string, string | null>();
const eventBefore = {
  title: "出発",
  note: null,
  kind: null,
  precision: null,
  startGranularity: null,
  endGranularity: null,
  startTime: null,
  endTime: null,
  startMinute: null,
  endMinute: null,
  primaryCodexId: null,
  locationCodexId: null,
  revealSceneId: null,
};
const treeOp = { op: "rename", nodeId: "scene", title: "改題" };
const nodeBefore = { title: "旧題", parentId: null };

const fixtures: Record<ToolName, Fixture> = {
  create_codex_entry: {
    modelInput: { type: "character", name: "人物", parentId: "folder" },
    idFields: ["parentId"],
  },
  update_codex_entry: {
    modelInput: { id: "entry", name: "新名" },
    facts: {
      codexBefore: {
        id: "entry",
        name: "旧名",
        summary: "",
        content: '{"type":"doc","content":[]}',
        aliases: "[]",
      },
    },
    idFields: ["id"],
  },
  create_foreshadow: { modelInput: { title: "伏線" } },
  update_foreshadow: {
    modelInput: { id: "foreshadow", baseVersion: 0, title: "新題" },
    facts: {
      foreshadowBefore: {
        id: "foreshadow",
        title: "旧題",
        intent: null,
        notes: null,
        loadBearing: null,
        payoffConfirmed: false,
        abandoned: false,
      },
    },
    idFields: ["id"],
  },
  create_snippet: {
    modelInput: { title: "断片", sceneId: "scene" },
    idFields: ["sceneId"],
  },
  create_event: {
    modelInput: { title: "出発" },
    facts: {
      eventPreview: {
        status: "preview",
        plannedState: {
          fields: Object.entries({
            ...eventBefore,
            participantCodexIds: [],
            sceneIds: [],
          }).map(([field, after]) => ({ path: `/${field}`, after })),
        },
      },
    },
  },
  update_event: {
    modelInput: { eventId: "event", title: "到着" },
    facts: {
      eventPreview: {
        status: "preview",
        classification: "allow",
        eventTitle: "出発",
        touchedFields: [{ eventId: "event", path: "/title" }],
        plannedState: {
          fields: [{ path: "/title", before: "出発", after: "到着" }],
        },
      },
    },
    idFields: ["eventId"],
  },
  delete_event: {
    modelInput: { eventId: "event" },
    facts: {
      eventDelete: {
        eventTitle: "出発",
        before: eventBefore,
        participants: [],
        sceneIds: [],
        relations: [],
        complete: true,
      },
    },
    idFields: ["eventId"],
  },
  stamp_scene_event: {
    modelInput: { sceneId: "scene", eventId: "event" },
    facts: { linkedBefore: false },
    idFields: ["sceneId", "eventId"],
  },
  unstamp_scene_event: {
    modelInput: { sceneId: "scene", eventId: "event" },
    facts: { linkedBefore: true },
    idFields: ["sceneId", "eventId"],
  },
  add_event_relation: {
    modelInput: { causeEventId: "cause", effectEventId: "effect" },
    facts: { relatedBefore: false },
    idFields: ["causeEventId", "effectEventId"],
  },
  remove_event_relation: {
    modelInput: { causeEventId: "cause", effectEventId: "effect" },
    facts: { relatedBefore: true },
    idFields: ["causeEventId", "effectEventId"],
  },
  set_event_participants: {
    modelInput: { eventId: "event" },
    facts: {
      eventPreview: {
        status: "preview",
        classification: "allow",
        eventVersion: 7,
        eventTitle: "出発",
        before: [],
        after: [],
      },
    },
    idFields: ["eventId"],
  },
  apply_ai_tree_plan: {
    modelInput: { ops: [treeOp] },
    facts: { treeNodes: new Map([["scene", nodeBefore]]) },
  },
};

describe("buildAgentApprovalCard", () => {
  it.each(["event_field_locked", "event_no_change"] as const)(
    "refuses update_event with %s even with a usable preview",
    (updateRefusal) => {
      const { modelInput, facts } = fixtures.update_event;
      for (const preview of [undefined, facts]) {
        expect(
          buildAgentApprovalCard("update_event", modelInput, {
            refLabels,
            ...preview,
            updateRefusal,
          }),
        ).toStrictEqual({ kind: "refused", reason: updateRefusal });
      }
    },
  );

  it.each(
    AGENT_APPROVAL_PROTECTED_TOOL_NAMES.filter(
      (tool) => tool !== "update_event",
    ),
  )("ignores update refusals for %s", (tool) => {
    const { modelInput, facts } = fixtures[tool];
    const expected = buildAgentApprovalCard(tool, modelInput, {
      refLabels,
      ...facts,
    });
    for (const updateRefusal of [
      "event_field_locked",
      "event_no_change",
    ] as const) {
      expect(
        buildAgentApprovalCard(tool, modelInput, {
          refLabels,
          ...facts,
          updateRefusal,
        }),
      ).toStrictEqual(expected);
    }
  });

  it("refuses an unknown scene-link kind at approval dispatch", () => {
    expect(
      buildAgentApprovalCard(
        "stamp_scene_event",
        { sceneId: "scene", eventId: "event", kind: "mystery" },
        { refLabels, linkedBefore: false },
      ),
    ).toEqual(unsupported);
  });

  it.each(AGENT_APPROVAL_PROTECTED_TOOL_NAMES)(
    "builds the card for %s",
    (toolName) => {
      const { modelInput, facts } = fixtures[toolName];
      expect(
        buildAgentApprovalCard(toolName, modelInput, { refLabels, ...facts }),
      ).toMatchObject({
        kind: "card",
        card: { toolName, layout: CARD_LAYOUTS[toolName] },
      });
    },
  );

  it.each(AGENT_APPROVAL_PROTECTED_TOOL_NAMES)(
    "refuses non-record arguments for %s",
    (toolName) => {
      const { facts } = fixtures[toolName];
      for (const input of [null, undefined, [], "{}", 0]) {
        expect(
          buildAgentApprovalCard(toolName, input, { refLabels, ...facts }),
        ).toEqual(unsupported);
      }
    },
  );

  it.each(
    AGENT_APPROVAL_PROTECTED_TOOL_NAMES.filter(
      (toolName) => fixtures[toolName].facts !== undefined,
    ),
  )("refuses missing facts for %s", (toolName) => {
    expect(
      buildAgentApprovalCard(toolName, fixtures[toolName].modelInput, {
        refLabels,
      }),
    ).toEqual(unsupported);
  });

  it.each(
    AGENT_APPROVAL_PROTECTED_TOOL_NAMES.flatMap((toolName) =>
      (fixtures[toolName].idFields ?? []).map(
        (field) => [toolName, field] as const,
      ),
    ),
  )("refuses invalid IDs for %s.%s", (toolName, field) => {
    const { modelInput, facts } = fixtures[toolName];
    for (const id of ["", 42]) {
      expect(
        buildAgentApprovalCard(
          toolName,
          { ...modelInput, [field]: id },
          { refLabels, ...facts },
        ),
      ).toEqual(unsupported);
    }
  });

  it.each(["", 42])("refuses a tree operation with ID %j", (nodeId) => {
    expect(
      buildAgentApprovalCard(
        "apply_ai_tree_plan",
        { ops: [{ ...treeOp, nodeId }] },
        { refLabels, ...fixtures.apply_ai_tree_plan.facts },
      ),
    ).toEqual(unsupported);
  });

  it.each(["unknown", "__proto__", "constructor"])(
    "refuses the unknown tool %s",
    (toolName) => {
      expect(buildAgentApprovalCard(toolName, {}, { refLabels })).toEqual(
        unsupported,
      );
    },
  );

  it("returns input_unsupported when reading an input throws", () => {
    const input = {
      get eventId(): string {
        throw new Error("unreadable event ID");
      },
    };
    expect(
      buildAgentApprovalCard("set_event_participants", input, {
        refLabels,
        ...fixtures.set_event_participants.facts,
      }),
    ).toEqual(unsupported);
  });

  it("preserves the builder's size refusal", () => {
    const title = "字".repeat(AGENT_APPROVAL_CARD_MAX_CHARS + 1);
    expect(
      buildAgentApprovalCard(
        "apply_ai_tree_plan",
        { ops: [{ ...treeOp, title }] },
        { refLabels, ...fixtures.apply_ai_tree_plan.facts },
      ),
    ).toEqual({ kind: "refused", reason: "request_too_large" });
  });

  it("returns the same card without changing deeply frozen input or facts", () => {
    const input = Object.freeze({
      ops: Object.freeze([Object.freeze({ ...treeOp })]),
    });
    const facts = Object.freeze({
      refLabels: Object.freeze(new Map([["scene", "旧題"]])),
      treeNodes: Object.freeze(
        new Map([["scene", Object.freeze({ ...nodeBefore })]]),
      ),
    });
    const originalFacts = structuredClone(facts);
    const result = buildAgentApprovalCard("apply_ai_tree_plan", input, facts);
    expect(result).toMatchObject({ kind: "card" });
    expect(buildAgentApprovalCard("apply_ai_tree_plan", input, facts)).toEqual(
      result,
    );
    expect(input).toEqual({ ops: [treeOp] });
    expect(facts).toEqual(originalFacts);
  });
});
