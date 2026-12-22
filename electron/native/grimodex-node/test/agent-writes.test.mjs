// agent_writes napi 写像の tracked-write roundtrip (Electron 移行 Phase 3 バッチ1)。
//
// grimodex-db::agent_writes を Tauri と共用する napi 写像を、ビルド済み
// grimodex-node.node に対して end-to-end で検証する。Rust 単体テスト (21件) が
// ロジックを網羅するため、ここは **napi 境界** に集中する:
//   - payload (authorship_spans の i64 from/to_pos 含む) の from_wire deserialize。
//   - BEGIN IMMEDIATE → entity + authorship_spans + undo_journal + change_events →
//     commit_or_rollback が 1 トランザクションで閉じること (with_conn 経路)。
//   - AgentWriteResult (camelCase: entityId/version/changeEventUid/undoJournalId) の
//     serialize。
//
// 実行: pnpm napi:build 後に `pnpm --dir electron/native/grimodex-node test`。

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { Backend } = require(join(here, "..", "grimodex-node.node"));

const root = mkdtempSync(join(tmpdir(), "grimodex-node-agent-"));
process.on("exit", () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    // The native Backend can release its SQLite handle after exit listeners
    // on Windows, so fixture cleanup is best-effort there.
    if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
  }
});

const backend = new Backend(join(root, "app-data"));

// Background workspace maintenance can still be writing under the workspace
// when the exit hook removes the root (ENOTEMPTY); prove Closed before that.
after(async () => {
  const wire = await backend.shutdownWorkspaceLifecycle();
  assert.equal(
    JSON.parse(wire).status,
    "closed",
    "Native cleanup must prove Closed",
  );
});
const PROJECT = "default-project"; // migrate seed（'character' codex_type も seed 済み）

function canonical(requestId, origin = "human") {
  const isInteractiveAgent = origin === "ai-apply";
  return {
    requestId,
    projectId: PROJECT,
    sessionId: `${requestId}:session`,
    eventUid: `${requestId}:event`,
    origin,
    authorityRoute: isInteractiveAgent
      ? "interactive-agent-command"
      : "human-direct",
    caller: isInteractiveAgent ? "chat-tool-executor" : "manual-wrapper",
    controls: isInteractiveAgent
      ? [
          "knowledge-write-policy",
          "stable-request-id",
          "agent-provenance",
          "field-authority",
          "typed-writer",
          "occ",
          "undo-journal",
          "change-event",
          "change-feed",
        ]
      : [
          "runtime-policy",
          "actor-context",
          "typed-writer",
          "occ",
          "change-event",
          "change-feed",
        ],
    provenance: isInteractiveAgent
      ? {
          requestId,
          traceId: `${requestId}:trace`,
          executionId: `${requestId}:execution`,
          mainOwnedProvenanceId: `${requestId}:main-provenance`,
        }
      : null,
    writesAuthorityProtectedField: false,
    originalTransactionId: null,
    undoJournalId: null,
  };
}

async function rows(sql, params = []) {
  return JSON.parse(await backend.dbExecute(sql, params, "all")).rows;
}

async function writeCounts() {
  const result = await rows(`
    SELECT
      (SELECT COUNT(*) FROM codex_entries) AS codex_entries,
      (SELECT COUNT(*) FROM undo_journal) AS undo_journal,
      (SELECT COUNT(*) FROM change_events) AS change_events,
      (SELECT COUNT(*) FROM narrative_change_transactions) AS feed_transactions
  `);
  return result[0];
}

test("workspace 未オープンの agentCodexCreate は 'No workspace is open' で reject", async () => {
  await assert.rejects(
    backend.agentCodexCreate({
      ...canonical("unopened-codex-create", "ai-apply"),
      projectId: PROJECT,
      sessionId: "s1",
      typeSlug: "character",
      name: "x",
      authorshipSpans: [],
    }),
    (err) => {
      assert.match(String(err.message), /No workspace is open/);
      return true;
    },
  );
});

test("agentCodexCreate: tracked write が AgentWriteResult を返し entity+span+change_event を書く", async () => {
  await backend.openWorkspace(join(root, "ws"));

  const payload = {
    ...canonical("agent-tool:codex-napi-request-1", "ai-apply"),
    requestId: "agent-tool:codex-napi-request-1",
    entryId: "codex-napi-entity-attempt-1",
    projectId: PROJECT,
    sessionId: "sess-1",
    typeSlug: "character",
    name: "主人公",
    summary: "説明文",
    content: "{}",
    // authorship_spans の from/to_pos は i64（JSON 往復で REAL に化けないこと）。
    authorshipSpans: [{ fromPos: 0, toPos: 4, source: "ai", model: "gpt" }],
  };
  const res = JSON.parse(await backend.agentCodexCreate(payload));
  // AgentWriteResult は camelCase。
  assert.equal(typeof res.entityId, "string");
  assert.equal(res.version, 1);
  assert.equal(typeof res.changeEventUid, "string");
  assert.equal(typeof res.undoJournalId, "string");
  assert.equal(res.undoJournalId, payload.requestId);
  assert.notEqual(res.entityId, payload.requestId);

  // entity が version=1 で永続。
  const entry = await rows(
    "SELECT name, version FROM codex_entries WHERE id = ?",
    [res.entityId],
  );
  assert.equal(entry[0].name, "主人公");
  assert.equal(entry[0].version, 1);

  // authorship_span の i64 座標が保存されている。
  const spans = await rows(
    "SELECT from_pos, to_pos FROM authorship_spans WHERE codex_entry_id = ?",
    [res.entityId],
  );
  assert.equal(spans.length, 1);
  assert.equal(spans[0].from_pos, 0);
  assert.equal(spans[0].to_pos, 4);

  // 同一トランザクションで change_event + undo_journal が書かれている。
  const ce = await rows(
    "SELECT COUNT(*) AS n FROM change_events WHERE event_uid = ?",
    [res.changeEventUid],
  );
  assert.equal(ce[0].n, 1);
  const uj = await rows(
    "SELECT op_kind, entity_id FROM undo_journal WHERE id = ?",
    [res.undoJournalId],
  );
  assert.equal(uj[0].op_kind, "create");
  assert.equal(uj[0].entity_id, res.entityId);

  const retry = JSON.parse(
    await backend.agentCodexCreate({
      ...payload,
      sessionId: "sess-1-after-restart",
      eventUid: "agent-tool:codex-napi-retry-event",
    }),
  );
  assert.deepEqual(
    retry,
    res,
    "same requestId returns the original result despite fresh transport identity",
  );
  await assert.rejects(
    backend.agentCodexCreate({ ...payload, name: "別人" }),
    /AGENT_CODEX_CREATE_IDEMPOTENCY_CONFLICT/,
  );
});

