import { describe, expect, it } from "vitest";
import {
  AGENT_APPROVAL_CARD_MAX_CHARS,
  buildAgentApprovalFieldsCard,
  type AgentApprovalCardFacts,
  type AgentApprovalFieldsTool,
} from "./agentApprovalCard.js";

const unsupported = { kind: "refused", reason: "input_unsupported" };
const tooLarge = { kind: "refused", reason: "request_too_large" };
const markdown = "# 見出し\n\n- 項目\n- **強調**";
const paragraph = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
});
const facts = {
  refLabels: new Map<string, string | null>([
    [" parent ", "親項目"],
    ["untitled", ""],
    ["unreadable", null],
  ]),
  codexBefore: Object.freeze({
    id: "entry",
    name: "旧名",
    summary: "概要",
    content: paragraph,
    aliases: '["別名","別名"]',
  }),
  foreshadowBefore: Object.freeze({
    id: "foreshadow",
    title: "旧題",
    intent: null,
    notes: "補足",
    loadBearing: null,
    payoffConfirmed: false,
    abandoned: true,
  }),
} satisfies AgentApprovalCardFacts;

function text(value: string) {
  return { kind: "text", text: value };
}

function texts(...values: string[]) {
  return { kind: "texts", texts: values };
}

function flag(value: boolean) {
  return { kind: "flag", value };
}

function refs(id: string, label: string | null) {
  return { kind: "refs", refs: [{ id, label }] };
}

