import { MAX_EXPOSURE_ITEMS } from "../shared/agentRunLimits.js";
import type {
  ResumeExposure,
  ResumeJudgeEntry,
  ResumeJudgeNow,
} from "../shared/agentRunResumeJudge.js";
import {
  isAgentRunReadRecord as isRecord,
  isAgentRunReadVersion as isVersion,
} from "../shared/agentRunResumeWire.js";
import {
  buildReadInputs,
  type ReadInputTreeRow,
} from "../shared/readDomain/core/readInputs.js";
import { isUnknownPhaseOverride } from "../shared/readDomain/features/codex/context/codexAiVisibility.js";
import { isCodexContextModeHiddenFromAi } from "../shared/readDomain/features/codex/context/codexVisibilityPolicy.js";
import {
  isCodexEntryWrite,
  isCommittedWrite,
} from "./agentRunAdoptedCreateDigest.js";
import { ReadFailure, unavailable } from "./agentRunInterrupted.js";
import { parseAgentRunLedger } from "./agentRunLedgerRead.js";
import { resumeUpdateId, resumeWriteRequestId } from "./agentRunResumeBatch.js";

const MAX_BASIS_ITEMS = 4096;
const IDS_PER_SELECT = 500;
const MAX_TRASH_MODE_LENGTH = 32;
// reader の close admission（workspace の切替・終了の最中）が投げる素の Error。
// 呼び手（resumeInterruptedRun）が conflict 等に写すので、unverifiable に畳まず投げ直す。
const ADMISSION_ERRORS: ReadonlySet<string> = new Set([
  "AGENT_RUN_QUIESCING",
  "AGENT_RUN_WORKSPACE_CHANGED",
  "AGENT_RUN_NOT_RECORDING",
]);

const versionReads = {
  tree_node: `SELECT id, version FROM tree_nodes
    WHERE project_id = ? AND archived_at IS NULL AND id IN`,
  codex_detail_definition: `SELECT id, version FROM codex_detail_definitions
    WHERE project_id = ? AND include_in_context = 1 AND id IN`,
  codex_detail_value: `SELECT v.id, v.version FROM codex_detail_values v
    JOIN codex_entries e ON e.id = v.entry_id
    JOIN codex_detail_definitions d ON d.id = v.definition_id AND d.project_id = e.project_id
    WHERE e.project_id = ? AND d.include_in_context = 1 AND v.id IN`,
} as const;

type BasisKind = "codex_entry" | keyof typeof versionReads;
type TreeTarget = {
  id: string;
  nodeType: string;
  contextMode: string | null;
  required: boolean;
};

function assertShape(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid resume read shape");
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNeutralText(value: unknown): value is null | "" {
  return value === null || value === "";
}

function isTrashMode(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && value.length <= MAX_TRASH_MODE_LENGTH)
  );
}

function isBasisKind(kind: unknown): kind is BasisKind {
  return (
    typeof kind === "string" &&
    (kind === "codex_entry" || Object.hasOwn(versionReads, kind))
  );
}

function* chunks(ids: ReadonlySet<string>) {
  const list = [...ids];
  for (let offset = 0; offset < list.length; offset += IDS_PER_SELECT) {
    yield list.slice(offset, offset + IDS_PER_SELECT);
  }
}

function idPlaceholders(ids: readonly string[]): string {
  return `(${ids.map(() => "?").join(", ")})`;
}

function rowId(row: Record<string, unknown>, seen: Set<string>): string {
  const { id } = row;
  assertShape(isId(id) && !seen.has(id));
  seen.add(id);
  return id;
}

