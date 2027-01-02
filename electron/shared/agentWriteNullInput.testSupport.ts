import { CHRONICLE_EVENT_DATE_REQUIRED } from "./chronicleEventDate.js";

const DATE = CHRONICLE_EVENT_DATE_REQUIRED;
const PRECISION = "precision must be one of: exact, approx, unknown";
/** 送る値が AI の入力と違い、Main の許可の照合で断る。 */
export const GRANT = "MASTRA_AGENT_WRITE_CAPABILITY_INVALID";
const expected = (field: string, type = "string") =>
  `invalid args \`${field}\` for command \`agent_event_update\`: expected a ${type}`;

const dated = {
  title: "A",
  startTime: 1,
  startGranularity: "day",
  endTime: 2,
  endGranularity: "day",
};
const timed = {
  title: "A",
  startTime: 1,
  startMinute: 1,
  startGranularity: "time",
  endTime: 2,
  endMinute: 1,
  endGranularity: "time",
};

/** 道具、ほかの欄、null にする欄 → [Mastra の回, 従来の loop]。null は書込みへ進む。 */
const table: [
  tool: string,
  base: Record<string, unknown>,
  fields: Record<string, [mastra: string | null, legacy: string | null]>,
][] = [
  [
    "create_codex_entry",
    { type: "character", name: "A" },
    {
      summary: [null, null],
      content: [null, null],
      aliases: [GRANT, null],
      parentId: [null, null],
    },
  ],
  [
    "update_codex_entry",
    { id: "c", name: "B", summary: "S" },
    {
      name: [null, GRANT],
      summary: [null, GRANT],
      content: [null, GRANT],
      aliases: [GRANT, GRANT],
    },
  ],
  [
    "create_foreshadow",
    { title: "A" },
    { intent: [null, null], notes: [null, null], loadBearing: [null, null] },
  ],
  [
    "update_foreshadow",
    { id: "h", baseVersion: 2, title: "B", notes: "N" },
    {
      title: [null, GRANT],
      intent: [null, GRANT],
      notes: [null, GRANT],
      loadBearing: [
        null,
        "loadBearing must be one of critical|supporting|optional, got 'null'",
      ],
      payoffConfirmed: [null, null],
      abandoned: [null, null],
    },
  ],
  [
    "create_snippet",
    { title: "A" },
    { content: [null, null], sceneId: [null, null] },
  ],
  [
    "create_event",
    { title: "A" },
    {
      note: [null, null],
      kind: [null, GRANT],
      primaryCodexId: [null, null],
      locationCodexId: [null, null],
      startTime: [null, null],
      endTime: [null, null],
      startMinute: [null, null],
      endMinute: [null, null],
      startGranularity: [null, DATE],
      endGranularity: [null, DATE],
      precision: [null, PRECISION],
      revealSceneId: [null, null],
      participantCodexIds: [null, GRANT],
      sceneIds: [null, GRANT],
    },
  ],
  [
    "create_event",
    dated,
    {
      startTime: [DATE, DATE],
      endTime: [DATE, DATE],
      startMinute: [null, null],
      endMinute: [null, null],
      startGranularity: [null, DATE],
      endGranularity: [null, DATE],
      precision: [null, PRECISION],
    },
  ],
  [
    "create_event",
    timed,
    {
      startTime: [DATE, DATE],
      endTime: [DATE, DATE],
      startMinute: [DATE, DATE],
      endMinute: [DATE, DATE],
      startGranularity: [null, DATE],
      endGranularity: [null, DATE],
      precision: [null, PRECISION],
    },
  ],
  [
    "update_event",
    { eventId: "e", title: "B", note: "N" },
    {
      ...Object.fromEntries(
        [
          "title",
          "note",
          "kind",
          "primaryCodexId",
          "locationCodexId",
          "startGranularity",
          "endGranularity",
          "precision",
          "revealSceneId",
        ].map((field) => [field, [expected(field), expected(field)]]),
      ),
      ...Object.fromEntries(
        ["endTime", "startMinute", "endMinute"].map((field) => [
          field,
          [expected(field, "number"), expected(field, "number")],
        ]),
      ),
      startTime: [DATE, DATE],
    },
  ],
];

/** 1 件を指す、省ける欄の空文字の扱い。Native が「無し」と読む欄は、Mastra の回で通す。 */
export const emptyIdCases = (
  [
    ["create_codex_entry", { type: "character", name: "A" }, "parentId", true],
    ["create_snippet", { title: "A" }, "sceneId", false],
    ["create_event", { title: "A" }, "primaryCodexId", false],
    ["create_event", { title: "A" }, "locationCodexId", false],
    ["create_event", { title: "A" }, "revealSceneId", true],
  ] as const
).map(([tool, base, field, none]) => ({
  tool: tool as string,
  field: field as string,
  input: { ...base, [field]: "" } as Record<string, unknown>,
  mastra: none ? null : `${field} must not be empty`,
  legacy: `${field} must not be empty` as string | null,
}));

/** 書込みの道具の、省ける欄の null の扱い。両方の経路の試験が同じ表を使う。 */
export const nullInputCases = table.flatMap(([tool, base, fields]) =>
  Object.entries(fields).map(([field, [mastra, legacy]]) => ({
    tool,
    field,
    input: { ...base, [field]: null },
    mastra,
    legacy,
  })),
);
