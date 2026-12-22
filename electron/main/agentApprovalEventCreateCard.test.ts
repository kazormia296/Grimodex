import { describe, expect, it } from "vitest";
import { AGENT_APPROVAL_CARD_MAX_CHARS } from "./agentApprovalCard.js";
import { buildAgentApprovalEventCreateCard } from "./agentApprovalEventCreateCard.js";

const unsupported = { kind: "refused", reason: "input_unsupported" };
const refLabels = Object.freeze(
  new Map<string, string | null>([
    ["codex", "人物"],
    ["unnamed", null],
    ["scene", "場面"],
  ]),
);

function change(path: string, after: unknown) {
  return Object.freeze({ path, after });
}

function preview(fields: readonly unknown[] = [change("/title", "Departure")]) {
  return Object.freeze({
    status: "preview",
    plannedState: Object.freeze({ fields: Object.freeze([...fields]) }),
  });
}

// Native は 15 欄を必ず返す。拒否の試験は、この完全な入力に 1 つだけ誤りを足す。
const BASE_FIELDS: readonly (readonly [string, unknown])[] = [
  ["title", "Departure"],
  ["note", null],
  ["kind", "generic"],
  ["precision", "exact"],
  ["startGranularity", "day"],
  ["endGranularity", "day"],
  ["startTime", 10],
  ["endTime", 10],
  ["startMinute", null],
  ["endMinute", null],
  ["primaryCodexId", null],
  ["locationCodexId", null],
  ["revealSceneId", null],
  ["participantCodexIds", []],
  ["sceneIds", []],
];

// 文字数の試験で、土台の値が数に入らないようにする。
const QUIET = {
  title: "",
  kind: null,
  precision: null,
  startGranularity: null,
  endGranularity: null,
  startTime: null,
  endTime: null,
};

function fullFields(overrides: Readonly<Record<string, unknown>> = {}) {
  return BASE_FIELDS.map(([field, value]) =>
    change(
      `/${field}`,
      Object.hasOwn(overrides, field) ? overrides[field] : value,
    ),
  );
}

function previewWith(
  overrides: Readonly<Record<string, unknown>> = {},
  extra: readonly unknown[] = [],
) {
  return preview([...fullFields(overrides), ...extra]);
}

function build(input: unknown) {
  return buildAgentApprovalEventCreateCard(
    Object.freeze({ preview: input, refLabels }),
  );
}

function text(value: string) {
  return { kind: "text", text: value };
}

function number(value: number) {
  return { kind: "number", value };
}

function refs(...entries: [id: string, label: string | null][]) {
  return { kind: "refs", refs: entries.map(([id, label]) => ({ id, label })) };
}

