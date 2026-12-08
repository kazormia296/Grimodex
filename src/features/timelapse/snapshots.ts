import { db } from "@/db/client";
import { stateSnapshots } from "@/db/schema";
import { invoke } from "@/lib/tauri";
import { getTimelapseResetSequence } from "@/features/settings/api";
import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { GenesisBaselineKind } from "./baselineSnapshots";

/**
 * 執筆タイムラプス state snapshots.
 *
 * Snapshots anchor the replay seek path so the engine can jump to a known
 * doc state and forward-replay only the trailing events. Plan §6 specifies
 * one per (projectId, domain, entityId) every ~1000 events or 1 hour.
 *
 * Storage: plain JSON TEXT (`encoding: 'json'`). The drizzle sqlite-proxy can't
 * round-trip BLOBs (Rust returns a placeholder on read; Buffer is undefined in
 * the webview), so compression is dropped for v1 — payloads are small (a scene
 * doc is a few KB) and the column keeps BLOB affinity which holds TEXT verbatim.
 */

const DEFAULT_EVENT_GAP = 1000;
const DEFAULT_TIME_GAP_MS = 60 * 60 * 1000; // 1 hour

export interface AppendGenesisBaselinesInput {
  expectedWorkspacePath: string;
  projectId: string;
  kind: GenesisBaselineKind;
  entityIds: readonly string[];
  anchorTimestamp: number;
}

export interface AppendGenesisBaselinesResult {
  insertedCount: number;
  skippedExistingBaselineCount: number;
  skippedExistingBodyStepCount: number;
  /** False when this activation must stop and resume on a later load. */
  completed: boolean;
}

type NativeAppendGenesisBaselinesResult = Omit<
  AppendGenesisBaselinesResult,
  "completed"
>;

export interface PurgeTimelapseHistoryInput {
  expectedWorkspacePath: string;
  projectId: string;
}

export interface PurgeTimelapseHistoryResult {
  deletedEventCount: number;
  deletedSnapshotCount: number;
}

export interface LayoutSnapshotPayload {
  layout: object;
  activePresetId?: string | null;
  hiddenStripePanels?: readonly string[];
}

export interface RecordLayoutSnapshotInput {
  expectedWorkspacePath: string;
  projectId: string;
  payload: LayoutSnapshotPayload;
  expectedAnchorSequence?: number | null;
}

export interface RecordLayoutSnapshotResult {
  inserted: boolean;
  anchorSequence: number;
  anchorTimestamp: number;
}

const GENESIS_BASELINE_BATCH_SIZE = 64;
const GENESIS_BASELINE_BATCH_TOO_LARGE =
  "TIMELAPSE_GENESIS_BASELINE_BATCH_TOO_LARGE";

/**
 * Ask the authoritative backend to append missing genesis baselines.
 *
 * The renderer sends identities only. Native validates the exact Workspace,
 * checks each entity's existing baseline/body-step state, reads its current
 * content, and inserts snapshots in one transaction. Small bounded chunks keep
 * a long novel responsive while the expected Workspace path closes a switch
 * race at the actual database write boundary.
 */
export async function appendGenesisBaselines(
  input: AppendGenesisBaselinesInput,
  isAuthoritative: () => boolean = () => true,
): Promise<AppendGenesisBaselinesResult> {
  const total: AppendGenesisBaselinesResult = {
    insertedCount: 0,
    skippedExistingBaselineCount: 0,
    skippedExistingBodyStepCount: 0,
    completed: true,
  };
  const entityIds = [...new Set(input.entityIds)];
  let aborted = false;
  let warned = false;

  const dispatch = async (batchEntityIds: string[]): Promise<void> => {
    if (aborted || !isAuthoritative()) {
      aborted = true;
      total.completed = false;
      return;
    }
    let result: NativeAppendGenesisBaselinesResult;
    try {
      result = await invoke<NativeAppendGenesisBaselinesResult>(
        "timelapse_genesis_baselines_append",
        {
          expectedWorkspacePath: input.expectedWorkspacePath,
          projectId: input.projectId,
          kind: input.kind,
          entityIds: batchEntityIds,
          anchorTimestamp: input.anchorTimestamp,
        },
      );
    } catch (error) {
      // A Workspace switch between the renderer precheck and Native authority
      // validation is expected cancellation, not a background-init failure.
      if (!isAuthoritative()) {
        aborted = true;
        total.completed = false;
        return;
      }
      if (
        batchEntityIds.length > 1 &&
        String(error).includes(GENESIS_BASELINE_BATCH_TOO_LARGE)
      ) {
        const midpoint = Math.ceil(batchEntityIds.length / 2);
        if (!isAuthoritative()) {
          aborted = true;
          total.completed = false;
          return;
        }
        await dispatch(batchEntityIds.slice(0, midpoint));
        if (aborted || !isAuthoritative()) {
          aborted = true;
          total.completed = false;
          return;
        }
        await dispatch(batchEntityIds.slice(midpoint));
        return;
      }
      if (!warned) {
        warned = true;
        console.warn(
          "[timelapse] genesis baseline batch failed; remaining entities will resume on next load",
          error,
        );
      }
      aborted = true;
      total.completed = false;
      return;
    }
    if (!isAuthoritative()) {
      aborted = true;
      total.completed = false;
      return;
    }
    total.insertedCount += result.insertedCount;
    total.skippedExistingBaselineCount += result.skippedExistingBaselineCount;
    total.skippedExistingBodyStepCount += result.skippedExistingBodyStepCount;
  };

  for (
    let offset = 0;
    offset < entityIds.length;
    offset += GENESIS_BASELINE_BATCH_SIZE
  ) {
    if (aborted || !isAuthoritative()) {
      total.completed = false;
      return total;
    }
    await dispatch(
      entityIds.slice(offset, offset + GENESIS_BASELINE_BATCH_SIZE),
    );
  }

  return total;
}