test("agentCodexCreate: N-API authority rejection leaves write tables unchanged", async () => {
  const invalidCaller = {
    ...canonical("napi-invalid-authority-caller", "ai-apply"),
    caller: "background-maintenance-v2",
    entryId: "napi-invalid-authority-caller-entry",
    typeSlug: "character",
    name: "invalid caller",
    content: "{}",
    authorshipSpans: [],
  };
  const beforeInvalidCaller = await writeCounts();
  await assert.rejects(
    backend.agentCodexCreate(invalidCaller),
    /Forbidden caller/,
  );
  assert.deepEqual(await writeCounts(), beforeInvalidCaller);

  const missingControl = {
    ...canonical("napi-missing-authority-control", "ai-apply"),
    controls: [],
    entryId: "napi-missing-authority-control-entry",
    typeSlug: "character",
    name: "missing control",
    content: "{}",
    authorshipSpans: [],
  };
  const beforeMissingControl = await writeCounts();
  await assert.rejects(
    backend.agentCodexCreate(missingControl),
    /Missing required control/,
  );
  assert.deepEqual(await writeCounts(), beforeMissingControl);
});

test("agentCodexMutate: N-API authority is enforced and recorded in the canonical event", async () => {
  const invalidCaller = {
    ...canonical("napi-codex-mutate-invalid", "ai-apply"),
    caller: "background-maintenance-v2",
    operation: "detail.definition.create",
    definitionId: "napi-codex-mutate-invalid-definition",
    typeSlug: "character",
    name: "invalid caller",
    fieldType: "text",
    sortOrder: 1,
    includeInContext: 1,
  };
  const beforeInvalidCaller = await writeCounts();
  await assert.rejects(
    backend.agentCodexMutate(invalidCaller),
    /Forbidden caller/,
  );
  assert.deepEqual(await writeCounts(), beforeInvalidCaller);

  const payload = {
    ...canonical("napi-codex-mutate-authority", "ai-apply"),
    operation: "detail.definition.create",
    definitionId: "napi-codex-mutate-authority-definition",
    typeSlug: "character",
    name: "authority evidence",
    fieldType: "text",
    sortOrder: 2,
    includeInContext: 1,
  };
  const result = JSON.parse(await backend.agentCodexMutate(payload));
  assert.equal(result.entityId, payload.definitionId);
  const event = await rows(
    "SELECT payload FROM change_events WHERE event_uid = ?",
    [payload.eventUid],
  );
  const eventPayload = JSON.parse(event[0].payload);
  assert.equal(eventPayload.authorityRoute, "interactive-agent-command");
  assert.equal(eventPayload.authorityCaller, "chat-tool-executor");
  assert.equal(eventPayload.authorityEvidence.validated, true);
});

test("agentCodexMutate creates a Detail Definition and semantic binding atomically", async () => {
  const created = JSON.parse(
    await backend.agentCodexMutate({
      ...canonical("preset-semantic-create", "ai-apply"),
      operation: "detail.definition.create",
      projectId: PROJECT,
      sessionId: "preset-semantic-session",
      surface: "manual",
      definitionId: "definition-semantic-napi",
      typeSlug: "character",
      name: "Role",
      fieldType: "dropdown",
      sortOrder: 1,
      includeInContext: 1,
      semanticBinding: {
        id: "binding-semantic-napi",
        facetKey: "role.current",
        projectionKind: "enum",
        temporalPolicy: "base-and-phase",
        source: "preset",
        confirmed: false,
      },
    }),
  );
  assert.equal(created.entityId, "definition-semantic-napi");
  assert.equal(created.version, 0);

  const binding = await rows(
    `SELECT project_id, definition_id, facet_key, projection_kind,
            temporal_policy, source, confirmed, version
       FROM codex_detail_semantic_bindings WHERE id = ?`,
    ["binding-semantic-napi"],
  );
  assert.deepEqual(binding, [
    {
      project_id: PROJECT,
      definition_id: "definition-semantic-napi",
      facet_key: "role.current",
      projection_kind: "enum",
      temporal_policy: "base-and-phase",
      source: "preset",
      confirmed: 0,
      version: 0,
    },
  ]);

  await assert.rejects(
    backend.agentCodexMutate({
      ...canonical("preset-semantic-conflict", "ai-apply"),
      operation: "detail.definition.create",
      projectId: PROJECT,
      sessionId: "preset-semantic-session",
      surface: "manual",
      definitionId: "definition-semantic-rolled-back-napi",
      typeSlug: "character",
      name: "Duplicate semantic binding id",
      fieldType: "text",
      sortOrder: 2,
      includeInContext: 1,
      semanticBinding: {
        id: "binding-semantic-napi",
        facetKey: "goal.active",
        projectionKind: "summary-text",
        temporalPolicy: "phase-on-durable-change",
        source: "preset",
        confirmed: false,
      },
    }),
  );
  assert.deepEqual(
    await rows("SELECT id FROM codex_detail_definitions WHERE id = ?", [
      "definition-semantic-rolled-back-napi",
    ]),
    [],
  );
});