async function readCommittedVersions(
  readRows: (
    sql: string,
    params: unknown[],
  ) => Promise<Record<string, unknown>[]>,
  projectId: string,
  runId: string,
  codexIds: ReadonlySet<string>,
  treeIds: ReadonlySet<string> | undefined,
) {
  const rows = await readRows(
    `SELECT tool_call_ledger FROM agent_runs
     WHERE project_id = ? AND run_id = ? AND route = 'legacy' AND status = 'running'`,
    [projectId, runId],
  );
  assertShape(
    rows.length === 1 && typeof rows[0].tool_call_ledger === "string",
  );
  const raw: unknown = JSON.parse(rows[0].tool_call_ledger);
  const ledger = Array.isArray(raw) && parseAgentRunLedger(raw);
  assertShape(ledger);
  const requests = new Map<
    string,
    { id?: string; domain: string; provenance: string }
  >();
  for (const row of ledger) {
    if (!isCommittedWrite(row)) continue;
    const request = resumeWriteRequestId(projectId, row);
    const provenance = row.mainOwnedProvenanceId;
    if (isCodexEntryWrite(row.name)) {
      assertShape(isRecord(row.canonicalArgs));
      const update = row.name === "update_codex_entry";
      const id = update
        ? resumeUpdateId(row.canonicalArgs)
        : `codex-entry:${request}`;
      assertShape(isId(id));
      if (!codexIds.has(id)) continue;
      assertShape(!requests.has(request) && isId(provenance));
      requests.set(request, {
        id,
        domain: update ? "agent_codex_update" : "renderer_agent_codex_create",
        provenance,
      });
    } else if (row.name === "apply_ai_tree_plan" && treeIds?.size) {
      assertShape(!requests.has(request) && isId(provenance));
      requests.set(request, { domain: "ai_tree_plan_apply", provenance });
    }
  }
  const versions = new Map<string, Set<number>>();
  // 読んだ版からの続きを見るので、確定した版をすべて残す。
  const record = (key: string, version: unknown) => {
    assertShape(isVersion(version));
    versions.set(key, (versions.get(key) ?? new Set<number>()).add(version));
  };
  for (const ids of chunks(new Set(requests.keys()))) {
    const receipts = await readRows(
      `SELECT r.request_id, r.domain, r.tombstone_json,
         json_extract(c.payload, '$.authorityEvidence.provenance.mainOwnedProvenanceId') AS provenance
       FROM idempotency_requests r JOIN change_events c
         ON c.project_id = r.project_id AND c.event_uid = json_extract(r.tombstone_json, '$.changeEventUid')
       WHERE r.project_id = ? AND r.domain IN ('agent_codex_update', 'renderer_agent_codex_create', 'ai_tree_plan_apply')
         AND r.request_id IN ${idPlaceholders(ids)}`,
      [projectId, ...ids],
    );
    for (const {
      request_id: request,
      domain,
      tombstone_json: json,
      provenance,
    } of receipts) {
      assertShape(
        isId(request) && ids.includes(request) && typeof json === "string",
      );
      const expected = requests.get(request);
      const receipt: unknown = JSON.parse(json);
      assertShape(
        expected &&
          domain === expected.domain &&
          provenance === expected.provenance &&
          isRecord(receipt) &&
          receipt.undoJournalId === request,
      );
      requests.delete(request);
      if (expected.id !== undefined) {
        assertShape(receipt.entityId === expected.id);
        record(`codex_entry:${expected.id}`, receipt.version);
      } else {
        assertShape(
          receipt.changeEventUid === request && Array.isArray(receipt.versions),
        );
        const seen = new Set<string>();
        for (const node of receipt.versions) {
          assertShape(isRecord(node));
          const id = rowId(node, seen);
          if (treeIds?.has(id)) record(`tree_node:${id}`, node.version);
        }
      }
    }
  }
  assertShape(!requests.size);
  return versions;
}

type ResumeReader = {
  read<T>(fn: () => Promise<T>): Promise<T>;
  dbExecute: (
    sql: string,
    params: unknown[],
    mode: "get" | "all",
    identity: string,
  ) => Promise<unknown>;
  identity: unknown;
};

function resumeRows(deps: ResumeReader) {
  const identity = JSON.stringify(deps.identity);
  assertShape(typeof identity === "string");
  return async (sql: string, params: unknown[]) => {
    const result = await deps.read(() =>
      deps.dbExecute(sql, params, "all", identity),
    );
    assertShape(isRecord(result) && Array.isArray(result.rows));
    const rows: unknown[] = result.rows;
    return rows.map((row) => {
      assertShape(isRecord(row));
      return row;
    });
  };
}

