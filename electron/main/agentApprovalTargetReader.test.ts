import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAIN_READ_CALLER_TIMEOUT_MS } from "../shared/ipcCallerTimeouts.js";
import {
  createAgentApprovalExchange,
  type AgentApprovalExchangeDependencies,
  type AgentApprovalRequest,
  type AgentApprovalRunHandle,
} from "./agentApprovalExchange.js";
import { readAgentApprovalEventPreview } from "./agentApprovalEventPreview.js";
import { canonicalAgentToolInput } from "./agentToolInputDigest.js";
import { AGENT_APPROVAL_PROTECTED_TOOLS } from "./agentApprovalProtectedTools.js";
import { FakeAgentRunApprovalPort } from "./agentRunApprovalPort.fake.js";
import type {
  AgentRunLedgerEntry,
  AgentRunState,
} from "./agentRunRecorderPort.js";
import { createAgentApprovalTargetReader } from "./agentApprovalTargetReader.js";
import type { CoreReadDbClient } from "../shared/mastraRead/ports.js";
import { checkReadSql } from "../shared/mastraRead/sql.js";
import { MAIN_READ_TABLE_SET } from "../shared/mastraRead/tables.js";
import { summaryDocFromPlain } from "../shared/summaryDocument.js";
import { buildAgentApprovalFieldsCard } from "./agentApprovalCard.js";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  databases.push(sqlite);
  sqlite.exec(`
    CREATE TABLE codex_entries (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
      version INTEGER NOT NULL, summary TEXT, content TEXT NOT NULL DEFAULT '{}',
      aliases TEXT
    );
    CREATE TABLE foreshadows (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      version INTEGER NOT NULL, intent TEXT, notes TEXT, load_bearing TEXT,
      payoff_confirmed INTEGER NOT NULL DEFAULT 0, abandoned INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE events (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      version INTEGER NOT NULL, note TEXT, kind TEXT NOT NULL DEFAULT 'generic',
      precision TEXT NOT NULL DEFAULT 'exact',
      start_granularity TEXT NOT NULL DEFAULT 'none', end_granularity TEXT NOT NULL DEFAULT 'none',
      start_time INTEGER, end_time INTEGER, start_minute INTEGER, end_minute INTEGER,
      primary_codex_id TEXT, location_codex_id TEXT, reveal_scene_id TEXT
    );
    CREATE TABLE tree_nodes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      version INTEGER NOT NULL, node_type TEXT NOT NULL DEFAULT 'scene', parent_id TEXT
    );
    CREATE TABLE event_participants (
      event_id TEXT NOT NULL, codex_entry_id TEXT NOT NULL, role TEXT,
      PRIMARY KEY(event_id, codex_entry_id)
    );
    CREATE TABLE scene_events (
      scene_id TEXT NOT NULL, event_id TEXT NOT NULL,
      incarnation_token TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'unclassified',
      PRIMARY KEY(scene_id, event_id)
    );
    CREATE TABLE event_relations (
      project_id TEXT NOT NULL, cause_event_id TEXT NOT NULL,
      effect_event_id TEXT NOT NULL,
      PRIMARY KEY(cause_event_id, effect_event_id)
    );
  `);
  sqlite.exec(`
    INSERT INTO codex_entries (id, project_id, name, version) VALUES ('entry-1', 'p1', 'Character', 3);
    INSERT INTO codex_entries (id, project_id, name, version) VALUES ('entry-other', 'p2', 'Other character', 3);
    INSERT INTO foreshadows (id, project_id, title, version) VALUES ('foreshadow-1', 'p1', 'Foreshadow', 4);
    INSERT INTO events (id, project_id, title, version) VALUES
      ('event-1', 'p1', 'First event', 7), ('event-2', 'p1', 'Second event', 8),
      ('event-other', 'p2', 'Other event', 9);
    INSERT INTO tree_nodes (id, project_id, title, version) VALUES ('scene-1', 'p1', 'Scene one', 5);
    INSERT INTO tree_nodes (id, project_id, title, version) VALUES ('scene-other', 'p2', 'Other scene', 6);
  `);
  const statements: string[] = [];
  const readDb: CoreReadDbClient = async (sql, params, method) => {
    const checked = checkReadSql(sql, MAIN_READ_TABLE_SET);
    if (!checked.ok) throw new Error(`unchecked SQL: ${checked.code}`);
    if (method !== "all") throw new Error(`unsupported method: ${method}`);
    statements.push(sql);
    const rows = sqlite.prepare(sql).all(...(params as never[]));
    return {
      rows: rows.map((row) => Object.values(row as Record<string, unknown>)),
    };
  };
  return { sqlite, statements, readDb };
}

function inputFor(toolName: string): Record<string, unknown> {
  switch (toolName) {
    case "create_codex_entry":
      return { type: "character", name: "New character" };
    case "update_codex_entry":
      return { id: "entry-1", name: "Changed" };
    case "create_foreshadow":
      return { title: "New foreshadow" };
    case "update_foreshadow":
      return { id: "foreshadow-1", baseVersion: 4 };
    case "create_snippet":
      return { title: "New snippet" };
    case "create_event":
      return { title: "New event" };
    case "update_event":
    case "delete_event":
    case "set_event_participants":
      return { eventId: "event-1", codexEntryIds: [] };
    case "stamp_scene_event":
    case "unstamp_scene_event":
      return { sceneId: "scene-1", eventId: "event-1" };
    case "add_event_relation":
    case "remove_event_relation":
      return { causeEventId: "event-1", effectEventId: "event-2" };
    case "apply_ai_tree_plan":
      return { ops: [{ op: "move", nodeId: "scene-1" }] };
    default:
      throw new Error(`missing test input for ${toolName}`);
  }
}

function requestFor(
  projectId: string,
  toolName: string,
  modelInput: Record<string, unknown>,
) {
  return { projectId, toolName, modelInput };
}

const eventCreateInput = {
  title: "  New event  ",
  startTime: 0,
  precision: "exact",
};
const eventUpdateInput = { eventId: "event-1", title: "New event" };
const eventParticipantsInput = { eventId: "event-1", codexEntryIds: [] };
const plannedPreview = {
  status: "preview",
  classification: "allow",
  eventVersion: 7,
  plannedState: {
    fields: [{ path: "/title", before: "First event", after: "New event" }],
  },
};
const participantsPreview = {
  status: "preview",
  classification: "allow",
  eventVersion: 7,
  before: [],
  after: [],
};
const participant = {
  codexEntryId: "entry-1",
  name: "Character",
  role: "lead",
  hidden: false,
};