/** Clear both protected timelapse ledgers through the typed Native boundary. */
export async function purgeTimelapseHistoryNative(
  input: PurgeTimelapseHistoryInput,
): Promise<PurgeTimelapseHistoryResult> {
  return invoke<PurgeTimelapseHistoryResult>("timelapse_history_purge", {
    expectedWorkspacePath: input.expectedWorkspacePath,
    projectId: input.projectId,
  });
}

/**
 * Persist a renderer UI payload under the fixed
 * `layout/workspace/workspace` scope. Native derives the canonical tail and
 * rejects a stale expected sequence.
 */
export async function recordLayoutSnapshot(
  input: RecordLayoutSnapshotInput,
): Promise<RecordLayoutSnapshotResult> {
  return invoke<RecordLayoutSnapshotResult>(
    "timelapse_layout_snapshot_record",
    {
      expectedWorkspacePath: input.expectedWorkspacePath,
      projectId: input.projectId,
      payload: input.payload,
      expectedAnchorSequence: input.expectedAnchorSequence ?? null,
    },
  );
}

export interface DecodedSnapshot {
  domain: string;
  entityType: string | null;
  entityId: string | null;
  anchorSequence: number;
  anchorTimestamp: number;
  payload: unknown;
}

/**
 * Load the latest snapshot for `(projectId, domain, entityId)` at or before
 * `asOfSequence` (defaults to "the very latest").
 */
export async function loadLatestSnapshot(opts: {
  projectId: string;
  domain: string;
  entityId?: string | null;
  asOfSequence?: number;
}): Promise<DecodedSnapshot | null> {
  const resetSequence = await getTimelapseResetSequence(opts.projectId);
  const filters = [
    eq(stateSnapshots.projectId, opts.projectId),
    eq(stateSnapshots.domain, opts.domain),
    gte(stateSnapshots.anchorSequence, resetSequence),
  ];
  if (opts.entityId !== undefined) {
    // drizzle: eq() can't compare against null directly via eq; the recorder
    // never inserts a null entityId for scoped entities, so a non-null filter
    // is sufficient for the documented use case.
    if (opts.entityId !== null) {
      filters.push(eq(stateSnapshots.entityId, opts.entityId));
    }
  }
  if (opts.asOfSequence !== undefined) {
    filters.push(lte(stateSnapshots.anchorSequence, opts.asOfSequence));
  }
  const rows = await db
    .select()
    .from(stateSnapshots)
    .where(and(...filters))
    .orderBy(desc(stateSnapshots.anchorSequence))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    domain: row.domain,
    entityType: row.entityType,
    entityId: row.entityId,
    anchorSequence: row.anchorSequence,
    anchorTimestamp: row.anchorTimestamp,
    payload: decodeSnapshotPayload(row.payload),
  };
}

function decodeSnapshotPayload(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

const REPLAY_SNAPSHOT_PAGE_SIZE = 32;

export async function* readReplaySnapshots(opts: {
  projectId: string;
  domain: string;
  entityId: string;
}): AsyncGenerator<Pick<DecodedSnapshot, "anchorSequence" | "payload">> {
  const resetSequence = await getTimelapseResetSequence(opts.projectId);
  const { id, projectId, domain, entityId, anchorSequence, payload } =
    stateSnapshots;
  const scope = and(
    eq(projectId, opts.projectId),
    eq(domain, opts.domain),
    eq(entityId, opts.entityId),
    gte(anchorSequence, resetSequence),
  );
  let after: { anchorSequence: number; id: number } | undefined;
  while (true) {
    const rows = await db
      .select({ id, anchorSequence, payload })
      .from(stateSnapshots)
      .where(
        and(
          scope,
          after &&
            sql`(${anchorSequence}, ${id}) > (${after.anchorSequence}, ${after.id})`,
        ),
      )
      .orderBy(asc(anchorSequence), asc(id))
      .limit(REPLAY_SNAPSHOT_PAGE_SIZE);
    for (const row of rows) {
      yield {
        anchorSequence: row.anchorSequence,
        payload: decodeSnapshotPayload(row.payload),
      };
    }
    if (rows.length < REPLAY_SNAPSHOT_PAGE_SIZE) return;
    const last = rows[rows.length - 1];
    after = { anchorSequence: last.anchorSequence, id: last.id };
  }
}

/**
 * Gating heuristic: should we record a new snapshot now?
 * Plan §6 — every ~1000 events or 1 hour, whichever comes first.
 */
export function shouldCreateSnapshot(args: {
  eventsSinceLast: number;
  timeSinceLastMs: number;
  eventGap?: number;
  timeGapMs?: number;
}): boolean {
  const eventGap = args.eventGap ?? DEFAULT_EVENT_GAP;
  const timeGapMs = args.timeGapMs ?? DEFAULT_TIME_GAP_MS;
  if (args.eventsSinceLast >= eventGap) return true;
  if (args.timeSinceLastMs >= timeGapMs) return true;
  return false;
}