function exposureIds({ updateTargetIds = [], items }: ResumeExposure) {
  assertShape(updateTargetIds.every(isId));
  const ids = new Set(updateTargetIds);
  assertShape(ids.size <= MAX_EXPOSURE_ITEMS);
  for (const { entryId } of items) {
    assertShape(isId(entryId));
    ids.add(entryId);
    assertShape(ids.size <= MAX_EXPOSURE_ITEMS);
  }
  return ids;
}

/** 照合済みの Run の project と、その Run に束縛済みの reader を受け取る。 */
export async function readResumeCurrent(
  deps: ResumeReader,
  input: {
    projectId: string;
    runId?: string;
    exposure: ResumeExposure;
    basis: readonly { sourceKind: string; sourceId: string }[];
    treeTargets?: {
      renames: ReadonlySet<string>;
      failed: ReadonlySet<string>;
      creates: ReadonlyMap<string, { total: number; notes: number }>;
    };
  },
): Promise<
  | {
      kind: "ok";
      now: ResumeJudgeNow;
      current: ReadonlyMap<string, string | null>;
      injectedEntryIds?: ReadonlySet<string>;
      injectedDefinitionIds?: ReadonlySet<string>;
      missingWithoutRecord?: ReadonlySet<string>;
      committed?: ReadonlyMap<string, ReadonlySet<number>>;
      treeNodes?: readonly TreeTarget[];
      missingTreeTargets?: boolean;
    }
  | { kind: "unverifiable" }