test("snippet / agent foreshadow / event request IDs are idempotent through napi", async () => {
  const snippet = {
    ...canonical("agent-tool:snippet-napi-request-1", "ai-apply"),
    requestId: "agent-tool:snippet-napi-request-1",
    snippetId: "snippet-napi-entity-attempt-1",
    projectId: PROJECT,
    sessionId: "sess-1",
    title: "抜粋",
    content: "{}",
    authorshipSpans: [],
  };
  const snippetFirst = JSON.parse(await backend.agentSnippetCreate(snippet));
  assert.equal(snippetFirst.undoJournalId, snippet.requestId);
  assert.equal(snippetFirst.changeEventUid, snippet.eventUid);
  const snippetEvent = (
    await rows("SELECT payload FROM change_events WHERE event_uid = ?", [
      snippet.eventUid,
    ])
  )[0];
  const snippetEventPayload = JSON.parse(snippetEvent.payload);
  assert.equal(snippetEventPayload.authorityRoute, "interactive-agent-command");
  assert.equal(snippetEventPayload.authorityEvidence.validated, true);
  assert.notEqual(snippetFirst.entityId, snippet.requestId);
  assert.deepEqual(
    JSON.parse(
      await backend.agentSnippetCreate({
        ...snippet,
        snippetId: "snippet-napi-entity-attempt-2",
      }),
    ),
    snippetFirst,
  );
  await assert.rejects(
    backend.agentSnippetCreate({ ...snippet, title: "別の抜粋" }),
    /AGENT_SNIPPET_CREATE_IDEMPOTENCY_CONFLICT/,
  );

  const foreshadow = {
    ...canonical("agent-tool:foreshadow-napi-request-1", "ai-apply"),
    requestId: "agent-tool:foreshadow-napi-request-1",
    foreshadowId: "foreshadow-napi-entity-attempt-1",
    projectId: PROJECT,
    sessionId: "sess-1",
    title: "刻印",
    intent: null,
    notes: null,
    loadBearing: "critical",
    secret: false,
  };
  const invalidForeshadowCaller = {
    ...foreshadow,
    ...canonical("agent-tool:foreshadow-napi-invalid", "ai-apply"),
    requestId: "agent-tool:foreshadow-napi-invalid",
    foreshadowId: "foreshadow-napi-invalid-caller",
    caller: "background-maintenance-v2",
  };
  const beforeInvalidForeshadow = await writeCounts();
  await assert.rejects(
    backend.agentForeshadowCreate(invalidForeshadowCaller),
    /Forbidden caller/,
  );
  assert.deepEqual(await writeCounts(), beforeInvalidForeshadow);

  const foreshadowFirst = JSON.parse(
    await backend.agentForeshadowCreate(foreshadow),
  );
  assert.equal(foreshadowFirst.undoJournalId, foreshadow.requestId);
  assert.equal(foreshadowFirst.changeEventUid, foreshadow.eventUid);
  assert.notEqual(foreshadowFirst.entityId, foreshadow.requestId);
  const foreshadowRow = await rows(
    "SELECT secret FROM foreshadows WHERE id = ?",
    [foreshadowFirst.entityId],
  );
  assert.equal(foreshadowRow[0].secret, 0);
  const foreshadowEvent = await rows(
    "SELECT payload FROM change_events WHERE event_uid = ?",
    [foreshadowFirst.changeEventUid],
  );
  const foreshadowEventPayload = JSON.parse(foreshadowEvent[0].payload);
  assert.equal(
    foreshadowEventPayload.authorityRoute,
    "interactive-agent-command",
  );
  assert.equal(foreshadowEventPayload.authorityCaller, "chat-tool-executor");
  assert.equal(foreshadowEventPayload.authorityEvidence.validated, true);

  const foreshadowUpdate = {
    ...canonical("agent-tool:foreshadow-update-napi-request-1", "ai-apply"),
    projectId: PROJECT,
    sessionId: "sess-update-1",
    foreshadowId: foreshadowFirst.entityId,
    baseVersion: 0,
    title: "刻印（更新）",
    intent: null,
    notes: null,
    loadBearing: "critical",
    payoffConfirmed: null,
    abandoned: null,
  };
  const foreshadowUpdateResult = JSON.parse(
    await backend.agentForeshadowUpdate(foreshadowUpdate),
  );
  assert.equal(
    foreshadowUpdateResult.changeEventUid,
    foreshadowUpdate.eventUid,
  );
  const foreshadowUpdateEvent = await rows(
    "SELECT payload FROM change_events WHERE event_uid = ?",
    [foreshadowUpdate.eventUid],
  );
  const foreshadowUpdateEventPayload = JSON.parse(
    foreshadowUpdateEvent[0].payload,
  );
  assert.equal(
    foreshadowUpdateEventPayload.authorityRoute,
    "interactive-agent-command",
  );
  assert.equal(foreshadowUpdateEventPayload.authorityEvidence.validated, true);
  const beforeSecretUpdate = await writeCounts();
  await assert.rejects(
    backend.agentForeshadowUpdate({
      ...foreshadowUpdate,
      ...canonical("agent-tool:foreshadow-update-napi-secret", "ai-apply"),
      projectId: PROJECT,
      sessionId: "sess-update-secret",
      baseVersion: 1,
      requestId: "agent-tool:foreshadow-update-napi-secret",
      eventUid: "agent-tool:foreshadow-update-napi-secret:event",
      secret: true,
    }),
    /secret is no longer supported: foreshadows cannot be hidden from the AI/,
  );
  assert.deepEqual(await writeCounts(), beforeSecretUpdate);
  await assert.rejects(
    backend.agentForeshadowUpdate({
      ...foreshadowUpdate,
      ...canonical("agent-tool:foreshadow-update-napi-invalid", "ai-apply"),
      projectId: PROJECT,
      sessionId: "sess-update-invalid",
      foreshadowId: foreshadowFirst.entityId,
      baseVersion: 1,
      requestId: "agent-tool:foreshadow-update-napi-invalid",
      eventUid: "agent-tool:foreshadow-update-napi-invalid:event",
      caller: "background-maintenance-v2",
    }),
    /Forbidden caller/,
  );
  assert.deepEqual(
    JSON.parse(
      await backend.agentForeshadowCreate({
        ...foreshadow,
        foreshadowId: "foreshadow-napi-entity-attempt-2",
      }),
    ),
    foreshadowFirst,
  );
  await assert.rejects(
    backend.agentForeshadowCreate({ ...foreshadow, title: "別の刻印" }),
    /AGENT_FORESHADOW_CREATE_IDEMPOTENCY_CONFLICT/,
  );

  const event = {
    ...canonical("agent-tool:event-napi-request-1", "ai-apply"),
    eventId: "event-napi-entity-attempt-1",
    startTime: 0,
    title: "到着",
  };
  const eventFirst = JSON.parse(await backend.agentEventCreate(event));
  assert.equal(eventFirst.undoJournalId, event.requestId);
  assert.notEqual(eventFirst.entityId, event.requestId);
  assert.deepEqual(
    JSON.parse(
      await backend.agentEventCreate({
        ...event,
        eventId: "event-napi-entity-attempt-2",
      }),
    ),
    eventFirst,
  );
  await assert.rejects(
    backend.agentEventCreate({ ...event, title: "出発" }),
    /AGENT_EVENT_CREATE_IDEMPOTENCY_CONFLICT/,
  );
  await assert.rejects(
    backend.agentEventCreate({
      projectId: PROJECT,
      sessionId: "sess-missing-event-request",
      title: "missing request",
    }),
    /requestId|request_id/,
  );
  await assert.rejects(
    backend.agentSceneEventLink({
      projectId: PROJECT,
      sessionId: "sess-missing-scene-link-request",
      sceneId: "scene-missing",
      eventId: "event-missing",
    }),
    /requestId|request_id/,
  );
  await assert.rejects(
    backend.agentEventRelationAdd({
      projectId: PROJECT,
      sessionId: "sess-missing-relation-request",
      causeEventId: "event-a",
      effectEventId: "event-b",
    }),
    /requestId|request_id/,
  );
});

