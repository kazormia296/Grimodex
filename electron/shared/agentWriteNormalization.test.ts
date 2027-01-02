import { describe, expect, it } from "vitest";
import {
  agentWriteInputError,
  normalizeMastraAgentWriteInput,
} from "./agentWriteNormalization.js";
import { CHRONICLE_EVENT_DATE_REQUIRED } from "./chronicleEventDate.js";

const event = { title: "A", startTime: 1, startGranularity: "day" };
const KIND = "kind must be one of: generic, birth, death";
const PRECISION = "precision must be one of: exact, approx, unknown";

describe("agentWriteInputError", () => {
  it.each([
    [
      "create_codex_entry",
      { type: " ", name: "A" },
      "type and name are required",
    ],
    ["create_codex_entry", { type: "person" }, "type and name are required"],
    [
      "create_codex_entry",
      { type: "person", name: "A", parentId: " " },
      "parentId must not be empty",
    ],
    ["update_codex_entry", { id: "c", name: " " }, "name must not be empty"],
    ["create_snippet", { title: " " }, "title is required"],
    [
      "create_snippet",
      { title: "A", sceneId: "" },
      "sceneId must not be empty",
    ],
    ["create_foreshadow", { title: "" }, "title is required"],
    [
      "create_foreshadow",
      { title: "A", loadBearing: "heavy" },
      "loadBearing must be one of critical|supporting|optional, got 'heavy'",
    ],
    [
      "update_foreshadow",
      { id: "h", baseVersion: 1, title: " " },
      "title must not be empty",
    ],
    [
      "update_foreshadow",
      { id: "h", baseVersion: 1, loadBearing: "" },
      "loadBearing must be one of critical|supporting|optional, got ''",
    ],
    ["create_event", { ...event, title: " " }, "title is required"],
    ["create_event", { ...event, kind: "party" }, KIND],
    ["create_event", { ...event, precision: "sure" }, PRECISION],
    [
      "create_event",
      { ...event, startTime: null },
      CHRONICLE_EVENT_DATE_REQUIRED,
    ],
    ...["primaryCodexId", "locationCodexId", "revealSceneId"].map(
      (field) =>
        [
          "create_event",
          { ...event, [field]: " " },
          `${field} must not be empty`,
        ] as const,
    ),
    // 何か所も悪い時は、題 → ID → 日付 → 精度 → 種類の順で 1 つだけ返す。
    ...[
      ["title is required", { title: "" }],
      ["primaryCodexId must not be empty", { primaryCodexId: "" }],
      [CHRONICLE_EVENT_DATE_REQUIRED, { startTime: null }],
      [PRECISION, { precision: "sure" }],
      [KIND, { kind: "party" }],
    ].map(
      ([text], i, order) =>
        [
          "create_event",
          Object.assign({}, event, ...order.slice(i).map(([, bad]) => bad)),
          text as string,
        ] as const,
    ),
    ["update_event", { title: "A" }, "eventId is required"],
    ...["primaryCodexId", "locationCodexId", "revealSceneId"].map(
      (field) =>
        [
          "update_event",
          { eventId: "e", [field]: " " },
          `${field} must not be empty`,
        ] as const,
    ),
    [
      "update_event",
      { eventId: "e", endGranularity: "week" },
      CHRONICLE_EVENT_DATE_REQUIRED,
    ],
    ["update_event", { eventId: "e", title: " " }, "title must not be empty"],
    ["update_event", { eventId: "e", kind: "party" }, KIND],
    ["update_event", { eventId: "e", precision: "sure" }, PRECISION],
    [
      "update_event",
      { eventId: "e", startGranularity: "none" },
      CHRONICLE_EVENT_DATE_REQUIRED,
    ],
    [
      "update_event",
      { eventId: "e", startTime: null },
      CHRONICLE_EVENT_DATE_REQUIRED,
    ],
  ] as const)("%s の %j を断る", (name, input, text) => {
    expect(agentWriteInputError(name, input)).toBe(text);
  });

  it.each([
    ["create_codex_entry", { type: "person", name: "A" }],
    ["update_codex_entry", { id: "c", summary: "" }],
    ["create_snippet", { title: "A", sceneId: null }],
    ["create_foreshadow", { title: "A", loadBearing: null }],
    ["update_foreshadow", { id: "h", baseVersion: 1, notes: "" }],
    ["create_event", { ...event, primaryCodexId: null, kind: "birth" }],
    ["create_event", { title: "日付なし" }],
    [
      "create_event",
      {
        title: "日付なし",
        startGranularity: null,
        endGranularity: null,
        precision: null,
      },
    ],
    // 作成の空文字は、無しの指定。
    ["create_codex_entry", { type: "person", name: "A", parentId: "" }],
    ["create_event", { ...event, revealSceneId: "" }],
    // 更新の空文字は、結び付けを外す指定。
    [
      "update_event",
      {
        eventId: "e",
        primaryCodexId: "",
        locationCodexId: "",
        revealSceneId: "",
      },
    ],
    ["update_event", { eventId: "e", endGranularity: "none" }],
    ["delete_event", { eventId: "e" }],
  ] as const)("%s の %j を通す", (name, input) => {
    expect(agentWriteInputError(name, input)).toBeNull();
  });
});

it("題・名前・ID の前後の空白と、並びの空の要素を除く", () => {
  expect(
    normalizeMastraAgentWriteInput("create_event", {
      ...event,
      title: " A ",
      participantCodexIds: [" c ", ""],
      sceneIds: [""],
    }),
  ).toMatchObject({ title: "A", participantCodexIds: ["c"], sceneIds: [] });
  expect(
    normalizeMastraAgentWriteInput("update_codex_entry", {
      id: " c ",
      name: " B ",
    }),
  ).toMatchObject({ entryId: "c", name: "B" });
  expect(
    Object.keys(normalizeMastraAgentWriteInput("create_event", event)),
  ).not.toContain("sceneIds");
});