> {
  try {
    const { projectId, exposure, basis } = input;
    assertShape(isId(projectId));
    const exposedIds = exposureIds(exposure);
    const current = new Map<string, string | null>();
    const basisIds = new Map<BasisKind, Set<string>>();
    for (const { sourceKind, sourceId } of basis) {
      assertShape(isBasisKind(sourceKind) && isId(sourceId));
      const key = `${sourceKind}:${sourceId}`;
      current.set(key, null);
      assertShape(current.size <= MAX_BASIS_ITEMS);
      const ids = basisIds.get(sourceKind) ?? new Set<string>();
      ids.add(sourceId);
      basisIds.set(sourceKind, ids);
    }

    const readRows = resumeRows(deps);

    const readIds = new Set(basisIds.get("codex_entry"));
    for (const item of exposure.items)
      if (item.source === "tool") readIds.add(item.entryId);
    const treeIds = basisIds.get("tree_node");
    const committed =
      input.runId && (readIds.size || treeIds?.size)
        ? await readCommittedVersions(
            readRows,
            projectId,
            input.runId,
            readIds,
            treeIds,
          )
        : undefined;
    const entries: ResumeJudgeEntry[] = [];
    const verifiedExposureIds = new Set<string>();
    const seenEntries = new Set<string>();
    const entryIds = new Set([
      ...exposedIds,
      ...(basisIds.get("codex_entry") ?? []),
    ]);
    for (const ids of chunks(entryIds)) {
      const rows = await readRows(
        `SELECT id, version, context_mode,
          CASE WHEN summary IS NULL THEN NULL ELSE '' END AS summary_present
          FROM codex_entries WHERE project_id = ? AND id IN ${idPlaceholders(ids)}`,
        [projectId, ...ids],
      );
      for (const row of rows) {
        const id = rowId(row, seenEntries);
        const {
          version,
          context_mode: contextMode,
          summary_present: summary,
        } = row;
        assertShape(
          ids.includes(id) &&
            isVersion(version) &&
            typeof contextMode === "string" &&
            isNeutralText(summary),
        );
        if (exposedIds.has(id)) {
          verifiedExposureIds.add(id);
          entries.push({ id, version, contextMode, summary, content: "" });
        }
        const key = `codex_entry:${id}`;
        if (current.has(key)) current.set(key, String(version));
      }
    }
    const injectedEntryIds = new Set<string>();
    for (const item of exposure.items) {
      if (item.source === "injection" && verifiedExposureIds.has(item.entryId))
        injectedEntryIds.add(item.entryId);
    }
    const injectedDefinitionIds = new Set<string>();
    // 送信前（runId あり）は控えた定義を basis で直接照合する。
    if (!input.runId) {
      for (const ids of chunks(injectedEntryIds)) {
        const rows = await readRows(
          `SELECT DISTINCT d.id FROM codex_detail_definitions d
           JOIN codex_entries e ON e.project_id = d.project_id AND e.type = d.type_slug
           WHERE d.project_id = ? AND d.include_in_context = 1
             AND e.id IN ${idPlaceholders(ids)} LIMIT ${MAX_BASIS_ITEMS + 1}`,
          [projectId, ...ids],
        );
        for (const { id } of rows) {
          assertShape(isId(id));
          injectedDefinitionIds.add(id);
          assertShape(injectedDefinitionIds.size <= MAX_BASIS_ITEMS);
        }
      }
      let basisSize = current.size;
      for (const id of injectedDefinitionIds) {
        if (!current.has(`codex_detail_definition:${id}`)) basisSize++;
      }
      assertShape(basisSize <= MAX_BASIS_ITEMS);
    }
    const trashedHiddenEntryIds = new Set<string>();
    const missingWithoutRecord = new Set(
      [...entryIds].filter((id) => !seenEntries.has(id)),
    );
    for (const ids of chunks(missingWithoutRecord)) {
      const rows = await readTrashRows(readRows, projectId, ids, false);
      if (!rows.length) continue;
      const deletions = await readLatestDeletions(readRows, projectId, ids);
      for (const {
        originalId,
        deletedAt,
        mode,
        phasesUnreadable,
        phaseMode,
      } of rows) {
        const hidden =
          mode === null ||
          isCodexContextModeHiddenFromAi(mode) ||
          phasesUnreadable === 1 ||
          phaseMode === "hidden" ||
          isUnknownPhaseOverride(phaseMode);
        if (hidden) {
          if (exposedIds.has(originalId)) trashedHiddenEntryIds.add(originalId);
          continue;
        }
        const timestamp = deletions.get(originalId);
        if (
          timestamp !== undefined &&
          deletedAt !== null &&
          deletedAt >= timestamp
        )
          missingWithoutRecord.delete(originalId);
      }
    }

    const phases: ResumeJudgeNow["phases"][number][] = [];
    const seenPhases = new Set<string>();
    for (const ids of chunks(verifiedExposureIds)) {
      const rows = await readRows(
        `SELECT id, entry_id, anchor_node_id, version, context_mode_override, created_at,
          CASE WHEN summary_override IS NULL THEN NULL ELSE '' END AS summary_override_present,
          CASE WHEN content_override IS NULL THEN NULL ELSE '' END AS content_override_present
          FROM codex_entry_phases WHERE entry_id IN ${idPlaceholders(ids)}`,
        ids,
      );
      for (const row of rows) {
        const id = rowId(row, seenPhases);
        const {
          entry_id: entryId,
          anchor_node_id: anchorNodeId,
          version,
          context_mode_override: contextModeOverride,
          created_at: createdAt,
          summary_override_present: summaryOverride,
          content_override_present: contentOverride,
        } = row;
        assertShape(
          isId(entryId) &&
            ids.includes(entryId) &&
            (anchorNodeId === null || isId(anchorNodeId)) &&
            isVersion(version) &&
            (contextModeOverride === null ||
              typeof contextModeOverride === "string") &&
            typeof createdAt === "string" &&
            isNeutralText(summaryOverride) &&
            isNeutralText(contentOverride),
        );
        phases.push({
          id,
          entryId,
          anchorNodeId,
          version,
          contextModeOverride,
          createdAt,
          summaryOverride,
          contentOverride,
          label: "",
          updatedAt: "",
        });
      }
    }

    const { treeTargets } = input;
    let missingTreeTargets = false;
    const targetIds = new Set(treeTargets?.renames);
    const created = new Map<string, string[]>();
    if (treeTargets) {
      assertShape(targetIds.size <= MAX_EXPOSURE_ITEMS);
      for (const ids of chunks(new Set(treeTargets.creates.keys()))) {
        const rows = await readRows(
          `SELECT id, CASE WHEN json_type(after_json, '$.createdIds') = 'array'
            THEN json_extract(after_json, '$.createdIds') END AS created_ids
           FROM undo_journal WHERE project_id = ? AND entity_kind = 'tree_batch'
             AND change_event_uid = id AND id IN ${idPlaceholders(ids)}`,
          [projectId, ...ids],
        );
        for (const { id, created_ids: json } of rows) {
          assertShape(isId(id) && ids.includes(id) && !created.has(id));
          if (json === null) {
            missingTreeTargets = true;
            continue;
          }
          assertShape(typeof json === "string");
          const nodeIds: unknown = JSON.parse(json);
          assertShape(
            Array.isArray(nodeIds) &&
              nodeIds.length === treeTargets.creates.get(id)?.total &&
              nodeIds.every(isId) &&
              new Set(nodeIds).size === nodeIds.length,
          );
          created.set(id, nodeIds);
          for (const nodeId of nodeIds) targetIds.add(nodeId);
          assertShape(targetIds.size <= MAX_EXPOSURE_ITEMS);
        }
      }
    }
    const targets = new Map<string, TreeTarget>();
    const seenTargets = new Set<string>();
    const lookupIds = new Set([...targetIds, ...(treeTargets?.failed ?? [])]);
    assertShape(lookupIds.size <= MAX_EXPOSURE_ITEMS);
    for (const ids of chunks(lookupIds)) {
      const rows = await readRows(
        `SELECT id, node_type, context_mode, archived_at FROM tree_nodes
         WHERE project_id = ? AND id IN ${idPlaceholders(ids)}`,
        [projectId, ...ids],
      );
      for (const row of rows) {
        const id = rowId(row, seenTargets);
        const {
          node_type: nodeType,
          context_mode: contextMode,
          archived_at: archivedAt,
        } = row;
        assertShape(
          ids.includes(id) &&
            (nodeType === "note" ||
              nodeType === "scene" ||
              nodeType === "folder") &&
            (contextMode === null || typeof contextMode === "string") &&
            (archivedAt === null || typeof archivedAt === "string"),
        );
        if (nodeType === "note" && archivedAt !== null) continue;
        targets.set(id, {
          id,
          nodeType,
          contextMode,
          required: targetIds.has(id),
        });
      }
    }
    const seenTree = new Set<string>();
    const treeRows: ReadInputTreeRow[] = (
      await readRows(
        `SELECT id, parent_id, node_type, sort_order, story_time_order
        FROM tree_nodes WHERE project_id = ? AND archived_at IS NULL`,
        [projectId],
      )
    ).map((row) => {
      const id = rowId(row, seenTree);
      const {
        parent_id: parentId,
        node_type: nodeType,
        sort_order: sortOrder,
        story_time_order: storyTimeOrder,
      } = row;
      assertShape(
        (parentId === null || isId(parentId)) &&
          typeof nodeType === "string" &&
          typeof sortOrder === "string" &&
          (storyTimeOrder === null || typeof storyTimeOrder === "string"),
      );
      return {
        id,
        parentId,
        nodeType,
        sortOrder,
        storyTimeOrder,
        archivedAt: null,
      };
    });
    if (treeTargets) {
      for (const id of treeTargets.renames)
        if (!targets.has(id)) missingTreeTargets = true;
      for (const [requestId, { notes }] of treeTargets.creates) {
        const ids = created.get(requestId);
        if (
          ids?.filter((id) => targets.get(id)?.nodeType === "note").length !==
          notes
        )
          missingTreeTargets = true;
      }
    }
    const projectRows = await readRows(
      "SELECT phase_resolution_mode FROM projects WHERE id = ?",
      [projectId],
    );
    assertShape(projectRows.length <= 1);
    const project = projectRows[0];
    assertShape(!project || Object.hasOwn(project, "phase_resolution_mode"));
    const { sceneTimeIndex, resolutionMode } = buildReadInputs({
      projectId,
      treeRows,
      currentSceneId: exposure.anchorSceneId,
      project: project
        ? { phaseResolutionMode: project.phase_resolution_mode }
        : null,
    });

    for (const [kind, ids] of basisIds) {
      if (kind === "codex_entry") continue;
      const seen = new Set<string>();
      for (const batch of chunks(ids)) {
        const rows = await readRows(
          `${versionReads[kind]} ${idPlaceholders(batch)}`,
          [projectId, ...batch],
        );
        for (const row of rows) {
          const id = rowId(row, seen);
          assertShape(batch.includes(id) && isVersion(row.version));
          current.set(`${kind}:${id}`, String(row.version));
        }
      }
    }

    return {
      kind: "ok",
      now: {
        entries,
        phases,
        trashedHiddenEntryIds,
        sceneTimeIndex,
        resolutionMode,
      },
      current,
      ...(injectedEntryIds.size && { injectedEntryIds, injectedDefinitionIds }),
      missingWithoutRecord,
      ...(committed && { committed }),
      ...(treeTargets && {
        treeNodes: [...targets.values()],
        missingTreeTargets,
      }),
    };
  } catch (error) {
    if (
      error instanceof ReadFailure ||
      (error instanceof Error && ADMISSION_ERRORS.has(error.message))
    )
      throw error;
    return { kind: "unverifiable" };
  }
}