describe("buildAgentApprovalEventCreateCard", () => {
  it("converts all 15 fields in planned order from deeply frozen input", () => {
    const values = [
      ["endTime", 11, number(11)],
      ["title", " Arrival ", text(" Arrival ")],
      ["note", "Note", text("Note")],
      ["kind", "period", text("period")],
      ["precision", "day", text("day")],
      ["startGranularity", "day", text("day")],
      ["endGranularity", "hour", text("hour")],
      ["startTime", -10, number(-10)],
      ["startMinute", 0, number(0)],
      ["endMinute", 45, number(45)],
      ["primaryCodexId", "codex", refs(["codex", "人物"])],
      ["locationCodexId", "unnamed", refs(["unnamed", null])],
      ["revealSceneId", "missing-scene", refs(["missing-scene", null])],
      [
        "participantCodexIds",
        Object.freeze(["missing", "codex"]),
        refs(["missing", null], ["codex", "人物"]),
      ],
      [
        "sceneIds",
        Object.freeze(["scene", "missing-scene"]),
        refs(["scene", "場面"], ["missing-scene", null]),
      ],
    ] as const;
    const input = preview(
      values.map(([field, raw]) => change(`/${field}`, raw)),
    );
    const original = JSON.stringify(input);
    const originalLabels = [...refLabels];

    const result = build(input);
    expect(result).toStrictEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_event",
        target: null,
        fields: values.map(([field, , after]) => ({
          field,
          before: null,
          after,
        })),
      },
    });
    expect(build(input)).toStrictEqual(result);
    expect(JSON.stringify(input)).toBe(original);
    expect([...refLabels]).toStrictEqual(originalLabels);
  });

  it("omits null values and empty references and keeps an empty title", () => {
    expect(
      build(
        previewWith({
          ...QUIET,
          note: null,
          primaryCodexId: "",
          revealSceneId: null,
          participantCodexIds: [],
          sceneIds: null,
          kind: "generic",
        }),
      ),
    ).toStrictEqual({
      kind: "card",
      card: {
        layout: "fields",
        toolName: "create_event",
        target: null,
        fields: [
          { field: "title", before: null, after: text("") },
          { field: "kind", before: null, after: text("generic") },
        ],
      },
    });
  });

  it("refuses a list with no displayed fields", () => {
    expect(build(previewWith({ ...QUIET, title: null }))).toStrictEqual(
      unsupported,
    );
  });

  it("refuses an empty list and a list that lacks any of the 15 paths", () => {
    expect(build(preview([]))).toStrictEqual(unsupported);
    for (const [field] of BASE_FIELDS) {
      const kept = fullFields().filter(({ path }) => path !== `/${field}`);
      expect(build(preview(kept))).toStrictEqual(unsupported);
    }
  });

  it.each(["no-change", "not-found", "denied", "unexpected", undefined])(
    "refuses status %s",
    (status) => {
      expect(
        build({ ...previewWith(), status, reason: "invalid-input" }),
      ).toStrictEqual(unsupported);
    },
  );

  it.each([null, "fields", {}, undefined])(
    "refuses a non-array field list (%s)",
    (fields) => {
      expect(
        build({ ...previewWith(), plannedState: { fields } }),
      ).toStrictEqual(unsupported);
    },
  );

  it.each(["/detail", "/ordinal", "/__proto__", "/constructor", "title"])(
    "refuses unknown path %s",
    (path) => {
      expect(build(previewWith({}, [change(path, "value")]))).toStrictEqual(
        unsupported,
      );
    },
  );

  it("refuses duplicate paths even when the first value is omitted", () => {
    expect(
      build(previewWith({ title: null }, [change("/title", "Arrival")])),
    ).toStrictEqual(unsupported);
    expect(build(previewWith({}, [change("/startTime", 10)]))).toStrictEqual(
      unsupported,
    );
  });

  it.each([
    ["/title", 10],
    ["/note", undefined],
    ["/startTime", "10"],
    ["/startTime", NaN],
    ["/startTime", Infinity],
    ["/startTime", 1.5],
    ["/startTime", Number.MAX_SAFE_INTEGER + 1],
    ["/primaryCodexId", 10],
    ["/revealSceneId", ["scene"]],
    ["/participantCodexIds", "codex"],
    ["/participantCodexIds", ["codex", 10]],
    ["/sceneIds", ["scene", ""]],
    ["/sceneIds", ["scene", "scene"]],
    ["/participantCodexIds", ["codex", "codex"]],
  ])("refuses an invalid value for %s (%s)", (path, value) => {
    expect(build(previewWith({ [path.slice(1)]: value }))).toStrictEqual(
      unsupported,
    );
  });

  it.each([null, undefined, "previous"])(
    "refuses a before property (%s)",
    (before) => {
      expect(
        build(
          preview([
            { ...change("/title", "Arrival"), before },
            ...fullFields().slice(1),
          ]),
        ),
      ).toStrictEqual(unsupported);
    },
  );

  it("refuses polluted or inherited objects and throwing getters", () => {
    const inherited: unknown = Object.create(previewWith());
    const polluted = { ...change("/title", "Arrival"), ["__proto__"]: {} };
    function unreadable(): never {
      throw new Error("Cannot read preview value");
    }
    const throwing = Object.defineProperty({ path: "/title" }, "after", {
      get: unreadable,
    });
    const refIds = ["scene"];
    Object.defineProperty(refIds, 0, { get: unreadable });
    expect(build(inherited)).toStrictEqual(unsupported);
    const withFirst = (first: unknown) =>
      preview([first, ...fullFields().slice(1)]);
    expect(build(withFirst(polluted))).toStrictEqual(unsupported);
    expect(build(withFirst(throwing))).toStrictEqual(unsupported);
    expect(build(previewWith({ sceneIds: refIds }))).toStrictEqual(unsupported);
  });

  it("counts text and single and array reference labels at the exact limit", () => {
    const note =
      "🌙" + "x".repeat(AGENT_APPROVAL_CARD_MAX_CHARS - "🌙人物場面".length);
    const input = (text: string) =>
      previewWith({
        ...QUIET,
        note: text,
        primaryCodexId: "codex",
        sceneIds: ["scene"],
      });
    expect(build(input(note)).kind).toBe("card");
    expect(build(input(note + "x"))).toStrictEqual({
      kind: "refused",
      reason: "request_too_large",
    });
  });

  it("refuses more than 64 participants without opening the card", () => {
    const ids = (count: number) =>
      Array.from({ length: count }, (_, index) => `codex-${index}`);
    expect(build(previewWith({ participantCodexIds: ids(64) })).kind).toBe(
      "card",
    );
    expect(build(previewWith({ participantCodexIds: ids(65) }))).toStrictEqual({
      kind: "refused",
      reason: "request_too_large",
    });
    // 件数が多くても、形の誤りは先に input_unsupported として断る。
    expect(
      build(previewWith({ participantCodexIds: [...ids(65), 7] })),
    ).toStrictEqual(unsupported);
  });
});