test("manual Snippet CRUD crosses napi through one canonical transaction per write", async () => {
  const identity = (requestId) => canonical(requestId, "human");
  const createPayload = {
    ...identity("manual-snippet-create-napi"),
    snippetId: "manual-snippet-napi",
    title: "Manual",
    content: "{}",
    tagsCache: null,
    contentSource: "human",
    sceneId: null,
    sourceChatMessageId: null,
    canonicalPayload: { title: "Manual", sceneId: null },
  };
  const created = JSON.parse(await backend.snippetCreate(createPayload));
  assert.deepEqual(
    JSON.parse(
      await backend.snippetCreate({
        ...createPayload,
        sessionId: "manual-snippet-create-retry-session",
        eventUid: "manual-snippet-create-retry-event",
      }),
    ),
    created,
  );
  assert.equal(created.entityId, createPayload.snippetId);
  assert.equal(created.version, 1);

  const updated = JSON.parse(
    await backend.snippetUpdate({
      ...identity("manual-snippet-update-napi"),
      snippetId: createPayload.snippetId,
      baseVersion: created.version,
      title: "Updated",
      canonicalPayload: { fields: ["title"] },
    }),
  );
  assert.equal(updated.version, 2);

  const deleted = JSON.parse(
    await backend.snippetDelete({
      ...identity("manual-snippet-delete-napi"),
      snippetId: createPayload.snippetId,
      baseVersion: updated.version,
      canonicalPayload: { title: "Updated" },
    }),
  );
  assert.equal(deleted.version, 2);
  assert.deepEqual(
    await rows(
      `SELECT
         (SELECT COUNT(*) FROM snippets WHERE id = ?) AS domain_count,
         (SELECT COUNT(*) FROM undo_journal
           WHERE id IN (?, ?, ?)) AS journal_count,
         (SELECT COUNT(*) FROM narrative_change_transactions
           WHERE request_id IN (?, ?, ?)) AS feed_count`,
      [
        createPayload.snippetId,
        createPayload.requestId,
        "manual-snippet-update-napi",
        "manual-snippet-delete-napi",
        createPayload.requestId,
        "manual-snippet-update-napi",
        "manual-snippet-delete-napi",
      ],
    ),
    [{ domain_count: 0, journal_count: 3, feed_count: 3 }],
  );
});