async function readLatestDeletions(
  readRows: ReturnType<typeof resumeRows>,
  projectId: string,
  ids: string[],
) {
  // domain ごとに索引を使う。SQLite の単一の MAX は同じ行の op_type と timestamp を返す。
  const rows = await readRows(
    `SELECT entity_id AS id, op_type, MAX(sequence) AS sequence, timestamp FROM (
       SELECT entity_id, op_type, sequence, timestamp FROM change_events
       WHERE project_id = ? AND domain = 'codex'
         AND op_type IN ('entry.create', 'entry.update', 'entry.delete', 'entry.restore', 'codex.renamePropagate')
         AND entity_id IN ${idPlaceholders(ids)}
       UNION ALL
       SELECT entity_id, op_type, sequence, timestamp FROM change_events
       WHERE project_id = ? AND domain = 'trash' AND op_type = 'trash.restore'
         AND entity_id IN ${idPlaceholders(ids)}
     ) WHERE sequence > COALESCE((
       SELECT MAX(sequence) FROM change_events WHERE project_id = ?
         AND domain = 'revision' AND op_type = 'project.snapshot.restore' GROUP BY project_id
     ), -1) GROUP BY entity_id`,
    [projectId, ...ids, projectId, ...ids, projectId],
  );
  const deletions = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of rows) {
    const id = rowId(row, seen);
    assertShape(ids.includes(id) && isVersion(row.sequence));
    if (row.op_type === "entry.delete" && isVersion(row.timestamp))
      deletions.set(id, row.timestamp);
  }
  return deletions;
}