describe("buildAgentApprovalFieldsCard", () => {
  it("builds a Codex create card in spec order from frozen input", () => {
    const aliases = Object.freeze([" 別名 ", "", " 別名", "   ", "通称 "]);
    const input = Object.freeze({
      parentId: " parent ",
      aliases,
      content: markdown,
      summary: " 概要 ",
      name: " 新規項目 ",
      type: " character ",
    });
    expect(
      buildAgentApprovalFieldsCard("create_codex_entry", input, facts),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_codex_entry",
        target: null,
        fields: [
          { field: "type", before: null, after: text("character") },
          { field: "name", before: null, after: text("新規項目") },
          { field: "summary", before: null, after: text(" 概要 ") },
          {
            field: "content",
            before: null,
            after: text("見出し\n項目\n強調\n"),
          },
          {
            field: "aliases",
            before: null,
            after: texts("別名", "別名", "通称"),
          },
          {
            field: "parentId",
            before: null,
            after: refs(" parent ", "親項目"),
          },
        ],
      },
    });
  });

  it("omits undefined fields and normalized empty aliases on Codex creation", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "create_codex_entry",
        {
          type: "character",
          name: "新規項目",
          aliases: ["", "  "],
          summary: undefined,
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_codex_entry",
        target: null,
        fields: [
          { field: "type", before: null, after: text("character") },
          { field: "name", before: null, after: text("新規項目") },
        ],
      },
    });
  });

  it("shows changes in a Codex update with the saved target label", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_codex_entry",
        {
          aliases: [],
          content: markdown,
          summary: "",
          name: " 新名 ",
          id: " entry ",
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_codex_entry",
        target: { id: "entry", label: "旧名" },
        fields: [
          { field: "name", before: text("旧名"), after: text(" 新名 ") },
          { field: "summary", before: text("概要"), after: text("") },
          {
            field: "content",
            before: text("本文\n"),
            after: text("見出し\n項目\n強調\n"),
          },
          { field: "aliases", before: texts("別名", "別名"), after: texts() },
        ],
      },
    });
  });

  it("keeps an empty Codex update card when all supplied fields are equal", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_codex_entry",
        {
          id: "entry",
          name: "旧名",
          summary: "概要",
          content: "本文",
          aliases: [" 別名 ", "", "別名"],
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_codex_entry",
        target: { id: "entry", label: "旧名" },
        fields: [],
      },
    });
  });

  it("includes a Codex formatting change with the same extracted text", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_codex_entry",
        {
          id: "entry",
          content: "**本文**",
        },
        facts,
      ),
    ).toMatchObject({
      kind: "card",
      card: {
        fields: [
          { field: "content", before: text("本文\n"), after: text("本文\n") },
        ],
      },
    });
  });

  it("builds a foreshadow create card with only the supplied display fields", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "create_foreshadow",
        {
          secret: false,
          loadBearing: "critical",
          notes: "補足",
          intent: "狙い",
          title: " 題 ",
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_foreshadow",
        target: null,
        fields: [
          { field: "title", before: null, after: text("題") },
          { field: "intent", before: null, after: text("狙い") },
          { field: "notes", before: null, after: text("補足") },
          { field: "loadBearing", before: null, after: text("critical") },
        ],
      },
    });
  });

  it("shows foreshadow updates including changes from null and changes to false", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_foreshadow",
        {
          abandoned: false,
          payoffConfirmed: true,
          loadBearing: "optional",
          notes: "",
          intent: "",
          title: " 新題 ",
          baseVersion: 0,
          id: " foreshadow ",
          secret: undefined,
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_foreshadow",
        target: { id: "foreshadow", label: "旧題" },
        fields: [
          { field: "title", before: text("旧題"), after: text(" 新題 ") },
          { field: "intent", before: null, after: text("") },
          { field: "notes", before: text("補足"), after: text("") },
          { field: "loadBearing", before: null, after: text("optional") },
          { field: "payoffConfirmed", before: flag(false), after: flag(true) },
          { field: "abandoned", before: flag(true), after: flag(false) },
        ],
      },
    });
  });

  it("keeps an empty foreshadow update card when supplied fields are equal", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_foreshadow",
        {
          id: "foreshadow",
          baseVersion: 2,
          title: "旧題",
          notes: "補足",
          payoffConfirmed: false,
          abandoned: true,
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "update_foreshadow",
        target: { id: "foreshadow", label: "旧題" },
        fields: [],
      },
    });
  });

  it("shows an update name and title as the raw value that will be saved, but refuses a blank one", () => {
    const raw = buildAgentApprovalFieldsCard(
      "update_codex_entry",
      { id: "entry", name: " 旧名 " },
      facts,
    );
    expect(raw).toMatchObject({
      kind: "card",
      card: { fields: [{ field: "name", after: text(" 旧名 ") }] },
    });
    expect(
      buildAgentApprovalFieldsCard(
        "update_foreshadow",
        { id: "foreshadow", baseVersion: 2, title: " 旧題 " },
        facts,
      ),
    ).toMatchObject({
      kind: "card",
      card: { fields: [{ field: "title", after: text(" 旧題 ") }] },
    });
    for (const blank of ["", " ", "\t\n"]) {
      expect(
        buildAgentApprovalFieldsCard(
          "update_codex_entry",
          { id: "entry", name: blank },
          facts,
        ),
      ).toEqual(unsupported);
    }
  });

  it.each([
    ["untitled", ""],
    ["unreadable", null],
    ["missing", null],
  ] as const)("builds a snippet card for reference %s", (id, label) => {
    expect(
      buildAgentApprovalFieldsCard(
        "create_snippet",
        {
          sceneId: id,
          content: markdown,
          title: " 断片 ",
        },
        facts,
      ),
    ).toEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_snippet",
        target: null,
        fields: [
          { field: "title", before: null, after: text("断片") },
          {
            field: "content",
            before: null,
            after: text("見出し\n項目\n強調\n"),
          },
          { field: "sceneId", before: null, after: refs(id, label) },
        ],
      },
    });
  });

  type InputCase = [AgentApprovalFieldsTool, Record<string, unknown>];
  const validInputs: InputCase[] = [
    ["create_codex_entry", { type: "character", name: "項目" }],
    ["update_codex_entry", { id: "entry" }],
    ["create_foreshadow", { title: "題", secret: undefined }],
    ["update_foreshadow", { id: "foreshadow", baseVersion: 0 }],
    ["create_snippet", { title: "断片" }],
  ];

  it.each(validInputs)(
    "uses the model field list and refuses null for %s",
    (tool, input) => {
      expect(buildAgentApprovalFieldsCard(tool, input, facts).kind).toBe(
        "card",
      );
      expect(
        buildAgentApprovalFieldsCard(
          tool,
          { ...input, extra: undefined },
          facts,
        ),
      ).toEqual(unsupported);
      for (const field of Object.keys(input)) {
        expect(
          buildAgentApprovalFieldsCard(
            tool,
            { ...input, [field]: null },
            facts,
          ),
        ).toEqual(unsupported);
      }
    },
  );

  it.each<InputCase>([
    ["create_codex_entry", { type: "  ", name: "項目" }],
    ["create_codex_entry", { type: "character", name: "  " }],
    ["create_codex_entry", { type: "character", name: "項目", summary: "" }],
    ["create_codex_entry", { type: "character", name: "項目", parentId: "" }],
    ["update_codex_entry", { id: " " }],
    ["update_codex_entry", { id: "entry", name: " " }],
    ["update_codex_entry", { id: "entry", summary: null }],
    ["create_foreshadow", { title: " " }],
    ["create_foreshadow", { title: "題", intent: "" }],
    ["create_foreshadow", { title: "題", notes: "" }],
    ["create_foreshadow", { title: "題", loadBearing: "" }],
    ["create_foreshadow", { title: "題", loadBearing: "major" }],
    ["create_foreshadow", { title: "題", secret: true }],
    ["create_foreshadow", { title: "題", secret: 0 }],
    ["create_foreshadow", { title: "題", payoffConfirmed: false }],
    ["update_foreshadow", { id: " ", baseVersion: 0 }],
    ["update_foreshadow", { id: "foreshadow", baseVersion: 0, title: " " }],
    [
      "update_foreshadow",
      { id: "foreshadow", baseVersion: 0, loadBearing: "major" },
    ],
    ["update_foreshadow", { id: "foreshadow", baseVersion: 0, secret: false }],
    [
      "update_foreshadow",
      { id: "foreshadow", baseVersion: 0, payoffConfirmed: "false" },
    ],
    ["update_foreshadow", { id: "foreshadow", baseVersion: 0, abandoned: 0 }],
    ["create_snippet", { title: " " }],
    ["create_snippet", { title: "断片", sceneId: "" }],
    ["create_snippet", { title: "断片", content: [] }],
  ])("refuses invalid fields for %s (%j)", (tool, input) => {
    expect(buildAgentApprovalFieldsCard(tool, input, facts)).toEqual(
      unsupported,
    );
  });

  it.each([
    undefined,
    "0",
    -1,
    0.5,
    Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ])("refuses unsupported foreshadow baseVersion %s", (baseVersion) => {
    expect(
      buildAgentApprovalFieldsCard(
        "update_foreshadow",
        { id: "foreshadow", baseVersion },
        facts,
      ),
    ).toEqual(unsupported);
  });

  it.each<InputCase>([
    ["update_codex_entry", { id: "entry" }],
    ["update_foreshadow", { id: "foreshadow", baseVersion: 0 }],
  ])("refuses missing and mismatched snapshots for %s", (tool, input) => {
    expect(
      buildAgentApprovalFieldsCard(tool, input, { refLabels: facts.refLabels }),
    ).toEqual(unsupported);
    expect(
      buildAgentApprovalFieldsCard(tool, { ...input, id: "other" }, facts),
    ).toEqual(unsupported);
  });

  it.each([
    { aliases: '["serialized"]' },
    { aliases: [1] },
    { aliases: Array<string>(101).fill("x") },
    { aliases: ["界".repeat(22_000)] },
  ])("refuses invalid model aliases", ({ aliases }) => {
    expect(
      buildAgentApprovalFieldsCard(
        "create_codex_entry",
        { type: "character", name: "項目", aliases },
        facts,
      ),
    ).toEqual(unsupported);
  });

  it.each(["bad JSON", "{}", "[1]"])(
    "refuses invalid stored aliases %j when aliases are supplied",
    (aliases) => {
      expect(
        buildAgentApprovalFieldsCard(
          "update_codex_entry",
          { id: "entry", aliases: [] },
          {
            ...facts,
            codexBefore: { ...facts.codexBefore, aliases },
          },
        ),
      ).toEqual(unsupported);
    },
  );

  it("refuses Markdown that the shared converter cannot accept", () => {
    expect(
      buildAgentApprovalFieldsCard(
        "create_snippet",
        {
          title: "断片",
          content: "x".repeat(1_000_001),
        },
        facts,
      ),
    ).toEqual(unsupported);
  });

  it.each([undefined, [], 42])(
    "refuses a malformed input object without throwing",
    (input) => {
      expect(
        buildAgentApprovalFieldsCard(
          "create_snippet",
          input as unknown as Record<string, unknown>,
          facts,
        ),
      ).toEqual(unsupported);
    },
  );

  it("counts text, alias elements and reference labels in UTF-16 code units", () => {
    expect(AGENT_APPROVAL_CARD_MAX_CHARS).toBe(200_000);
    const input = {
      type: "t",
      name: "n",
      summary: "a".repeat(199_993),
      aliases: ["別名", "a"],
      parentId: "parent",
    };
    const withLabel = { refLabels: new Map([["parent", "🌙"]]) };
    expect(
      buildAgentApprovalFieldsCard("create_codex_entry", input, withLabel),
    ).toMatchObject({
      kind: "card",
      card: {
        fields: expect.arrayContaining([
          { field: "summary", before: null, after: text(input.summary) },
        ]),
      },
    });
    expect(
      buildAgentApprovalFieldsCard(
        "create_codex_entry",
        { ...input, summary: input.summary + "a" },
        withLabel,
      ),
    ).toEqual(tooLarge);
  });

  it("counts both update values and the target label at the exact limit", () => {
    const withLargeBefore = {
      ...facts,
      codexBefore: { ...facts.codexBefore, summary: "a".repeat(100_000) },
    };
    const input = { id: "entry", name: "旧名", summary: "b".repeat(99_998) };
    const result = buildAgentApprovalFieldsCard(
      "update_codex_entry",
      input,
      withLargeBefore,
    );
    expect(result).toMatchObject({
      kind: "card",
      card: {
        fields: [
          {
            field: "summary",
            before: text(withLargeBefore.codexBefore.summary),
            after: text(input.summary),
          },
        ],
      },
    });
    expect(
      buildAgentApprovalFieldsCard(
        "update_codex_entry",
        { ...input, summary: input.summary + "b" },
        withLargeBefore,
      ),
    ).toEqual(tooLarge);
  });
});