test("agentEventSetParticipants preserves canonical authority evidence through napi", async () => {
  const codex = JSON.parse(
    await backend.agentCodexCreate({
      ...canonical("agent-tool:participant-codex", "ai-apply"),
      entryId: "participant-codex-napi",
      typeSlug: "character",
      name: "参加者",
      summary: null,
      content: "{}",
      authorshipSpans: [],
    }),
  );
  const event = JSON.parse(
    await backend.agentEventCreate({
      ...canonical("agent-tool:participant-event", "ai-apply"),
      eventId: "participant-event-napi",
      startTime: 0,
      title: "参加者証跡",
    }),
  );
  const updated = JSON.parse(
    await backend.agentEventSetParticipants({
      ...canonical("agent-tool:participant-set", "ai-apply"),
      eventId: event.entityId,
      baseVersion: event.version,
      codexEntryIds: [codex.entityId],
      participantRoles: ["lead"],
    }),
  );
  assert.equal(updated.entityId, event.entityId);
  assert.equal(updated.version, event.version + 1);

  const eventRow = await rows(
    "SELECT payload FROM change_events WHERE event_uid = ?",
    ["agent-tool:participant-set:event"],
  );
  const eventPayload = JSON.parse(eventRow[0].payload);
  assert.equal(eventPayload.authorityRoute, "interactive-agent-command");
  assert.equal(eventPayload.authorityCaller, "chat-tool-executor");
  assert.equal(eventPayload.authorityEvidence.validated, true);
});

for (const caller of ["undo-redo-command", "history-controller"]) {
  test(`${caller}: Codex の作成取り消しの拒否コードが N-API の message の先頭に来る`, async () => {
    const id = `codex-history-guard:${caller}`;
    const created = JSON.parse(
      await backend.agentCodexCreate({
        ...canonical(`agent-tool:${id}`, "ai-apply"),
        entryId: id,
        typeSlug: "character",
        name: "Fixture",
        content: "{}",
        authorshipSpans: [],
      }),
    );
    const event = JSON.parse(
      await backend.agentEventCreate({
        ...canonical(`agent-tool:event:${id}`, "ai-apply"),
        eventId: `event:${id}`,
        startTime: 0,
        title: "Fixture",
      }),
    );
    await backend.agentEventSetParticipants({
      ...canonical(`agent-tool:participant:${id}`, "ai-apply"),
      eventId: event.entityId,
      baseVersion: event.version,
      codexEntryIds: [created.entityId],
    });

    const history = {
      ...canonical(`undo:${id}`),
      origin: "undo",
      authorityRoute: "history-replay",
      caller,
      controls: [
        "original-transaction",
        "journal-lineage",
        "typed-writer",
        "occ",
        "change-event",
        "change-feed",
      ],
    };
    const revert =
      caller === "undo-redo-command"
        ? backend.agentApplyUndoJournal({
            ...history,
            journalId: created.undoJournalId,
            direction: "undo",
          })
        : backend.codexDelete({
            ...history,
            originalTransactionId: created.maintenanceTransactionId,
            undoJournalId: created.undoJournalId,
            surface: "manual",
            entryId: created.entityId,
            baseVersion: created.version,
          });
    await assert.rejects(revert, { message: /^CODEX_HISTORY_CONTENT_ADDED:/ });
  });
}

test("agentEventCreate/Update: Chronicle minute境界と同一端点をN-API越しに保持する", async () => {
  const created = JSON.parse(
    await backend.agentEventCreate({
      ...canonical("agent-tool:event-napi-chronicle-boundaries-1", "ai-apply"),
      title: "境界日時",
      startTime: 10,
      startMinute: 0,
      startGranularity: "time",
      endTime: 10,
      endMinute: 1439,
      endGranularity: "time",
    }),
  );
  assert.equal(created.version, 1);

  const boundaryRow = await rows(
    `SELECT start_time, start_minute, end_time, end_minute
       FROM events WHERE id = ?`,
    [created.entityId],
  );
  assert.deepEqual(boundaryRow[0], {
    start_time: 10,
    start_minute: 0,
    end_time: 10,
    end_minute: 1439,
  });

  const updated = JSON.parse(
    await backend.agentEventUpdate({
      ...canonical("agent-tool:event-napi-chronicle-update-1", "ai-apply"),
      eventId: created.entityId,
      baseVersion: created.version,
      endTime: 10,
      endMinute: 0,
      endGranularity: "time",
    }),
  );
  assert.equal(updated.version, 2);

  const equalEndpoints = await rows(
    `SELECT start_time, start_minute, end_time, end_minute
       FROM events WHERE id = ?`,
    [created.entityId],
  );
  assert.deepEqual(equalEndpoints[0], {
    start_time: 10,
    start_minute: 0,
    end_time: 10,
    end_minute: 0,
  });
});