function trashTimestamp(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|\+00:00)$/.test(value)
  )
    return null;
  const time = Date.parse(value);
  // 存在しない日付や 24 時を翌日に繰り上げない。
  return Number.isFinite(time) &&
    new Date(time).toISOString().startsWith(value.slice(0, 19))
    ? time
    : null;
}

async function readTrashRows(
  readRows: ReturnType<typeof resumeRows>,
  projectId: string,
  ids: string[],
  stamp: boolean,
) {
  // 空文字は長すぎる、または不正な Phase mode を表す未知の値。
  const rows = await readRows(
    `SELECT ${stamp ? "snapshots.id, " : ""}json_extract(snapshot, '$.originalId') AS original_id, deleted_at,
          CASE WHEN json_type(snapshot, '$.contextMode') = 'text' THEN
            CASE WHEN length(CAST(json_extract(snapshot, '$.contextMode') AS BLOB)) <= ${MAX_TRASH_MODE_LENGTH}
              THEN json_extract(snapshot, '$.contextMode') ELSE '' END
          END AS context_mode,
          CASE WHEN json_type(snapshot, '$.phasesUnreadable') IS NULL
            OR json_type(snapshot, '$.phasesUnreadable') = 'false' THEN 0 ELSE 1 END AS phases_unreadable,
          CASE
            WHEN json_type(snapshot, '$.phases') <> 'array' THEN ''
            WHEN phase.type IS NULL THEN NULL
            WHEN phase.type <> 'object' THEN ''
            WHEN json_type(phase.value, '$.contextModeOverride') = 'null' THEN NULL
            WHEN json_type(phase.value, '$.contextModeOverride') = 'text'
              AND length(CAST(json_extract(phase.value, '$.contextModeOverride') AS BLOB)) <= ${MAX_TRASH_MODE_LENGTH}
              THEN json_extract(phase.value, '$.contextModeOverride')
            ELSE ''
          END AS context_mode_override
        FROM (
          SELECT ${stamp ? "id, " : ""}deleted_at, CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS snapshot
          FROM trash_items WHERE project_id = ? AND sub_kind = 'codex-entry'
        ) AS snapshots
        LEFT JOIN json_each(snapshot, '$.phases') AS phase ON TRUE
        WHERE json_type(snapshot, '$.originalId') = 'text'
          AND json_extract(snapshot, '$.originalId') IN ${idPlaceholders(ids)}${stamp ? " ORDER BY snapshots.id, phase.key" : ""}`,
    [projectId, ...ids],
  );
  return rows.map(
    ({
      id: trashId,
      original_id: id,
      deleted_at: deletedAt,
      context_mode: mode,
      phases_unreadable: phasesUnreadable,
      context_mode_override: phaseMode,
    }) => {
      assertShape(
        isId(id) &&
          ids.includes(id) &&
          isTrashMode(mode) &&
          (phasesUnreadable === 0 || phasesUnreadable === 1) &&
          isTrashMode(phaseMode),
      );
      return {
        id: trashId,
        originalId: id,
        deletedAt: trashTimestamp(deletedAt),
        mode,
        phasesUnreadable,
        phaseMode,
      };
    },
  );
}