describe("event approval previews", () => {
  it.each([{}, { startGranularity: "none", endGranularity: "none" }])(
    "sends an undated create for approval: %j",
    async (fields) => {
      const { readDb } = makeDb();
      const agentEventCreatePreview = vi
        .fn()
        .mockResolvedValue(JSON.stringify(plannedPreview));
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: { backend: { agentEventCreatePreview } },
      });
      const input = { title: "Undated", ...fields };
      const result = await read(requestFor("p1", "create_event", input));
      expect(result?.cardFacts?.eventPreview).toEqual(plannedPreview);
      const approved = canonicalAgentToolInput(
        "create_event",
        input,
        true,
        "effective",
        "model",
      );
      const payload = { ...input, startTime: null, precision: "unknown" };
      expect(approved).not.toEqual(
        canonicalAgentToolInput("create_event", {
          ...payload,
          precision: "exact",
        }),
      );
      expect(approved).toEqual(
        canonicalAgentToolInput("create_event", payload),
      );
      expect(approved).not.toEqual(
        canonicalAgentToolInput("create_event", { ...payload, startTime: 0 }),
      );
      expect(agentEventCreatePreview).toHaveBeenCalledWith({
        projectId: "p1",
        payload: expect.objectContaining({
          ...input,
          startTime: null,
          endTime: null,
          precision: "unknown",
        }),
      });
    },
  );

  it("keeps exact as the dated default for input matching", () => {
    expect(canonicalAgentToolInput("create_event", { startTime: 0 })).toEqual(
      canonicalAgentToolInput("create_event", {
        startTime: 0,
        precision: "exact",
      }),
    );
  });

  it("sends create defaults and update and participant patches, adding basis only for participants", async () => {
    const { readDb, statements } = makeDb();
    const backend = {
      agentEventCreatePreview: vi
        .fn()
        .mockResolvedValue(JSON.stringify(plannedPreview)),
      agentEventUpdatePreview: vi
        .fn()
        .mockResolvedValue(JSON.stringify(plannedPreview)),
      agentEventParticipantsPreview: vi
        .fn()
        .mockResolvedValue(JSON.stringify(participantsPreview)),
    };
    const baseline = createAgentApprovalTargetReader({ readDb });
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend },
    });
    for (const [tool, input] of [
      [
        "create_event",
        {
          ...eventCreateInput,
          secret: false,
          note: undefined,
          startGranularity: undefined,
        },
      ],
      [
        "update_event",
        {
          ...eventUpdateInput,
          secret: false,
          note: "",
          revealSceneId: "",
          endGranularity: "none",
          endTime: undefined,
        },
      ],
      ["set_event_participants", eventParticipantsInput],
    ] as const) {
      const request = requestFor("p1", tool, input);
      const observed = await read(request);
      const previous = await baseline(request);
      expect(observed?.cardFacts?.eventPreview).toEqual(
        tool === "set_event_participants"
          ? participantsPreview
          : plannedPreview,
      );
      const expected =
        tool === "set_event_participants"
          ? {
              ...previous,
              basis: [
                ...previous!.basis!,
                {
                  sourceKind: "event_participants",
                  sourceId: "event-1",
                  contentHash: createHash("sha256").update("[]").digest("hex"),
                },
              ],
            }
          : previous;
      expect(JSON.stringify({ ...observed, cardFacts: undefined })).toBe(
        JSON.stringify(expected),
      );
    }
    expect(backend.agentEventCreatePreview).toHaveBeenCalledExactlyOnceWith({
      projectId: "p1",
      payload: {
        requestId: "approval-event-preview",
        sessionId: "approval-event-preview",
        projectId: "p1",
        title: "New event",
        startTime: 0,
        precision: "exact",
        kind: "generic",
        note: null,
        primaryCodexId: null,
        locationCodexId: null,
        endTime: null,
        startMinute: null,
        endMinute: null,
        revealSceneId: null,
        participantCodexIds: [],
        sceneIds: [],
      },
    });
    expect(backend.agentEventUpdatePreview).toHaveBeenCalledExactlyOnceWith({
      projectId: "p1",
      eventId: "event-1",
      payload: {
        title: "New event",
        baseVersion: 7,
        note: "",
        revealSceneId: "",
        endGranularity: "none",
      },
    });
    expect(
      backend.agentEventParticipantsPreview,
    ).toHaveBeenCalledExactlyOnceWith({
      projectId: "p1",
      eventId: "event-1",
      payload: { codexEntryIds: [], baseVersion: 7 },
    });
    expect(statements).toHaveLength(4); // Two existing event reads per versioned tool, no label lookups.
  });

  it("hashes the preview's sorted participant IDs, roles, and hidden flags", async () => {
    const { readDb } = makeDb();
    const preview = vi.fn();
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventParticipantsPreview: preview } },
    });
    const other = { ...participant, codexEntryId: "entry-2", role: null };
    const readHash = async (before: readonly unknown[]) => {
      const snapshot = { ...participantsPreview, before };
      preview.mockClear().mockResolvedValueOnce(JSON.stringify(snapshot));
      const observed = await read(
        requestFor("p1", "set_event_participants", eventParticipantsInput),
      );
      expect(preview).toHaveBeenCalledTimes(1);
      expect(observed?.cardFacts?.eventPreview).toEqual(snapshot);
      return observed?.basis?.find(
        ({ sourceKind }) => sourceKind === "event_participants",
      )?.contentHash;
    };
    const original = await readHash([other, participant]);
    expect(original).toBe(
      createHash("sha256")
        .update(
          JSON.stringify([
            ["entry-1", "lead", false],
            ["entry-2", null, false],
          ]),
        )
        .digest("hex"),
    );
    expect(await readHash([participant, other])).toBe(original);
    expect(
      await readHash([
        other,
        { ...participant, name: "Renamed", retained: true },
      ]),
    ).toBe(original);
    expect(await readHash([other, { ...participant, role: null }])).not.toBe(
      original,
    );
    expect(await readHash([other, { ...participant, hidden: true }])).not.toBe(
      original,
    );
  });

  it.each([
    ["missing preview", undefined],
    ["non-array before", { before: {} }],
    ["non-object row", { before: [null] }],
    ["empty ID", { before: [{ ...participant, codexEntryId: "" }] }],
    ["non-string ID", { before: [{ ...participant, codexEntryId: 1 }] }],
    ["invalid role", { before: [{ ...participant, role: false }] }],
    ["invalid hidden flag", { before: [{ ...participant, hidden: 0 }] }],
    ["duplicate ID", { before: [participant, { ...participant, role: null }] }],
  ] as const)(
    "omits participant basis and card facts for %s",
    async (_label, patch) => {
      const { readDb } = makeDb();
      const request = requestFor(
        "p1",
        "set_event_participants",
        eventParticipantsInput,
      );
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: {
          backend: {
            agentEventParticipantsPreview: vi
              .fn()
              .mockResolvedValue(
                patch && JSON.stringify({ ...participantsPreview, ...patch }),
              ),
          },
        },
      });
      expect(await read(request)).toStrictEqual(
        await createAgentApprovalTargetReader({ readDb })(request),
      );
    },
  );

  it.each([
    ["create_event", eventCreateInput, { extra: undefined }],
    ["create_event", eventCreateInput, { secret: true }],
    ["create_event", eventCreateInput, { secret: undefined }],
    ["create_event", eventCreateInput, { title: undefined }],
    ["create_event", eventCreateInput, { title: " \t" }],
    ["create_event", eventCreateInput, { title: 42 }],
    ["create_event", eventCreateInput, { note: "" }],
    ["create_event", eventCreateInput, { revealSceneId: "" }],
    [
      "create_event",
      eventCreateInput,
      { participantCodexIds: ["entry-1", ""] },
    ],
    ["create_event", eventCreateInput, { sceneIds: "scene-1" }],
    ["create_event", eventCreateInput, { startTime: undefined, endTime: 1 }],
    [
      "create_event",
      eventCreateInput,
      { startTime: undefined, startGranularity: "day" },
    ],
    ["create_event", eventCreateInput, { startGranularity: "none" }],
    ["create_event", eventCreateInput, { precision: undefined }],
    ["update_event", eventUpdateInput, { title: " New event " }],
    ["update_event", eventUpdateInput, { note: " note " }],
    ["update_event", eventUpdateInput, { note: " " }],
    ["update_event", eventUpdateInput, { note: null }],
    ["update_event", eventUpdateInput, { primaryCodexId: "" }],
    ["update_event", eventUpdateInput, { locationCodexId: "entry-1 " }],
    ["update_event", eventUpdateInput, { revealSceneId: " scene-1" }],
    ["update_event", eventUpdateInput, { kind: " generic" }],
    ["update_event", eventUpdateInput, { kind: "unknown" }],
    ["update_event", eventUpdateInput, { precision: "day" }],
    ["update_event", eventUpdateInput, { startGranularity: "none" }],
    ["update_event", eventUpdateInput, { endGranularity: "invalid" }],
    ["update_event", eventUpdateInput, { startTime: NaN }],
    ["update_event", eventUpdateInput, { endTime: Infinity }],
    ["update_event", eventUpdateInput, { startMinute: "0" }],
    ["update_event", eventUpdateInput, { endMinute: null }],
    ["set_event_participants", eventParticipantsInput, { secret: false }],
    [
      "set_event_participants",
      eventParticipantsInput,
      { codexEntryIds: undefined },
    ],
    [
      "set_event_participants",
      eventParticipantsInput,
      { codexEntryIds: [" entry-1"] },
    ],
    ["set_event_participants", eventParticipantsInput, { codexEntryIds: [1] }],
    [
      "set_event_participants",
      eventParticipantsInput,
      { codexEntryIds: Array<string>(1) },
    ],
  ] as const)(
    "preserves the %s target for unsupported input (%j + %j)",
    async (tool, input, invalid) => {
      const { readDb } = makeDb();
      const preview = vi.fn();
      const backend = {
        agentEventCreatePreview: preview,
        agentEventUpdatePreview: preview,
        agentEventParticipantsPreview: preview,
      };
      const request = requestFor("p1", tool, { ...input, ...invalid });
      expect(
        await createAgentApprovalTargetReader({
          readDb,
          eventPreviews: { backend },
        })(request),
      ).toEqual(await createAgentApprovalTargetReader({ readDb })(request));
      expect(preview).not.toHaveBeenCalled();
    },
  );

  it("does not preview an event ID that resolves differently after the executor trims it", async () => {
    const { sqlite, readDb } = makeDb();
    sqlite.exec(
      "INSERT INTO events (id, project_id, title, version) VALUES (' event-1 ', 'p1', 'Padded ID', 7)",
    );
    const agentEventUpdatePreview = vi.fn();
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventUpdatePreview } },
    });
    expect(
      await read(requestFor("p1", "update_event", { eventId: " event-1 " })),
    ).toMatchObject({
      baseVersions: [{ id: " event-1 ", version: 7 }],
    });
    expect(agentEventUpdatePreview).not.toHaveBeenCalled();
    expect(
      await read(requestFor("p1", "update_event", { eventId: " event-2 " })),
    ).toBeNull();
  });

  it.each([
    [
      "create_event",
      eventCreateInput,
      () => Promise.resolve('{"status":"denied"}'),
    ],
    ["create_event", eventCreateInput, () => Promise.resolve("invalid JSON")],
    [
      "create_event",
      eventCreateInput,
      () => {
        throw new Error("private failure");
      },
    ],
    [
      "update_event",
      eventUpdateInput,
      () => Promise.reject(new Error("private failure")),
    ],
    [
      "update_event",
      eventUpdateInput,
      () =>
        Promise.resolve(JSON.stringify({ ...plannedPreview, eventVersion: 8 })),
    ],
    [
      "update_event",
      eventUpdateInput,
      () =>
        Promise.resolve(
          JSON.stringify({
            ...plannedPreview,
            classification: "needs-approval",
          }),
        ),
    ],
    [
      "set_event_participants",
      eventParticipantsInput,
      () =>
        Promise.resolve(
          JSON.stringify({ ...participantsPreview, eventVersion: 8 }),
        ),
    ],
    [
      "set_event_participants",
      eventParticipantsInput,
      () =>
        Promise.resolve(
          JSON.stringify({ ...participantsPreview, classification: "locked" }),
        ),
    ],
  ] as const)(
    "preserves the %s target when preview fails or is stale",
    async (tool, input, preview) => {
      const { readDb } = makeDb();
      const backend = {
        agentEventCreatePreview: preview,
        agentEventUpdatePreview: preview,
        agentEventParticipantsPreview: preview,
      };
      const request = requestFor("p1", tool, input);
      expect(
        await createAgentApprovalTargetReader({
          readDb,
          eventPreviews: { backend },
        })(request),
      ).toEqual(await createAgentApprovalTargetReader({ readDb })(request));
    },
  );

  const needsApproval = { ...plannedPreview, classification: "needs-approval" };
  const enabled = { ...needsApproval, updateApprovalEnabled: true };

  async function readUpdateFacts(preview: unknown) {
    const { readDb } = makeDb();
    const agentEventUpdatePreview = vi.fn(async () => JSON.stringify(preview));
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventUpdatePreview } },
    });
    const target = await read(
      requestFor("p1", "update_event", eventUpdateInput),
    );
    expect(agentEventUpdatePreview).toHaveBeenCalledOnce();
    return target!.cardFacts;
  }

  it("承認の要る更新の下見から旗の項目を除いてカードに渡す", async () => {
    const facts = await readUpdateFacts(enabled);
    expect(facts?.refLabels).toEqual(new Map());
    expect(Object.hasOwn(facts!.eventPreview!, "updateApprovalEnabled")).toBe(
      false,
    );
    expect(facts?.eventPreview).toEqual(needsApproval);
  });

  it("版が違う更新の下見は通さない", async () => {
    expect(
      await readUpdateFacts({ ...enabled, eventVersion: 8 }),
    ).toBeUndefined();
  });

  it("承認の要る参加者の下見は更新の旗が開いていても通さない", async () => {
    const { readDb } = makeDb();
    const agentEventParticipantsPreview = vi.fn(async () =>
      JSON.stringify({
        ...participantsPreview,
        classification: "needs-approval",
        updateApprovalEnabled: true,
      }),
    );
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventParticipantsPreview } },
    });
    const target = await read(
      requestFor("p1", "set_event_participants", eventParticipantsInput),
    );
    expect(agentEventParticipantsPreview).toHaveBeenCalledOnce();
    expect(target!.cardFacts).toBeUndefined();
  });

  it.each([
    ["event_field_locked", { ...enabled, classification: "locked" }],
    ["event_no_change", { ...enabled, status: "no-change" }],
  ] as const)(
    "更新の旗が開いていても断り %s だけを返す",
    async (reason, preview) => {
      expect(await readUpdateFacts(preview)).toStrictEqual({
        refLabels: new Map(),
        updateRefusal: reason,
      });
    },
  );

  it("分類が不明な更新の下見は通さない", async () => {
    expect(
      await readUpdateFacts({ ...enabled, classification: "unexpected" }),
    ).toBeUndefined();
  });

  it("旗の項目が無い承認の要る更新は通さない", async () => {
    expect(await readUpdateFacts(needsApproval)).toBeUndefined();
  });

  it.each(["true", 1, null])(
    "旗の項目が真偽値でない更新は通さない（%j）",
    async (updateApprovalEnabled) => {
      expect(
        await readUpdateFacts({ ...enabled, updateApprovalEnabled }),
      ).toBeUndefined();
    },
  );

  it("旗の項目が false の承認の要る更新は通さない", async () => {
    expect(
      await readUpdateFacts({ ...enabled, updateApprovalEnabled: false }),
    ).toBeUndefined();
  });

  it("版を文字列で返す承認の要る更新の下見は通さない", async () => {
    expect(
      await readUpdateFacts({ ...enabled, eventVersion: "7" }),
    ).toBeUndefined();
  });

  it("status が denied の承認の要る更新の下見は、ほかの欄が正しくても通さない", async () => {
    expect(
      await readUpdateFacts({ ...enabled, status: "denied" }),
    ).toBeUndefined();
  });

  it("allow の下見からも旗の項目を除いてカードに渡す", async () => {
    const facts = await readUpdateFacts({
      ...plannedPreview,
      updateApprovalEnabled: true,
    });
    expect(Object.hasOwn(facts!.eventPreview!, "updateApprovalEnabled")).toBe(
      false,
    );
    expect(facts?.eventPreview).toEqual(plannedPreview);
  });

  it("参加者の allow の下見からも旗の項目を除いてカードに渡す", async () => {
    const { readDb } = makeDb();
    const agentEventParticipantsPreview = vi.fn(async () =>
      JSON.stringify({ ...participantsPreview, updateApprovalEnabled: true }),
    );
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend: { agentEventParticipantsPreview } },
    });
    const target = await read(
      requestFor("p1", "set_event_participants", eventParticipantsInput),
    );
    expect(agentEventParticipantsPreview).toHaveBeenCalledOnce();
    const facts = target!.cardFacts;
    expect(facts).toBeDefined();
    expect(Object.hasOwn(facts!.eventPreview!, "updateApprovalEnabled")).toBe(
      false,
    );
    expect(facts?.eventPreview).toEqual(participantsPreview);
  });

  const locked = {
    ...plannedPreview,
    classification: "locked",
    eventTitle: "private-title",
    plannedState: {
      fields: [{ path: "/primaryCodexId", after: "private-entry" }],
    },
  };

  it.each([
    [{ status: "no-change" }, "event_no_change"],
    [locked, "event_field_locked"],
  ] as const)(
    "keeps only the update refusal for %j",
    async (preview, reason) => {
      const { readDb, statements } = makeDb();
      const request = requestFor("p1", "update_event", eventUpdateInput);
      const baseline = await createAgentApprovalTargetReader({ readDb })(
        request,
      );
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: {
          backend: {
            agentEventUpdatePreview: async () => JSON.stringify(preview),
          },
        },
      });
      const target = await read(request);
      expect(JSON.stringify(target)).not.toContain("private-");
      expect(target).toStrictEqual({
        ...baseline,
        cardFacts: { refLabels: new Map(), updateRefusal: reason },
      });
      expect(statements).toEqual([statements[0], statements[0]]);
    },
  );

  it.each([
    ["update_event", eventUpdateInput, { ...locked, eventVersion: 8 }],
    ["create_event", eventCreateInput, { status: "no-change" }],
    ["set_event_participants", eventParticipantsInput, { status: "no-change" }],
  ] as const)(
    "keeps the original %s target for %j and %j",
    async (tool, input, result) => {
      const { readDb } = makeDb();
      const preview = vi.fn().mockResolvedValue(JSON.stringify(result));
      const backend = {
        agentEventCreatePreview: preview,
        agentEventUpdatePreview: preview,
        agentEventParticipantsPreview: preview,
      };
      const request = requestFor("p1", tool, input);
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: { backend },
      });
      expect(await read(request)).toStrictEqual(
        await createAgentApprovalTargetReader({ readDb })(request),
      );
      expect(preview).toHaveBeenCalledTimes(1);
    },
  );

  // The reader discards facts without a participant hash, so check before that filter too.
  it.each([
    { status: "no-change" },
    { ...participantsPreview, classification: "locked" },
  ])(
    "does not mark a participant preview as an update refusal: %j",
    async (preview) => {
      const backend = {
        agentEventParticipantsPreview: async () => JSON.stringify(preview),
      };
      expect(
        await readAgentApprovalEventPreview(
          { backend },
          {
            projectId: "p1",
            toolName: "set_event_participants",
            modelInput: eventParticipantsInput,
            event: { id: "event-1", version: 7 },
          },
          vi.fn(),
        ),
      ).toBeUndefined();
    },
  );

  it("reads project-scoped names from the preview, including old references, and tolerates failed lookups", async () => {
    const db = makeDb();
    const readDb: CoreReadDbClient = (sql, params, method) =>
      sql.startsWith("SELECT id, title FROM tree_nodes")
        ? Promise.reject(new Error("private failure"))
        : db.readDb(sql, params, method);
    const backend = {
      agentEventCreatePreview: vi.fn().mockResolvedValue(
        JSON.stringify({
          status: "preview",
          plannedState: {
            fields: [
              {
                path: "/participantCodexIds",
                after: ["entry-1", "entry-other"],
              },
              { path: "/sceneIds", after: ["scene-1"] },
            ],
          },
        }),
      ),
      agentEventUpdatePreview: vi.fn().mockResolvedValue(
        JSON.stringify({
          ...plannedPreview,
          plannedState: {
            fields: [
              {
                path: "/primaryCodexId",
                before: "entry-1",
                after: "entry-other",
              },
              { path: "/locationCodexId", before: null, after: "entry-1" },
              { path: "/revealSceneId", before: "scene-1", after: null },
            ],
          },
        }),
      ),
    };
    const read = createAgentApprovalTargetReader({
      readDb,
      eventPreviews: { backend },
    });
    const create = await read(
      requestFor("p1", "create_event", eventCreateInput),
    );
    const update = await read(
      requestFor("p1", "update_event", eventUpdateInput),
    );
    for (const result of [create, update]) {
      expect(result?.cardFacts?.refLabels).toEqual(
        new Map([
          ["entry-1", "Character"],
          ["entry-other", null],
          ["scene-1", null],
        ]),
      );
      expect(JSON.stringify({ ...result, cardFacts: undefined })).not.toMatch(
        /Character|entry-other|scene-1/,
      );
    }
  });

  it.each(["create_event", "update_event"] as const)(
    "propagates owner failures before and after %s preview",
    async (tool) => {
      const { readDb } = makeDb();
      const ownerError = new Error("AGENT_APPROVAL_OWNER_UNAVAILABLE");
      const request = requestFor(
        "p1",
        tool,
        tool === "create_event" ? eventCreateInput : eventUpdateInput,
      );
      for (const failBeforeSend of [true, false]) {
        const preview = vi
          .fn()
          .mockResolvedValue(JSON.stringify(plannedPreview));
        const assertLive = vi.fn().mockImplementation(() => {
          throw ownerError;
        });
        if (!failBeforeSend) assertLive.mockImplementationOnce(() => undefined);
        const read = createAgentApprovalTargetReader({
          readDb,
          eventPreviews: {
            backend: {
              agentEventCreatePreview: preview,
              agentEventUpdatePreview: preview,
            },
            hooks: { assertLive },
          },
        });
        await expect(read(request)).rejects.toBe(ownerError);
        expect(preview).toHaveBeenCalledTimes(failBeforeSend ? 0 : 1);
      }
    },
  );

  // 参加者は名前を読まないので呼び出し後の確認だけ、作成は名前の読みの後の確認が効く。
  it.each([
    ["set_event_participants", eventParticipantsInput, participantsPreview, 1],
    ["create_event", eventCreateInput, plannedPreview, 2],
  ] as const)(
    "rejects a %s card when the owner is lost after check %#",
    async (tool, input, preview, passingChecks) => {
      const { readDb } = makeDb();
      const ownerError = new Error("AGENT_APPROVAL_OWNER_UNAVAILABLE");
      const assertLive = vi.fn().mockImplementation(() => {
        throw ownerError;
      });
      for (let check = 0; check < passingChecks; check += 1) {
        assertLive.mockImplementationOnce(() => undefined);
      }
      const native = vi.fn().mockResolvedValue(JSON.stringify(preview));
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: {
          backend: {
            agentEventCreatePreview: native,
            agentEventParticipantsPreview: native,
          },
          hooks: { assertLive },
        },
      });
      await expect(read(requestFor("p1", tool, input))).rejects.toBe(
        ownerError,
      );
      expect(native).toHaveBeenCalledOnce();
    },
  );

  it("times out at db_execute's deadline and tracks the preview until Native settles", async () => {
    const { readDb } = makeDb();
    let rejectNative!: (error: Error) => void;
    const native = new Promise<string>((_resolve, reject) => {
      rejectNative = reject;
    });
    const trackInFlight = vi.fn<(done: Promise<void>) => void>();
    const request = requestFor("p1", "create_event", eventCreateInput);
    const baseline = await createAgentApprovalTargetReader({ readDb })(request);
    vi.useFakeTimers();
    try {
      const read = createAgentApprovalTargetReader({
        readDb,
        eventPreviews: {
          backend: { agentEventCreatePreview: () => native },
          hooks: { trackInFlight },
        },
      });
      const result = read(request);
      const settled = vi.fn();
      const tracked = trackInFlight.mock.calls[0]![0].then(settled);
      await vi.advanceTimersByTimeAsync(MAIN_READ_CALLER_TIMEOUT_MS.db_execute);
      expect(await result).toEqual(baseline);
      expect(settled).not.toHaveBeenCalled();
      rejectNative(new Error("late Native failure"));
      await tracked;
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

function insertNode(
  sqlite: DatabaseSync,
  id: string,
  title = "Node",
  version = 1,
  projectId = "p1",
): void {
  sqlite
    .prepare(
      "INSERT INTO tree_nodes (id, project_id, title, version) VALUES (?, ?, ?, ?)",
    )
    .run(id, projectId, title, version);
}

describe("削除の読みの検査", () => {
  const request = requestFor("p1", "delete_event", { eventId: "event-1" });

  it("gate 無しは null", async () => {
    const { readDb } = makeDb();
    expect(
      await createAgentApprovalTargetReader({ readDb })(request),
    ).toBeNull();
  });

  it.each(["refused", "例外"])("%s は null", async (mode) => {
    const { readDb } = makeDb();
    const read = createAgentApprovalTargetReader({
      readDb,
      eventDeleteGate: async () => {
        if (mode === "例外") throw new Error();
        return "refused";
      },
    });
    expect(await read(request)).toBeNull();
  });

  it("読める削除だけを検査し、deletable の時に対象を返す", async () => {
    const { readDb } = makeDb();
    const eventDeleteGate = vi.fn(async () => "deletable" as const);
    const read = createAgentApprovalTargetReader({ readDb, eventDeleteGate });
    await read(
      requestFor("p1", "update_event", { eventId: "event-1", title: "Edit" }),
    );
    await read(requestFor("p1", "delete_event", { eventId: "missing" }));
    expect(eventDeleteGate).not.toHaveBeenCalled();
    expect((await read(request))?.expected?.kind).toBe("delete_event");
    expect(eventDeleteGate.mock.calls).toEqual([
      [{ projectId: "p1", eventId: "event-1" }],
    ]);
  });
});

describe("createAgentApprovalTargetReader", () => {
  const eventDeleteGate = async () => "deletable" as const;
  it("reads every deletion child in one snapshot and stores only its canonical hash", async () => {
    const { sqlite, readDb, statements } = makeDb();
    const read = () =>
      createAgentApprovalTargetReader({ readDb, eventDeleteGate })(
        requestFor("p1", "delete_event", { eventId: "event-1" }),
      );
    sqlite.exec(`
      INSERT INTO codex_entries (id, project_id, name, version) VALUES ('entry-2', 'p1', 'Second', 1);
      INSERT INTO event_participants VALUES ('event-1', 'entry-2', NULL), ('event-1', 'entry-1', 'private role');
      INSERT INTO scene_events (scene_id, event_id, incarnation_token) VALUES ('scene-1', 'event-1', '');
      INSERT INTO events (id, project_id, title, version) VALUES ('event-3', 'p1', 'Third', 1);
      INSERT INTO event_relations VALUES ('p1', 'event-1', 'event-2'), ('p1', 'event-3', 'event-1');
    `);
    const initial = await read();
    expect(statements.filter((sql) => sql.includes("UNION ALL"))).toHaveLength(
      1,
    );
    expect(statements).toHaveLength(4);
    expect(initial?.expected).toEqual({
      kind: "delete_event",
      participants: [
        { codexEntryId: "entry-1", role: "private role" },
        { codexEntryId: "entry-2", role: null },
      ],
      sceneLinks: [{ sceneId: "scene-1", linkIncarnation: "" }],
      effectEventIds: ["event-2"],
      causeEventIds: ["event-3"],
    });
    expect(JSON.parse(initial!.summary)).toEqual({
      v: 1,
      tool: "delete_event",
      count: 1,
      targets: [{ kind: "event", id: "event-1" }],
    });
    expect(initial?.basis).toEqual([
      { sourceKind: "event", sourceId: "event-1", version: "7" },
      {
        sourceKind: "event_delete_children",
        sourceId: "event-1",
        // cardFacts を足す前と同じ式（子の 4 つの集合だけ）で独立に計算した値。
        contentHash: createHash("sha256")
          .update(
            JSON.stringify({
              participants: [
                { codexEntryId: "entry-1", role: "private role" },
                { codexEntryId: "entry-2", role: null },
              ],
              sceneLinks: [{ sceneId: "scene-1", linkIncarnation: "" }],
              effectEventIds: ["event-2"],
              causeEventIds: ["event-3"],
            }),
          )
          .digest("hex"),
      },
    ]);
    sqlite.exec("PRAGMA reverse_unordered_selects = ON");
    expect({ ...(await read()), cardFacts: undefined }).toEqual({
      ...initial,
      cardFacts: undefined,
    });
    let previous = initial;
    for (const mutation of [
      "UPDATE event_participants SET role = '' WHERE codex_entry_id = 'entry-2'",
      "UPDATE scene_events SET incarnation_token = 'new'",
      "DELETE FROM event_relations WHERE cause_event_id = 'event-3'",
      "DELETE FROM event_relations WHERE effect_event_id = 'event-2'",
    ]) {
      sqlite.exec(mutation);
      const changed = await read();
      expect(changed?.baseVersions).toEqual([{ id: "event-1", version: 7 }]);
      expect(changed?.basis).not.toEqual(previous?.basis);
      expect(changed?.expected).not.toEqual(previous?.expected);
      previous = changed;
    }
  });

  it("keeps deletion before values and children from the main SELECT when later label reads change or fail", async () => {
    const { sqlite, readDb } = makeDb();
    sqlite.exec(`
      INSERT INTO codex_entries (id, project_id, name, version) VALUES
        ('entry-2', 'p1', 'Second character', 1), ('location', 'p1', 'Location', 1);
      INSERT INTO tree_nodes (id, project_id, title, version) VALUES ('reveal', 'p1', 'Reveal scene', 1);
      UPDATE events SET note = 'Stored note', kind = 'birth', precision = 'approx',
        start_granularity = 'time', end_granularity = 'day', start_time = 0, end_time = 3,
        start_minute = 75, end_minute = 135, primary_codex_id = 'entry-1',
        location_codex_id = 'location', reveal_scene_id = 'reveal' WHERE id = 'event-1';
      INSERT INTO event_participants VALUES ('event-1', 'entry-1', 'lead'), ('event-1', 'entry-2', NULL);
      INSERT INTO scene_events (scene_id, event_id, incarnation_token) VALUES ('scene-1', 'event-1', 'link');
      INSERT INTO event_relations VALUES ('p1', 'event-1', 'event-2'), ('p1', 'event-2', 'event-1');
    `);
    const request = requestFor("p1", "delete_event", { eventId: "event-1" });
    const baseline = await createAgentApprovalTargetReader({
      readDb,
      eventDeleteGate,
    })(request);
    const query = vi.fn<CoreReadDbClient>(async (...args) => {
      if (args[0].startsWith("SELECT id, name FROM codex_entries")) {
        sqlite.exec(`
          UPDATE events SET title = 'Later title', note = 'Later note', version = 99 WHERE id = 'event-1';
          UPDATE tree_nodes SET title = 'Later reveal title' WHERE id = 'reveal';
        `);
        throw new Error("label read failed");
      }
      return readDb(...args);
    });
    const result = await createAgentApprovalTargetReader({
      readDb: query,
      eventDeleteGate,
    })(request);
    expect(result).toEqual({
      ...baseline,
      cardFacts: {
        eventDelete: {
          eventTitle: "First event",
          before: {
            title: "First event",
            note: "Stored note",
            kind: "birth",
            precision: "approx",
            startGranularity: "time",
            endGranularity: "day",
            startTime: 0,
            endTime: 3,
            startMinute: 75,
            endMinute: 135,
            primaryCodexId: "entry-1",
            locationCodexId: "location",
            revealSceneId: "reveal",
          },
          participants: [
            { codexEntryId: "entry-1", role: "lead" },
            { codexEntryId: "entry-2", role: null },
          ],
          sceneIds: ["scene-1"],
          relations: [
            { causeEventId: "event-1", effectEventId: "event-2" },
            { causeEventId: "event-2", effectEventId: "event-1" },
          ],
          complete: true,
        },
        refLabels: new Map([
          ["entry-1", null],
          ["entry-2", null],
          ["location", null],
          ["scene-1", "Scene one"],
          ["reveal", "Later reveal title"],
          ["event-2", "Second event"],
        ]),
      },
    });
    expect(baseline?.cardFacts?.refLabels).toEqual(
      new Map([
        ["entry-1", "Character"],
        ["entry-2", "Second character"],
        ["location", "Location"],
        ["scene-1", "Scene one"],
        ["reveal", "Reveal scene"],
        ["event-2", "Second event"],
      ]),
    );
    expect(query).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["missing card row", () => []],
    ["duplicate card row", (value: unknown) => [value, value]],
    ["non-string card row", () => [42]],
    ["invalid JSON", () => ["{"]],
    ["missing fields", () => ['{"title":"Stored title"}']],
  ])("refuses a deletion with %s", async (_, replace) => {
    const { readDb } = makeDb();
    const invalid: CoreReadDbClient = async (...args) => {
      const { rows } = await readDb(...args);
      const eventRow = rows.find(([kind]) => kind === "event")!;
      const values = replace(rows.find(([kind]) => kind === "event_card")?.[2]);
      const total = values.length + 1;
      return {
        rows: [
          [...eventRow.slice(0, 3), total],
          ...values.map((value) => ["event_card", "event-1", value, total]),
        ],
      };
    };
    await expect(
      createAgentApprovalTargetReader({ readDb: invalid, eventDeleteGate })(
        requestFor("p1", "delete_event", { eventId: "event-1" }),
      ),
    ).resolves.toBeNull();
  });

  it("refuses a deletion when a stored integer field has the wrong type", async () => {
    const { sqlite, readDb } = makeDb();
    sqlite.exec("UPDATE events SET start_minute = 1.5 WHERE id = 'event-1'");
    await expect(
      createAgentApprovalTargetReader({ readDb, eventDeleteGate })(
        requestFor("p1", "delete_event", { eventId: "event-1" }),
      ),
    ).resolves.toBeNull();
  });

  it.each([
    "INSERT INTO event_participants VALUES ('event-1', 'entry-other', 'role')",
    "INSERT INTO scene_events (scene_id, event_id, incarnation_token) VALUES ('scene-other', 'event-1', '')",
    "INSERT INTO event_relations VALUES ('p1', 'event-1', 'event-other')",
    "INSERT INTO event_relations VALUES ('p1', 'event-other', 'event-1')",
    "INSERT INTO event_relations VALUES ('p2', 'event-1', 'event-2')",
  ])(
    "refuses an event deletion with an out-of-project child (%s)",
    async (insert) => {
      const { sqlite, readDb } = makeDb();
      sqlite.exec(insert);
      await expect(
        createAgentApprovalTargetReader({ readDb, eventDeleteGate })(
          requestFor("p1", "delete_event", { eventId: "event-1" }),
        ),
      ).resolves.toBeNull();
    },
  );

  it("reads past the durable summary's display limit and refuses an incomplete or failed read", async () => {
    const { sqlite, readDb } = makeDb();
    const request = requestFor("p1", "delete_event", { eventId: "event-1" });
    const read = (db: CoreReadDbClient) =>
      createAgentApprovalTargetReader({ readDb: db, eventDeleteGate })(request);
    const empty = await read(readDb);
    expect(empty?.expected).toEqual({
      kind: "delete_event",
      participants: [],
      sceneLinks: [],
      effectEventIds: [],
      causeEventIds: [],
    });
    for (let i = 0; i < 65; i++) {
      const id = `participant-${i}`;
      sqlite
        .prepare(
          "INSERT INTO codex_entries (id, project_id, name, version) VALUES (?, 'p1', '', 1)",
        )
        .run(id);
      sqlite
        .prepare("INSERT INTO event_participants VALUES ('event-1', ?, NULL)")
        .run(id);
    }
    const complete = await read(readDb);
    expect(
      complete?.expected?.kind === "delete_event" &&
        complete.expected.participants,
    ).toHaveLength(65);
    expect(complete?.summary).toEqual(empty?.summary);
    const partial: CoreReadDbClient = async (...args) => ({
      rows: (await readDb(...args)).rows.slice(0, -1),
    });
    expect(await read(partial)).toBeNull();
    expect(
      await read(() => Promise.reject(new Error("read timed out"))),
    ).toBeNull();
    const oversizedId = "é".repeat(129);
    sqlite
      .prepare(
        "INSERT INTO codex_entries (id, project_id, name, version) VALUES (?, 'p1', '', 1)",
      )
      .run(oversizedId);
    sqlite
      .prepare("INSERT INTO event_participants VALUES ('event-1', ?, NULL)")
      .run(oversizedId);
    expect(await read(readDb)).toBeNull();
  });

  it("reads every protected tool and emits only checked SQL", async () => {
    const db = makeDb();
    const readTarget = createAgentApprovalTargetReader({
      readDb: db.readDb,
      eventDeleteGate,
    });
    expect(AGENT_APPROVAL_PROTECTED_TOOLS.size).toBe(14);
    for (const toolName of AGENT_APPROVAL_PROTECTED_TOOLS) {
      await expect(
        readTarget(requestFor("p1", toolName, inputFor(toolName))),
      ).resolves.not.toBeNull();
    }
    expect(await readTarget(requestFor("p1", "not_protected", {}))).toBeNull();
    expect(db.statements).toHaveLength(10);
    expect(
      db.statements.every((sql) => checkReadSql(sql, MAIN_READ_TABLE_SET).ok),
    ).toBe(true);
  });

  it("reads the Codex card's before values and version in one checked SELECT", async () => {
    const { sqlite, readDb, statements } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const request = requestFor("p1", "update_codex_entry", { id: "entry-1" });
    const observation = {
      summary:
        '{"v":1,"tool":"update_codex_entry","count":1,"targets":[{"kind":"codex_entry","id":"entry-1"}]}',
      basis: [{ sourceKind: "codex_entry", sourceId: "entry-1", version: "3" }],
      baseVersions: [{ id: "entry-1", version: 3 }],
      expected: null,
    };
    await expect(readTarget(request)).resolves.toEqual({
      ...observation,
      cardFacts: {
        refLabels: new Map(),
        codexBefore: {
          id: "entry-1",
          name: "Character",
          summary: "",
          content: "{}",
          aliases: "[]",
        },
      },
    });
    expect(statements).toHaveLength(1);

    sqlite.exec(`
      UPDATE codex_entries SET summary = 'Stored summary', content = '{"type":"doc"}',
        aliases = '["Alias"]' WHERE id = 'entry-1';
    `);
    await expect(readTarget(request)).resolves.toEqual({
      ...observation,
      cardFacts: {
        refLabels: new Map(),
        codexBefore: {
          id: "entry-1",
          name: "Character",
          summary: "Stored summary",
          content: '{"type":"doc"}',
          aliases: '["Alias"]',
        },
      },
    });
    expect(statements).toHaveLength(2);
  });

  it("compares the Codex card's stored summary as plain text", async () => {
    const { sqlite, readDb } = makeDb();
    const summary = "テストの概要";
    sqlite
      .prepare("UPDATE codex_entries SET summary = ? WHERE id = 'entry-1'")
      .run(summaryDocFromPlain(summary));
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const tool = "update_codex_entry";
    const input = { id: "entry-1", summary };
    const observed = await readTarget(requestFor("p1", tool, input));
    expect(observed?.cardFacts?.codexBefore?.summary).toBe(summary);
    expect(
      buildAgentApprovalFieldsCard(tool, input, observed!.cardFacts!),
    ).toMatchObject({
      kind: "card",
      card: { fields: [] },
    });
  });

  it("reads the foreshadow card's before values and version in one checked SELECT", async () => {
    const { sqlite, readDb, statements } = makeDb();
    sqlite.exec(
      "UPDATE foreshadows SET abandoned = 1 WHERE id = 'foreshadow-1'",
    );
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const request = requestFor("p1", "update_foreshadow", {
      id: "foreshadow-1",
    });
    const observation = {
      summary:
        '{"v":1,"tool":"update_foreshadow","count":1,"targets":[{"kind":"foreshadow","id":"foreshadow-1"}]}',
      basis: [
        { sourceKind: "foreshadow", sourceId: "foreshadow-1", version: "4" },
      ],
      baseVersions: [{ id: "foreshadow-1", version: 4 }],
      expected: null,
    };
    await expect(readTarget(request)).resolves.toEqual({
      ...observation,
      cardFacts: {
        refLabels: new Map(),
        foreshadowBefore: {
          id: "foreshadow-1",
          title: "Foreshadow",
          intent: null,
          notes: null,
          loadBearing: null,
          payoffConfirmed: false,
          abandoned: true,
        },
      },
    });
    expect(statements).toHaveLength(1);

    sqlite.exec(`
      UPDATE foreshadows SET intent = 'Intent', notes = 'Notes', load_bearing = 'critical',
        payoff_confirmed = 1, abandoned = 0 WHERE id = 'foreshadow-1';
    `);
    await expect(readTarget(request)).resolves.toEqual({
      ...observation,
      cardFacts: {
        refLabels: new Map(),
        foreshadowBefore: {
          id: "foreshadow-1",
          title: "Foreshadow",
          intent: "Intent",
          notes: "Notes",
          loadBearing: "critical",
          payoffConfirmed: true,
          abandoned: false,
        },
      },
    });
    expect(statements).toHaveLength(2);
  });

  it.each(["name", "summary", "content", "aliases"])(
    "refuses to update Codex when %s is unreadable",
    async (column) => {
      const { sqlite, readDb } = makeDb();
      sqlite.exec(`UPDATE codex_entries SET ${column} = X'00'`);
      const readTarget = createAgentApprovalTargetReader({ readDb });
      await expect(
        readTarget(requestFor("p1", "update_codex_entry", { id: "entry-1" })),
      ).resolves.toBeNull();
    },
  );

  it.each([
    "title = X'00'",
    "intent = X'00'",
    "notes = X'00'",
    "load_bearing = X'00'",
    "payoff_confirmed = 2",
    "abandoned = -1",
  ])("refuses to update a foreshadow when %s", async (assignment) => {
    const { sqlite, readDb } = makeDb();
    sqlite.exec(`UPDATE foreshadows SET ${assignment}`);
    const readTarget = createAgentApprovalTargetReader({ readDb });
    await expect(
      readTarget(requestFor("p1", "update_foreshadow", { id: "foreshadow-1" })),
    ).resolves.toBeNull();
  });

  it.each([
    {
      tool: "create_codex_entry",
      field: "parentId",
      id: "entry-1",
      label: "Character",
      otherId: "entry-other",
      corrupt: "UPDATE codex_entries SET name = X'00' WHERE id = 'entry-1'",
    },
    {
      tool: "create_snippet",
      field: "sceneId",
      id: "scene-1",
      label: "Scene one",
      otherId: "scene-other",
      corrupt: "UPDATE tree_nodes SET title = X'00' WHERE id = 'scene-1'",
    },
  ])("looks up display-only reference labels for $tool", async (test) => {
    const { sqlite, readDb } = makeDb();
    const query = vi.fn(readDb);
    const readTarget = createAgentApprovalTargetReader({ readDb: query });
    const request = (id: unknown) =>
      requestFor("p1", test.tool, { [test.field]: id });
    const observation = {
      summary: JSON.stringify({ v: 1, tool: test.tool, count: 0, targets: [] }),
      basis: null,
      baseVersions: null,
      expected: null,
    };

    for (const invalidId of [undefined, "", 42, "é".repeat(129)]) {
      await expect(readTarget(request(invalidId))).resolves.toEqual({
        ...observation,
        cardFacts: { refLabels: new Map() },
      });
    }
    expect(query).not.toHaveBeenCalled();

    for (const [id, label] of [
      [test.id, test.label],
      ["missing", null],
      [test.otherId, null],
    ]) {
      query.mockClear();
      await expect(readTarget(request(id))).resolves.toEqual({
        ...observation,
        cardFacts: { refLabels: new Map([[id, label]]) },
      });
      expect(query).toHaveBeenCalledTimes(1);
    }

    sqlite.exec(test.corrupt);
    const unreadable = {
      ...observation,
      cardFacts: { refLabels: new Map([[test.id, null]]) },
    };
    await expect(readTarget(request(test.id))).resolves.toEqual(unreadable);
    query.mockRejectedValueOnce(new Error("read failed"));
    await expect(readTarget(request(test.id))).resolves.toEqual(unreadable);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it("does not resolve a folder as a snippet's scene", async () => {
    const { sqlite, readDb, statements } = makeDb();
    sqlite.exec(
      "UPDATE tree_nodes SET node_type = 'folder' WHERE id = 'scene-1'",
    );
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const result = await readTarget(
      requestFor("p1", "create_snippet", { sceneId: "scene-1" }),
    );
    expect(result?.cardFacts).toEqual({
      refLabels: new Map([["scene-1", null]]),
    });
    expect(statements).toHaveLength(1);
  });

  it("creates a foreshadow's card facts without reading", async () => {
    const readDb = vi.fn(makeDb().readDb);
    const readTarget = createAgentApprovalTargetReader({ readDb });
    await expect(
      readTarget(
        requestFor("p1", "create_foreshadow", inputFor("create_foreshadow")),
      ),
    ).resolves.toEqual({
      summary: '{"v":1,"tool":"create_foreshadow","count":0,"targets":[]}',
      basis: null,
      baseVersions: null,
      expected: null,
      cardFacts: { refLabels: new Map() },
    });
    expect(readDb).not.toHaveBeenCalled();
  });

  it("returns the same observation twice and changes basis when the target changes", async () => {
    const { sqlite, readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const read = (toolName: string, input: Record<string, unknown>) =>
      readTarget(requestFor("p1", toolName, input));

    const first = await read("update_codex_entry", { id: "entry-1" });
    expect(await read("update_codex_entry", { id: "entry-1" })).toEqual(first);
    sqlite.exec("UPDATE codex_entries SET version = 4 WHERE id = 'entry-1'");
    expect(
      (await read("update_codex_entry", { id: "entry-1" }))?.basis,
    ).not.toEqual(first?.basis);

    const linkAbsent = await read("stamp_scene_event", {
      sceneId: "scene-1",
      eventId: "event-1",
    });
    const sceneLinkLabels = new Map([
      ["scene-1", "Scene one"],
      ["event-1", "First event"],
    ]);
    expect(linkAbsent?.cardFacts).toEqual({
      refLabels: sceneLinkLabels,
      linkedBefore: false,
    });
    sqlite.exec(
      "INSERT INTO scene_events (scene_id, event_id, incarnation_token) VALUES ('scene-1', 'event-1', '')",
    );
    const linkPresent = await read("stamp_scene_event", {
      sceneId: "scene-1",
      eventId: "event-1",
    });
    expect(linkPresent?.expected).toMatchObject({
      kind: "scene_event_link",
      linkIncarnation: "",
    });
    expect(linkPresent?.cardFacts).toEqual({
      refLabels: sceneLinkLabels,
      linkedBefore: true,
    });
    expect(
      (await read("unstamp_scene_event", inputFor("unstamp_scene_event")))
        ?.cardFacts,
    ).toEqual(linkPresent?.cardFacts);
    expect(linkPresent?.basis).not.toEqual(linkAbsent?.basis);
    // 付け直し（有無と版は同じで識別子だけが違う）も basis に出る。再起動後の出し直しが照らす。
    sqlite.exec("UPDATE scene_events SET incarnation_token = 'relinked'");
    const relinked = await read("stamp_scene_event", {
      sceneId: "scene-1",
      eventId: "event-1",
    });
    expect(relinked?.basis).not.toEqual(linkPresent?.basis);
    sqlite.exec("UPDATE scene_events SET incarnation_token = ''");
    sqlite.exec("UPDATE events SET version = 8 WHERE id = 'event-1'");
    const linkVersionChanged = await read("stamp_scene_event", {
      sceneId: "scene-1",
      eventId: "event-1",
    });
    expect(linkVersionChanged?.basis).not.toEqual(linkPresent?.basis);
    sqlite.exec("UPDATE events SET version = 7 WHERE id = 'event-1'");
    sqlite.exec(
      "DELETE FROM scene_events WHERE scene_id = 'scene-1' AND event_id = 'event-1'",
    );
    const linkRemoved = await read("stamp_scene_event", {
      sceneId: "scene-1",
      eventId: "event-1",
    });
    expect(linkRemoved?.expected).toMatchObject({
      kind: "scene_event_link",
      linkIncarnation: null,
    });
    expect(linkRemoved?.basis).toEqual(linkAbsent?.basis);

    const relationAbsent = await read("add_event_relation", {
      causeEventId: "event-1",
      effectEventId: "event-2",
    });
    const relationLabels = new Map([
      ["event-1", "First event"],
      ["event-2", "Second event"],
    ]);
    expect(relationAbsent?.cardFacts).toEqual({
      refLabels: relationLabels,
      relatedBefore: false,
    });
    sqlite.exec(
      "INSERT INTO event_relations VALUES ('p1', 'event-1', 'event-2')",
    );
    const relationPresent = await read("add_event_relation", {
      causeEventId: "event-1",
      effectEventId: "event-2",
    });
    expect(relationPresent?.expected).toMatchObject({
      kind: "event_relation",
      related: true,
    });
    expect(relationPresent?.cardFacts).toEqual({
      refLabels: relationLabels,
      relatedBefore: true,
    });
    expect(
      (await read("remove_event_relation", inputFor("remove_event_relation")))
        ?.cardFacts,
    ).toEqual(relationPresent?.cardFacts);
    expect(relationPresent?.basis).not.toEqual(relationAbsent?.basis);
    sqlite.exec("UPDATE events SET version = 9 WHERE id = 'event-2'");
    const relationVersionChanged = await read("add_event_relation", {
      causeEventId: "event-1",
      effectEventId: "event-2",
    });
    expect(relationVersionChanged?.basis).not.toEqual(relationPresent?.basis);
    sqlite.exec("UPDATE events SET version = 8 WHERE id = 'event-2'");
    sqlite.exec(
      "DELETE FROM event_relations WHERE cause_event_id = 'event-1' AND effect_event_id = 'event-2'",
    );
    expect(
      (
        await read("add_event_relation", {
          causeEventId: "event-1",
          effectEventId: "event-2",
        })
      )?.basis,
    ).toEqual(relationAbsent?.basis);

    const treeBefore = await read("apply_ai_tree_plan", {
      ops: [{ op: "move", nodeId: "scene-1" }],
    });
    sqlite.exec("UPDATE tree_nodes SET version = 6 WHERE id = 'scene-1'");
    const treeAfter = await read("apply_ai_tree_plan", {
      ops: [{ op: "move", nodeId: "scene-1" }],
    });
    expect(treeAfter?.basis).not.toEqual(treeBefore?.basis);
  });

  it("rejects cross-project, missing, unsafe-version, and oversized-id targets", async () => {
    const { sqlite, readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    await expect(
      readTarget(requestFor("p1", "update_codex_entry", { id: "entry-other" })),
    ).resolves.toBeNull();
    await expect(
      readTarget(requestFor("p2", "update_codex_entry", { id: "entry-1" })),
    ).resolves.toBeNull();
    await expect(
      readTarget(requestFor("p1", "update_event", { eventId: "missing" })),
    ).resolves.toBeNull();
    await expect(
      readTarget(requestFor("p1", "update_event", { eventId: "event-other" })),
    ).resolves.toBeNull();
    await expect(
      readTarget(
        requestFor("p1", "update_codex_entry", { id: "x".repeat(257) }),
      ),
    ).resolves.toBeNull();
    await expect(
      readTarget(
        requestFor("p1", "update_codex_entry", { id: "é".repeat(129) }),
      ),
    ).resolves.toBeNull();
    sqlite.exec(
      "UPDATE events SET version = 9007199254740992 WHERE id = 'event-1'",
    );
    await expect(
      readTarget(requestFor("p1", "update_event", { eventId: "event-1" })),
    ).resolves.toBeNull();
  });

  it("requires both scene and event ends to belong to the requested project", async () => {
    const { readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    await expect(
      readTarget(
        requestFor("p1", "stamp_scene_event", {
          sceneId: "scene-1",
          eventId: "event-other",
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      readTarget(
        requestFor("p1", "add_event_relation", {
          causeEventId: "event-1",
          effectEventId: "event-other",
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      readTarget(
        requestFor("p1", "add_event_relation", {
          causeEventId: "event-1",
          effectEventId: "event-1",
        }),
      ),
    ).resolves.toBeNull();
  });

  it("keeps create-only tree plans empty and requires every changed node", async () => {
    const { readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    await expect(
      readTarget(
        requestFor("p1", "apply_ai_tree_plan", {
          ops: [
            { op: "create", tempId: "tmp:1", parentRef: null },
            { op: "create", tempId: "tmp:2", parentRef: "tmp:1" },
          ],
        }),
      ),
    ).resolves.toMatchObject({
      treeStateHash: expect.any(String),
      basis: null,
      baseVersions: null,
      expected: null,
    });
    await expect(
      readTarget(
        requestFor("p1", "apply_ai_tree_plan", {
          ops: [{ op: "move", nodeId: "missing-node" }],
        }),
      ),
    ).resolves.toBeNull();
    const tooMany = Array.from({ length: 2001 }, (_, i) => ({
      op: "rename",
      nodeId: `node-${i}`,
    }));
    await expect(
      readTarget(requestFor("p1", "apply_ai_tree_plan", { ops: tooMany })),
    ).resolves.toBeNull();
  });

  it("reads current tree values with versions and keeps reference labels separate", async () => {
    const { sqlite, readDb } = makeDb();
    insertNode(sqlite, "old-parent", "Old parent");
    insertNode(sqlite, "new-parent", "New parent");
    insertNode(sqlite, "sibling", "Sibling");
    sqlite.exec(
      "UPDATE tree_nodes SET parent_id = 'old-parent' WHERE id = 'scene-1'",
    );
    const query = vi.fn<CoreReadDbClient>(async (...args) => {
      if (args[0].startsWith("SELECT id, title FROM tree_nodes")) {
        sqlite.exec(`
          UPDATE tree_nodes SET title = 'Later scene', version = 6, parent_id = 'new-parent' WHERE id = 'scene-1';
          UPDATE tree_nodes SET title = 'Later old parent label' WHERE id = 'old-parent';
        `);
      }
      return readDb(...args);
    });
    const result = await createAgentApprovalTargetReader({ readDb: query })(
      requestFor("p1", "apply_ai_tree_plan", {
        ops: [
          {
            op: "move",
            nodeId: "scene-1",
            newParentRef: "new-parent",
            pos: { afterRef: "sibling" },
          },
          { op: "rename", nodeId: "scene-1", title: "Proposed title" },
          {
            op: "create",
            tempId: "tmp:1",
            parentRef: "scene-1",
            pos: { afterRef: "tmp:2" },
          },
          {
            op: "create",
            tempId: "tmp:2",
            parentRef: "new-parent",
            pos: { afterRef: "scene-other" },
          },
        ],
      }),
    );
    expect(result).toEqual({
      summary:
        '{"v":1,"tool":"apply_ai_tree_plan","count":1,"targets":[{"kind":"tree_node","id":"scene-1"}]}',
      treeStateHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      basis: [{ sourceKind: "tree_node", sourceId: "scene-1", version: "5" }],
      baseVersions: [{ id: "scene-1", version: 5 }],
      expected: null,
      cardFacts: {
        refLabels: new Map(),
        treeNodes: new Map([
          ["scene-1", { title: "Scene one", parentId: "old-parent" }],
          ["old-parent", { title: "Later old parent label", parentId: null }],
          ["new-parent", { title: "New parent", parentId: null }],
          ["sibling", { title: "Sibling", parentId: null }],
          ["scene-other", { title: null, parentId: null }],
        ]),
      },
    });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[1]).toEqual(["p1", "scene-1", "new-parent"]);
    expect(query.mock.calls[1]?.[1]).toEqual([
      "p1",
      "sibling",
      "old-parent",
      "scene-other",
    ]);
  });

  it("同じ題の移動先を区別し、移動先の版だけの変化は照合に含めない", async () => {
    const { sqlite, readDb } = makeDb();
    insertNode(sqlite, "folder-1", "Folder");
    insertNode(sqlite, "folder-2", "Folder");
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const read = (newParentRef: string) =>
      readTarget(
        requestFor("p1", "apply_ai_tree_plan", {
          ops: [{ op: "move", nodeId: "scene-1", newParentRef }],
        }),
      );
    const before = await read("folder-1");
    expect(before?.treeStateHash).toBeDefined();
    const other = await read("folder-2");
    expect(other?.treeStateHash).toBeDefined();
    expect(other?.treeStateHash).not.toBe(before?.treeStateHash);
    sqlite.exec("UPDATE tree_nodes SET version = 2 WHERE id = 'folder-1'");
    expect(await read("folder-1")).toEqual(before);
    expect(await read("scene-other")).toBeNull();
  });

  it.each([false, true])(
    "作成先の ID・題・親だけを照合し、別作品の作成先を拒む（混在: %s）",
    async (mixed) => {
      const { sqlite, readDb } = makeDb();
      insertNode(sqlite, "folder-1", "Folder");
      insertNode(sqlite, "folder-2", "Folder");
      const readTarget = createAgentApprovalTargetReader({ readDb });
      const read = (parentRef: string) =>
        readTarget(
          requestFor("p1", "apply_ai_tree_plan", {
            ops: [
              { op: "create", tempId: "tmp:1", parentRef },
              ...(mixed ? [{ op: "rename", nodeId: "scene-1" }] : []),
            ],
          }),
        );
      const before = await read("folder-1");
      expect(before?.treeStateHash).toBeDefined();
      expect(before?.baseVersions).toEqual(
        mixed ? [{ id: "scene-1", version: 5 }] : null,
      );
      expect((await read("folder-2"))?.treeStateHash).not.toBe(
        before?.treeStateHash,
      );
      sqlite.exec("UPDATE tree_nodes SET version = 2 WHERE id = 'folder-1'");
      expect(await read("folder-1")).toEqual(before);
      for (const change of [
        "parent_id = 'folder-2'",
        "parent_id = NULL, title = 'Changed'",
      ]) {
        sqlite.exec(`UPDATE tree_nodes SET ${change} WHERE id = 'folder-1'`);
        const after = await read("folder-1");
        expect(after?.treeStateHash).toBeDefined();
        expect(after?.treeStateHash).not.toBe(before?.treeStateHash);
        expect(after?.basis).toEqual(before?.basis);
      }
      expect(await read("scene-other")).toBeNull();
    },
  );

  it("作成だけの案でも作成先を読めなければ拒む", async () => {
    const query = vi.fn(makeDb().readDb);
    const readTarget = createAgentApprovalTargetReader({ readDb: query });
    const request = requestFor("p1", "apply_ai_tree_plan", {
      ops: [{ op: "create", tempId: "tmp:1", parentRef: "scene-1" }],
    });
    await expect(readTarget(request)).resolves.toEqual({
      summary: '{"v":1,"tool":"apply_ai_tree_plan","count":0,"targets":[]}',
      treeStateHash: expect.any(String),
      basis: null,
      baseVersions: null,
      expected: null,
      cardFacts: {
        refLabels: new Map(),
        treeNodes: new Map([
          ["scene-1", { title: "Scene one", parentId: null }],
        ]),
      },
    });
    query.mockRejectedValueOnce(new Error("parent read failed"));
    await expect(readTarget(request)).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
    await expect(
      readTarget(requestFor("p1", "apply_ai_tree_plan", { ops: [null] })),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("collapses tree basis at 65 rows and when 64 rows exceed 32 KiB", async () => {
    const { sqlite, readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const ids65 = Array.from({ length: 65 }, (_, i) => `node-${i}`);
    for (const id of ids65) insertNode(sqlite, id);
    const target65 = await readTarget(
      requestFor("p1", "apply_ai_tree_plan", {
        ops: ids65.map((nodeId) => ({ op: "move", nodeId })),
      }),
    );
    expect(target65?.basis).toHaveLength(1);
    expect(target65?.basis?.[0]?.sourceKind).toBe("tree_node_set");
    expect(target65?.baseVersions).toHaveLength(65);

    const longIds = Array.from(
      { length: 64 },
      (_, i) => `${"\\".repeat(250)}${String(i).padStart(6, "0")}`,
    );
    expect(
      new TextEncoder().encode(
        JSON.stringify(
          longIds.map((id) => ({
            sourceKind: "tree_node",
            sourceId: id,
            version: "1",
          })),
        ),
      ).byteLength,
    ).toBeGreaterThan(32 * 1024);
    for (const id of longIds) insertNode(sqlite, id);
    const target32k = await readTarget(
      requestFor("p1", "apply_ai_tree_plan", {
        ops: longIds.map((nodeId) => ({ op: "rename", nodeId })),
      }),
    );
    expect(target32k?.basis).toHaveLength(1);
    expect(target32k?.basis?.[0]?.sourceKind).toBe("tree_node_set");
    expect(target32k?.baseVersions).toHaveLength(64);
  });

  it("never puts a stored name into the target of any tool", async () => {
    const { sqlite, readDb } = makeDb();
    sqlite.exec(`
      UPDATE codex_entries SET name = 'zz-stored-name';
      UPDATE foreshadows SET title = 'zz-stored-name';
      UPDATE events SET title = 'zz-stored-name';
      UPDATE tree_nodes SET title = 'zz-stored-name';
    `);
    const readTarget = createAgentApprovalTargetReader({
      readDb,
      eventDeleteGate,
    });
    for (const toolName of AGENT_APPROVAL_PROTECTED_TOOLS) {
      const result = await readTarget(
        requestFor("p1", toolName, inputFor(toolName)),
      );
      expect(result, toolName).not.toBeNull();
      expect(
        JSON.stringify({ ...result, cardFacts: undefined }),
        toolName,
      ).not.toContain("zz-stored-name");
    }
  });

  it("bounds summaries with many escaped node ids", async () => {
    const { sqlite, readDb } = makeDb();
    const readTarget = createAgentApprovalTargetReader({ readDb });
    const ids = Array.from(
      { length: 60 },
      (_, i) => `${"\u0001".repeat(250)}${String(i).padStart(6, "0")}`,
    );
    for (const id of ids) insertNode(sqlite, id);
    const result = await readTarget(
      requestFor("p1", "apply_ai_tree_plan", {
        ops: ids.map((nodeId) => ({ op: "move", nodeId })),
      }),
    );
    expect(result).not.toBeNull();
    expect(
      new TextEncoder().encode(result!.summary).byteLength,
    ).toBeLessThanOrEqual(64 * 1024);
    const parsed = JSON.parse(result!.summary) as {
      count: number;
      targets: { kind: string; id: string }[];
      omitted: number;
    };
    expect(parsed.count).toBe(60);
    expect(parsed.targets.length).toBeLessThanOrEqual(50);
    expect(parsed.targets.length + parsed.omitted).toBe(60);
    expect(Object.keys(parsed.targets[0]!)).toEqual(["kind", "id"]);
  });

  it("passes the same reader observation through the real exchange to pending for all 14 tools", async () => {
    const { readDb } = makeDb();
    // 製品と同じく、参加者の予告の口を持つ読み手にする（参加者の hash が無いと開かない）。
    const readTarget = createAgentApprovalTargetReader({
      readDb,
      eventDeleteGate,
      eventPreviews: {
        backend: {
          agentEventParticipantsPreview: vi
            .fn()
            .mockResolvedValue(JSON.stringify(participantsPreview)),
        },
      },
    });
    for (const toolName of AGENT_APPROVAL_PROTECTED_TOOLS) {
      const modelInput = inputFor(toolName);
      const observed = await readTarget(requestFor("p1", toolName, modelInput));
      expect(observed).not.toBeNull();
      const runId = `run-${toolName}`;
      const callId = `call-${toolName}`;
      const interactionId = `interaction-${toolName}`;
      const port = new FakeAgentRunApprovalPort();
      let version = port.createRunningRun(runId).version;
      const run: AgentApprovalRunHandle = {
        runId,
        async transact<T extends AgentRunState>(
          op: (version: number) => Promise<T>,
        ): Promise<T> {
          const state = await op(version);
          version = state.version;
          return state;
        },
      };
      const controller = new AbortController();
      const request: AgentApprovalRequest = {
        senderId: 11,
        projectId: "p1",
        executionId: `execution-${toolName}`,
        chatMessageId: `message-${toolName}`,
        toolCallId: callId,
        toolName,
        model: "test-model",
        modelInput,
        observed,
        run,
        signal: controller.signal,
      };
      const entry: AgentRunLedgerEntry = {
        toolCallId: callId,
        name: toolName,
        canonicalArgs: modelInput,
        argsDigest: "digest",
        executionId: request.executionId,
        chatMessageId: request.chatMessageId,
        mainOwnedProvenanceId: "",
        model: "test-model",
        capabilityState: "not_issued",
        executionState: "pending",
      };
      await port.appendToolCalls(runId, [entry]);
      let pendingSeen = false;
      const dependencies: AgentApprovalExchangeDependencies<{
        readonly mainOwnedProvenanceId: string;
      }> = {
        port,
        acquireWait: () => () => undefined,
        isPolicyAllowed: () => true,
        inputDigest: () => "digest",
        readTarget,
        prepareCapability: () => null,
        onPending: () => {
          pendingSeen = true;
        },
        setTimer: () => () => undefined,
        newId: () => interactionId,
      };
      const exchange = createAgentApprovalExchange(dependencies);
      const completion = exchange.request(request);
      await vi.waitFor(() => expect(pendingSeen).toBe(true));
      expect(port.readInteraction(interactionId)?.status).toBe("pending");
      expect(
        port.readToolCall(runId, {
          executionId: request.executionId,
          toolCallId: callId,
        }),
      ).toMatchObject({
        capabilityState: "awaiting_approval",
        executionState: "pending",
      });
      controller.abort();
      await expect(completion).resolves.toMatchObject({ kind: "aborted" });
    }
  });
});