test("agentCodexUpdate: 存在しない entry は reject し、副作用を残さない（ROLLBACK）", async () => {
  const before = await rows("SELECT COUNT(*) AS n FROM change_events");
  await assert.rejects(
    backend.agentCodexUpdate({
      ...canonical("missing-codex-update", "ai-apply"),
      projectId: PROJECT,
      sessionId: "sess-1",
      entryId: "does-not-exist",
      baseVersion: 1,
      name: "改名",
      authorshipSpans: null,
    }),
  );
  const after = await rows("SELECT COUNT(*) AS n FROM change_events");
  assert.equal(after[0].n, before[0].n, "失敗時に change_events を書かない");
});

test("agentChronicleBulkMutate: mixed selection は1 journalで原子的に往復する", async () => {
  const eventId = "chronicle-bulk-napi-event-1";
  const datedEventId = "chronicle-bulk-napi-event-2";
  const sceneId = "chronicle-bulk-napi-scene-1";
  const datedSceneId = "chronicle-bulk-napi-scene-2";
  await backend.agentEventCreate({
    ...canonical(`fixture:${eventId}`, "ai-apply"),
    eventId,
    surface: "manual",
    title: "Bulk event",
    ordinal: "z-bulk",
    startTime: 42,
    startMinute: 90,
    startGranularity: "time",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
  });
  await backend.agentEventCreate({
    ...canonical(`fixture:${datedEventId}`, "ai-apply"),
    eventId: datedEventId,
    surface: "manual",
    title: "Dated bulk event",
    ordinal: "z-bulk-2",
    startTime: 142,
    startGranularity: "day",
    endGranularity: "none",
    precision: "exact",
    kind: "generic",
  });

  const scene = JSON.parse(
    await backend.treeNodeCreate({
      ...canonical(`tree-create:${sceneId}`, "human"),
      id: sceneId,
      projectId: PROJECT,
      parentId: null,
      nodeType: "scene",
      title: "Bulk scene",
      sortOrder: "z-bulk",
      content: "{}",
    }),
  );
  const sceneTemporal = JSON.parse(
    await backend.temporalScenePatch({
      ...canonical(`temporal-patch:${sceneId}`, "human"),
      projectId: PROJECT,
      targetId: sceneId,
      baseVersion: scene.version,
      startTime: 84,
      startGranularity: "day",
      endGranularity: "none",
      precision: "exact",
    }),
  );
  const sceneUpdatedAt = sceneTemporal.updatedAt;

  const datedScene = JSON.parse(
    await backend.treeNodeCreate({
      ...canonical(`tree-create:${datedSceneId}`, "human"),
      id: datedSceneId,
      projectId: PROJECT,
      parentId: null,
      nodeType: "scene",
      title: "Dated bulk scene",
      sortOrder: "z-bulk-2",
      content: "{}",
    }),
  );
  const datedSceneTemporal = JSON.parse(
    await backend.temporalScenePatch({
      ...canonical(`temporal-patch:${datedSceneId}`, "human"),
      projectId: PROJECT,
      targetId: datedSceneId,
      baseVersion: datedScene.version,
      startTime: 184,
      startGranularity: "day",
      endGranularity: "none",
      precision: "exact",
    }),
  );
  const datedSceneUpdatedAt = datedSceneTemporal.updatedAt;

  const result = JSON.parse(
    await backend.agentChronicleBulkMutate({
      ...canonical("chronicle-bulk-napi-forward-1", "ai-apply"),
      surface: "manual",
      operations: [
        { kind: "eventDelete", eventId, baseVersion: 1 },
        { kind: "sceneClearDate", sceneId, baseUpdatedAt: sceneUpdatedAt },
        {
          kind: "eventSetDate",
          eventId: datedEventId,
          baseVersion: 1,
          startTime: 143,
          startMinute: 120,
          startGranularity: "time",
          endTime: 144,
          endMinute: null,
          endGranularity: "day",
        },
        {
          kind: "sceneSetDate",
          sceneId: datedSceneId,
          baseUpdatedAt: datedSceneUpdatedAt,
          startTime: 185,
          startMinute: null,
          startGranularity: "day",
          endTime: 185,
          endMinute: 720,
          endGranularity: "time",
        },
      ],
    }),
  );
  assert.equal(result.eventResults[0].eventId, eventId);
  assert.equal(result.eventResults[0].version, null);
  assert.equal(result.sceneResults[0].sceneId, sceneId);
  assert.deepEqual(result.eventResults[1], {
    kind: "eventSetDate",
    eventId: datedEventId,
    version: 2,
  });
  assert.equal(result.sceneResults[1].sceneId, datedSceneId);

  const eventAfter = await rows(
    "SELECT COUNT(*) AS n FROM events WHERE id = ?",
    [eventId],
  );
  const sceneAfter = await rows(
    "SELECT chronicle_start_time, chronicle_start_granularity FROM tree_nodes WHERE id = ?",
    [sceneId],
  );
  const datedEventAfter = await rows(
    `SELECT start_time, start_minute, start_granularity,
            end_time, end_minute, end_granularity, version
       FROM events WHERE id = ?`,
    [datedEventId],
  );
  const datedSceneAfter = await rows(
    `SELECT chronicle_start_time, chronicle_start_minute,
            chronicle_start_granularity, chronicle_end_time,
            chronicle_end_minute, chronicle_end_granularity
       FROM tree_nodes WHERE id = ?`,
    [datedSceneId],
  );
  const journal = await rows(
    "SELECT entity_kind, op_kind FROM undo_journal WHERE id = ?",
    [result.undoJournalId],
  );
  const changeEvent = await rows(
    "SELECT op_type FROM change_events WHERE event_uid = ?",
    [result.changeEventUid],
  );
  assert.equal(eventAfter[0].n, 0);
  assert.equal(sceneAfter[0].chronicle_start_time, null);
  assert.equal(sceneAfter[0].chronicle_start_granularity, "none");
  assert.deepEqual(datedEventAfter[0], {
    start_time: 143,
    start_minute: 120,
    start_granularity: "time",
    end_time: 144,
    end_minute: null,
    end_granularity: "day",
    version: 2,
  });
  assert.deepEqual(datedSceneAfter[0], {
    chronicle_start_time: 185,
    chronicle_start_minute: null,
    chronicle_start_granularity: "day",
    chronicle_end_time: 185,
    chronicle_end_minute: 720,
    chronicle_end_granularity: "time",
  });
  assert.deepEqual(journal[0], {
    entity_kind: "chronicle_bulk",
    op_kind: "update",
  });
  assert.equal(changeEvent[0].op_type, "chronicle.bulk");

  await backend.agentApplyUndoJournal({
    requestId: "chronicle-bulk-napi-undo-1",
    projectId: PROJECT,
    sessionId: "sess-bulk",
    journalId: result.undoJournalId,
    direction: "undo",
    authorityRoute: "history-replay",
    origin: "undo",
    caller: "undo-redo-command",
    controls: [
      "original-transaction",
      "journal-lineage",
      "typed-writer",
      "occ",
      "change-event",
      "change-feed",
    ],
  });
  const eventUndo = await rows("SELECT version FROM events WHERE id = ?", [
    eventId,
  ]);
  const sceneUndo = await rows(
    "SELECT chronicle_start_time, chronicle_start_granularity FROM tree_nodes WHERE id = ?",
    [sceneId],
  );
  const datedEventUndo = await rows(
    `SELECT start_time, start_minute, start_granularity,
            end_time, end_minute, end_granularity, version
       FROM events WHERE id = ?`,
    [datedEventId],
  );
  const datedSceneUndo = await rows(
    `SELECT chronicle_start_time, chronicle_start_minute,
            chronicle_start_granularity, chronicle_end_time,
            chronicle_end_minute, chronicle_end_granularity
       FROM tree_nodes WHERE id = ?`,
    [datedSceneId],
  );
  assert.equal(eventUndo[0].version, 2);
  assert.equal(sceneUndo[0].chronicle_start_time, 84);
  assert.equal(sceneUndo[0].chronicle_start_granularity, "day");
  assert.deepEqual(datedEventUndo[0], {
    start_time: 142,
    start_minute: null,
    start_granularity: "day",
    end_time: null,
    end_minute: null,
    end_granularity: "none",
    version: 3,
  });
  assert.deepEqual(datedSceneUndo[0], {
    chronicle_start_time: 184,
    chronicle_start_minute: null,
    chronicle_start_granularity: "day",
    chronicle_end_time: null,
    chronicle_end_minute: null,
    chronicle_end_granularity: "none",
  });
});