export async function readResumeStamp(
  deps: ResumeReader,
  { projectId, exposure, treeTargets }: Parameters<typeof readResumeCurrent>[1],
  side: "before" | "after",
) {
  try {
    const readRows = resumeRows(deps);
    const readHead = async () => {
      const rows = await readRows(
        `SELECT id, sequence, hash FROM change_events WHERE project_id = ? ORDER BY sequence DESC LIMIT 1`,
        [projectId],
      );
      const row = rows[0];
      assertShape(
        rows.length <= 1 &&
          (!row ||
            (isVersion(row.id) &&
              row.id > 0 &&
              isVersion(row.sequence) &&
              isId(row.hash))),
      );
      return row ?? null;
    };
    // 通し番号で、印自身の読みも含めて挟む。
    const head = side === "before" ? await readHead() : null;
    const exposedIds = exposureIds(exposure);
    const trash = [];
    const present = new Set<string>();
    for (const ids of chunks(exposedIds)) {
      for (const row of await readTrashRows(readRows, projectId, ids, true)) {
        assertShape(isId(row.id));
        trash.push(row);
        present.add(`trash:${row.id}`);
      }
    }
    const treeIds = new Set([
      ...(treeTargets?.renames ?? []),
      ...(treeTargets?.failed ?? []),
    ]);
    assertShape(treeIds.size <= MAX_EXPOSURE_ITEMS);
    for (const [table, targets] of [
      ["codex_entries", exposedIds],
      ["tree_nodes", treeIds],
    ] as const) {
      const active =
        table === "tree_nodes"
          ? " AND (node_type <> 'note' OR archived_at IS NULL)"
          : "";
      for (const ids of chunks(targets)) {
        const rows = await readRows(
          `SELECT id FROM ${table} WHERE project_id = ? AND id IN ${idPlaceholders(ids)}${active} ORDER BY id`,
          [projectId, ...ids],
        );
        for (const { id } of rows) {
          assertShape(
            isId(id) && ids.includes(id) && !present.has(`${table}:${id}`),
          );
          present.add(`${table}:${id}`);
        }
      }
    }
    return {
      head: side === "after" ? await readHead() : head,
      trash,
      ids: [...present],
    };
  } catch {
    return unavailable();
  }
}