test("版の列が無い関係の書き込みは、N-API 越しでも期待状態を照らす", async () => {
  const agent = (requestId, payload) => ({
    ...canonical(requestId, "ai-apply"),
    ...payload,
  });
  const sceneId = "napi-expected-scene";
  await backend.treeNodeCreate({
    ...canonical(`tree-create:${sceneId}`, "human"),
    id: sceneId,
    projectId: PROJECT,
    parentId: null,
    nodeType: "scene",
    title: "Expected state scene",
    sortOrder: "z-expected",
    content: "{}",
  });
  const createEvent = async (eventId) =>
    JSON.parse(
      await backend.agentEventCreate(
        agent(`agent-tool:${eventId}`, {
          eventId,
          startTime: 0,
          title: eventId,
        }),
      ),
    );
  const cause = await createEvent("napi-expected-cause");
  const effect = await createEvent("napi-expected-effect");
  const link = async () =>
    (
      await rows(
        "SELECT incarnation_token FROM scene_events WHERE scene_id = ? AND event_id = ?",
        [sceneId, cause.entityId],
      )
    ).map((row) => row.incarnation_token);
  const relation = async () =>
    (
      await rows(
        "SELECT COUNT(*) AS n FROM event_relations WHERE cause_event_id = ? AND effect_event_id = ?",
        [cause.entityId, effect.entityId],
      )
    )[0].n;
  const changeEvents = async () =>
    (await rows("SELECT COUNT(*) AS n FROM change_events"))[0].n;
  const rejects = async (call, pattern) => {
    const before = [await link(), await relation(), await changeEvents()];
    await assert.rejects(call, pattern);
    assert.deepEqual(
      [await link(), await relation(), await changeEvents()],
      before,
    );
  };

  const stampTarget = { sceneId, eventId: cause.entityId };
  await rejects(
    () =>
      backend.agentSceneEventLink(
        agent("agent-tool:expected-stamp-stale", {
          ...stampTarget,
          expected: { linkIncarnation: null, eventVersion: cause.version + 1 },
        }),
      ),
    /version conflict/,
  );
  const stamp = agent("agent-tool:expected-stamp", {
    ...stampTarget,
    expected: { linkIncarnation: null, eventVersion: cause.version },
  });
  const stamped = await backend.agentSceneEventLink(stamp);
  const [incarnation] = await link();
  assert.equal(typeof incarnation, "string");
  assert.equal(await backend.agentSceneEventLink(stamp), stamped);

  const unstamp = (requestId, expected) =>
    backend.agentSceneEventUnlink(
      agent(requestId, { ...stampTarget, expected }),
    );
  await rejects(
    () =>
      unstamp("agent-tool:expected-unstamp-other", {
        linkIncarnation: "not-the-approved-link",
        eventVersion: cause.version,
      }),
    /version conflict/,
  );
  for (const [index, malformed] of [
    {},
    { eventVersion: cause.version },
    { linkIncarnation: incarnation, eventVersion: cause.version, extra: 1 },
  ].entries()) {
    await rejects(
      () => unstamp(`agent-tool:expected-unstamp-shape-${index}`, malformed),
      /missing field|unknown field/,
    );
  }
  await unstamp("agent-tool:expected-unstamp", {
    linkIncarnation: incarnation,
    eventVersion: cause.version,
  });
  assert.deepEqual(await link(), []);

  const pair = {
    causeEventId: cause.entityId,
    effectEventId: effect.entityId,
  };
  const versions = {
    causeVersion: cause.version,
    effectVersion: effect.version,
  };
  await rejects(
    () =>
      backend.agentEventRelationAdd(
        agent("agent-tool:expected-add-stale", {
          ...pair,
          expected: { related: true, ...versions },
        }),
      ),
    /version conflict/,
  );
  await backend.agentEventRelationAdd(
    agent("agent-tool:expected-add", {
      ...pair,
      expected: { related: false, ...versions },
    }),
  );
  assert.equal(await relation(), 1);
  await rejects(
    () =>
      backend.agentEventRelationRemove(
        agent("agent-tool:expected-remove-stale", {
          ...pair,
          expected: {
            related: true,
            causeVersion: cause.version,
            effectVersion: effect.version + 1,
          },
        }),
      ),
    /version conflict/,
  );
  await backend.agentEventRelationRemove(
    agent("agent-tool:expected-remove", {
      ...pair,
      expected: { related: true, ...versions },
    }),
  );
  assert.equal(await relation(), 0);

  // expected を送らない呼び手は今のまま。
  await backend.agentEventRelationAdd(agent("agent-tool:plain-add", pair));
  assert.equal(await relation(), 1);
  await backend.agentSceneEventLink(
    agent("agent-tool:plain-stamp", stampTarget),
  );
  assert.equal((await link()).length, 1);
});

test("出来事の削除は、N-API 越しでも参加者・紐付け・関係の期待状態を照らす", async () => {
  const agent = (requestId, payload) => ({
    ...canonical(requestId, "ai-apply"),
    ...payload,
  });
  const sceneId = "napi-delete-scene";
  await backend.treeNodeCreate({
    ...canonical(`tree-create:${sceneId}`, "human"),
    id: sceneId,
    projectId: PROJECT,
    parentId: null,
    nodeType: "scene",
    title: "Delete expected scene",
    sortOrder: "z-delete-expected",
    content: "{}",
  });
  const codex = JSON.parse(
    await backend.agentCodexCreate(
      agent("agent-tool:delete-codex", {
        entryId: "napi-delete-codex",
        typeSlug: "character",
        name: "participant",
        summary: null,
        content: "{}",
        authorshipSpans: [],
      }),
    ),
  );
  const createEvent = async (eventId) =>
    JSON.parse(
      await backend.agentEventCreate(
        agent(`agent-tool:${eventId}`, {
          eventId,
          startTime: 0,
          title: eventId,
        }),
      ),
    );
  const target = await createEvent("napi-delete-target");
  const effect = await createEvent("napi-delete-effect");
  const withParticipant = JSON.parse(
    await backend.agentEventSetParticipants(
      agent("agent-tool:delete-participants", {
        eventId: target.entityId,
        baseVersion: target.version,
        codexEntryIds: [codex.entityId],
        participantRoles: [null],
      }),
    ),
  );
  await backend.agentSceneEventLink(
    agent("agent-tool:delete-stamp", {
      sceneId,
      eventId: target.entityId,
    }),
  );
  await backend.agentEventRelationAdd(
    agent("agent-tool:delete-relation", {
      causeEventId: target.entityId,
      effectEventId: effect.entityId,
    }),
  );
  const [link] = await rows(
    "SELECT incarnation_token FROM scene_events WHERE event_id = ?",
    [target.entityId],
  );
  const expected = {
    participants: [{ codexEntryId: codex.entityId, role: null }],
    sceneLinks: [{ sceneId, linkIncarnation: link.incarnation_token }],
    effectEventIds: [effect.entityId],
    causeEventIds: [],
  };
  const remains = async () =>
    (
      await rows("SELECT COUNT(*) AS n FROM events WHERE id = ?", [
        target.entityId,
      ])
    )[0].n;
  const remove = (requestId, state) =>
    backend.agentEventDelete(
      agent(requestId, {
        eventId: target.entityId,
        baseVersion: withParticipant.version,
        expected: state,
      }),
    );

  await assert.rejects(
    remove("agent-tool:delete-stale", { ...expected, effectEventIds: [] }),
    /version conflict: relations/,
  );
  const withoutRole = {
    ...expected,
    participants: [{ codexEntryId: codex.entityId }],
  };
  for (const [index, malformed] of [
    {},
    withoutRole,
    { ...expected, extra: [] },
  ].entries()) {
    await assert.rejects(
      remove(`agent-tool:delete-shape-${index}`, malformed),
      /missing field|unknown field/,
    );
  }
  assert.equal(await remains(), 1);
  await remove("agent-tool:delete-matching", expected);
  assert.equal(await remains(), 0);
});
