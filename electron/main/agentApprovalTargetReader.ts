import { createHash } from "node:crypto";

import type { AgentApprovalCardFacts } from "./agentApprovalCard.js";
import {
  readAgentApprovalEventPreview,
  type AgentApprovalEventPreviewDependencies,
} from "./agentApprovalEventPreview.js";
import type { AgentEventDeleteGate } from "./agentApprovalEventDeleteGate.js";
import type {
  AgentApprovalRequest,
  AgentApprovalTarget,
} from "./agentApprovalExchange.js";
import {
  AGENT_APPROVAL_PROTECTED_TOOLS,
  agentTreePlanRequiresVersion,
  normalizeAgentEventDeleteExpected,
  type AgentApprovalExpected,
  type AgentEventDeleteExpected,
} from "./agentApprovalProtectedTools.js";
import type { CoreReadDbClient } from "../shared/mastraRead/ports.js";
import type { AnalysisReadBasisEntryV1 } from "../shared/agentRunTypes.js";
import { summaryPlain } from "../shared/summaryDocument.js";

type TargetRequest = Pick<
  AgentApprovalRequest,
  "projectId" | "toolName" | "modelInput"
>;

/** summary に入れるのは、台帳の引数と target_basis に既にある値だけ（名前は入れない）。 */
interface SummaryTarget {
  readonly kind: string;
  readonly id: string;
}

interface TreeNode {
  readonly id: string;
  readonly version: number;
}

interface TreeNodeBefore {
  readonly title: string | null;
  readonly parentId: string | null;
}

type EventDeleteBefore = NonNullable<
  AgentApprovalCardFacts["eventDelete"]
>["before"];

const MAX_ID_BYTES = 256;
const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_TREE_NODES = 2000;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    utf8Bytes(value) <= MAX_ID_BYTES
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// 交換の service はこの文字列をそのまま承認の Interaction に保存する。
function summarize(
  toolName: string,
  rawTargets: readonly SummaryTarget[],
): string {
  const targets = rawTargets.slice(0, 50).map(({ kind, id }) => ({ kind, id }));
  const serialize = () => {
    const omitted = rawTargets.length - targets.length;
    return JSON.stringify({
      v: 1,
      tool: toolName,
      count: rawTargets.length,
      targets,
      ...(omitted > 0 ? { omitted } : {}),
    });
  };
  let summary = serialize();
  while (utf8Bytes(summary) > MAX_SUMMARY_BYTES && targets.length > 0) {
    targets.pop();
    summary = serialize();
  }
  return summary;
}

function target(
  toolName: string,
  targets: readonly SummaryTarget[],
  basis: readonly AnalysisReadBasisEntryV1[] | null,
  baseVersions:
    | readonly { readonly id: string; readonly version: number }[]
    | null,
  expected: AgentApprovalExpected | null = null,
  cardFacts?: AgentApprovalCardFacts,
): AgentApprovalTarget {
  return {
    summary: summarize(toolName, targets),
    basis,
    baseVersions,
    expected,
    ...(cardFacts && { cardFacts }),
  };
}

function contentHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function treeReferences(input: unknown) {
  if (agentTreePlanRequiresVersion(input) === null) return null;
  const ops = input as Array<Record<string, unknown>>;
  const targetIds = new Set<string>();
  const destinations: (string | null)[] = [];
  for (const { op, nodeId, parentRef, newParentRef } of ops) {
    if (op === "move" || op === "rename") {
      if (!isId(nodeId)) return null;
      targetIds.add(nodeId);
    }
    if (op === "move" || op === "create") {
      const ref = (op === "move" ? newParentRef : parentRef) ?? null;
      if (ref !== null && !isId(ref)) return null;
      destinations.push(ref);
    }
  }
  if (targetIds.size > MAX_TREE_NODES || destinations.length > MAX_TREE_NODES)
    return null;

  // 作成先・移動先も対象と同じ時点で読む。ルートと構成案の仮 ID に既存の行はない。
  const ids = [...targetIds].sort(compareCodeUnits);
  const readIds = new Set(ids);
  for (const ref of destinations) {
    if (ref !== null && !ref.startsWith("tmp:")) readIds.add(ref);
  }
  return { ops, targetIds, ids, readIds, destinations };
}

function treeObservation(
  projectId: string,
  {
    ids,
    readIds,
    destinations,
  }: NonNullable<ReturnType<typeof treeReferences>>,
  nodes: ReadonlyMap<string, TreeNode>,
  treeNodes: ReadonlyMap<string, TreeNodeBefore>,
) {
  const versions = ids.length ? ids.map((id) => nodes.get(id)!) : null;
  const treeStateHash = contentHash({
    nodes: [...readIds].map((id) => [id, treeNodes.get(id)]),
    destinations,
  });
  const basis =
    versions?.map(({ id, version }) => ({
      sourceKind: "tree_node",
      sourceId: id,
      version: String(version),
    })) ?? null;
  return {
    treeStateHash,
    baseVersions: versions,
    basis:
      basis &&
      (basis.length > 64 || utf8Bytes(JSON.stringify(basis)) > 32 * 1024)
        ? [
            {
              sourceKind: "tree_node_set",
              sourceId: projectId,
              contentHash: contentHash(versions),
            },
          ]
        : basis,
  };
}

export interface CommittedTreeUpdate {
  readonly id: string;
  readonly before: TreeNodeBefore;
  readonly after: TreeNodeBefore;
  readonly baseVersion: number;
  readonly version: number;
}

/** Native が同じ取引で書いた更新行と返した版を組にする。後から DB を読むと別の編集も混ざる。 */
export function committedTreeUpdates(
  approved: AgentApprovalTarget,
  updates: unknown,
  versions: unknown,
): CommittedTreeUpdate[] {
  if (!Array.isArray(updates) || !Array.isArray(versions)) return [];
  const committed = new Map<string, number>();
  for (const row of versions) {
    if (
      !isRecord(row) ||
      !isId(row.id) ||
      !isVersion(row.version) ||
      committed.has(row.id)
    )
      return [];
    committed.set(row.id, row.version);
  }
  const result: CommittedTreeUpdate[] = [];
  for (const update of updates) {
    if (!isRecord(update) || !isId(update.id)) return [];
    const { id, baseVersion, title, placement } = update;
    const before = approved.cardFacts?.treeNodes?.get(id);
    const version = committed.get(id);
    if (
      !before ||
      !isVersion(baseVersion) ||
      !isVersion(version) ||
      version !== baseVersion + 1 ||
      !isNullableString(title) ||
      (placement !== null && !isRecord(placement))
    )
      return [];
    const parentId = placement === null ? before.parentId : placement.parentId;
    if (!isNullableString(parentId)) return [];
    const after = { title: title ?? before.title, parentId };
    result.push({ id, before, after, baseVersion, version });
  }
  return result;
}

/** 再読値は使わず、応答時の観測に同じ応答の確定済み差分だけを順に重ねる。 */
export function advanceTreeObservation(
  { projectId, modelInput }: TargetRequest,
  observed: AgentApprovalTarget,
  updates: readonly CommittedTreeUpdate[],
): AgentApprovalTarget | null {
  const refs = treeReferences(modelInput.ops);
  if (!refs || !observed.treeStateHash || !observed.cardFacts?.treeNodes)
    return null;
  const treeNodes = new Map(observed.cardFacts.treeNodes);
  const nodes = new Map(observed.baseVersions?.map((row) => [row.id, row]));
  if (
    treeObservation(projectId, refs, nodes, treeNodes).treeStateHash !==
    observed.treeStateHash
  )
    return null;
  for (const { id, before, after, baseVersion, version } of updates) {
    if (!refs.readIds.has(id)) continue;
    const current = treeNodes.get(id);
    if (
      !current ||
      current.title !== before.title ||
      current.parentId !== before.parentId
    )
      return null;
    if (refs.targetIds.has(id)) {
      if (nodes.get(id)?.version !== baseVersion) return null;
      nodes.set(id, { id, version });
    }
    treeNodes.set(id, after);
  }
  return {
    ...observed,
    ...treeObservation(projectId, refs, nodes, treeNodes),
    cardFacts: { ...observed.cardFacts, treeNodes },
  };
}

function eventParticipantsHash(preview: unknown): string | undefined {
  if (!isRecord(preview) || !Array.isArray(preview.before)) return;
  const rows: [string, string | null, boolean][] = [];
  const seen = new Set<string>();
  for (const row of preview.before as unknown[]) {
    if (!isRecord(row)) return;
    const { codexEntryId, role, hidden } = row;
    if (
      typeof codexEntryId !== "string" ||
      codexEntryId === "" ||
      !isNullableString(role) ||
      typeof hidden !== "boolean" ||
      seen.has(codexEntryId)
    ) {
      return;
    }
    seen.add(codexEntryId);
    rows.push([codexEntryId, role, hidden]);
  }
  rows.sort(([left], [right]) => compareCodeUnits(left, right));
  return contentHash(rows);
}

function versionedTarget(
  toolName: string,
  kind: string,
  id: unknown,
  version: unknown,
  cardFacts?: AgentApprovalCardFacts,
): AgentApprovalTarget | null {
  if (!isId(id) || !isVersion(version)) return null;
  return target(
    toolName,
    [{ kind, id }],
    [{ sourceKind: kind, sourceId: id, version: String(version) }],
    [{ id, version }],
    null,
    cardFacts,
  );
}

function firstRow(rows: unknown[][]): unknown[] | null {
  return rows.length === 1 ? rows[0]! : null;
}

async function readRefLabels(
  readDb: CoreReadDbClient,
  sql: string,
  projectId: string,
  id: unknown,
): Promise<AgentApprovalCardFacts["refLabels"]> {
  if (!isId(id)) return new Map();
  let label: string | null = null;
  try {
    const { rows } = await readDb(sql, [projectId, id], "all");
    const row = firstRow(rows);
    if (row?.[0] === id && typeof row[1] === "string") label = row[1];
  } catch {
    // The label is display-only, so a failed lookup does not refuse the target.
  }
  return new Map([[id, label]]);
}

async function readRefLabelsByIds(
  readDb: CoreReadDbClient,
  select: string,
  projectId: string,
  references: Iterable<string | null>,
): Promise<Map<string, string | null>> {
  const ids = [...new Set([...references].filter(isId))];
  const labels = new Map<string, string | null>(ids.map((id) => [id, null]));
  if (ids.length === 0) return labels;
  try {
    const { rows } = await readDb(
      `${select} WHERE project_id = ? AND id IN (${ids.map(() => "?").join(", ")})`,
      [projectId, ...ids],
      "all",
    );
    for (const [id, label] of rows) {
      if (typeof id === "string" && labels.has(id) && typeof label === "string")
        labels.set(id, label);
    }
  } catch {
    // 表示用の名前が読めなくても承認対象は維持する。
  }
  return labels;
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || Number.isSafeInteger(value);
}

function readEventDeleteBefore(value: unknown): EventDeleteBefore | null {
  if (typeof value !== "string") return null;
  const data: unknown = JSON.parse(value);
  if (!isRecord(data)) return null;
  const {
    title,
    note,
    kind,
    precision,
    startGranularity,
    endGranularity,
    startTime,
    endTime,
    startMinute,
    endMinute,
    primaryCodexId,
    locationCodexId,
    revealSceneId,
  } = data;
  if (
    !isNullableString(title) ||
    !isNullableString(note) ||
    !isNullableString(kind) ||
    !isNullableString(precision) ||
    !isNullableString(startGranularity) ||
    !isNullableString(endGranularity) ||
    !isNullableInteger(startTime) ||
    !isNullableInteger(endTime) ||
    !isNullableInteger(startMinute) ||
    !isNullableInteger(endMinute) ||
    !isNullableString(primaryCodexId) ||
    !isNullableString(locationCodexId) ||
    !isNullableString(revealSceneId)
  )
    return null;
  return {
    title,
    note,
    kind,
    precision,
    startGranularity,
    endGranularity,
    startTime,
    endTime,
    startMinute,
    endMinute,
    primaryCodexId,
    locationCodexId,
    revealSceneId,
  };
}

async function readEventDeleteTarget(
  readDb: CoreReadDbClient,
  projectId: string,
  eventId: string,
): Promise<AgentApprovalTarget | null> {
  // 子を別々の時点で読まない。相手が同じ作品に見つからない行も残し、
  // その ID が null なら、部分的な集合で承認を開かず全体を拒む。
  const { rows } = await readDb(
    `SELECT kind, id, value, COUNT(*) OVER () AS total FROM (
      SELECT 'event' AS kind, e.id AS id, e.version AS value
        FROM events AS e WHERE e.project_id = ?1 AND e.id = ?2
      UNION ALL
      SELECT 'event_card', e.id, json_object(
        'title', e.title, 'note', e.note, 'kind', e.kind, 'precision', e.precision,
        'startGranularity', e.start_granularity, 'endGranularity', e.end_granularity,
        'startTime', e.start_time, 'endTime', e.end_time,
        'startMinute', e.start_minute, 'endMinute', e.end_minute,
        'primaryCodexId', e.primary_codex_id, 'locationCodexId', e.location_codex_id,
        'revealSceneId', e.reveal_scene_id
      )
        FROM events AS e WHERE e.project_id = ?1 AND e.id = ?2
      UNION ALL
      SELECT 'participant', c.id, CASE WHEN c.id IS NOT NULL THEN p.role END
        FROM events AS e JOIN event_participants AS p ON p.event_id = e.id
        LEFT JOIN codex_entries AS c ON c.id = p.codex_entry_id AND c.project_id = e.project_id
        WHERE e.project_id = ?1 AND e.id = ?2
      UNION ALL
      SELECT 'scene', s.id, CASE WHEN s.id IS NOT NULL THEN l.incarnation_token END
        FROM events AS e JOIN scene_events AS l ON l.event_id = e.id
        LEFT JOIN tree_nodes AS s ON s.id = l.scene_id AND s.project_id = e.project_id
        WHERE e.project_id = ?1 AND e.id = ?2
      UNION ALL
      SELECT 'effect', other.id, NULL
        FROM events AS e JOIN event_relations AS r ON r.cause_event_id = e.id
        LEFT JOIN events AS other ON other.id = r.effect_event_id
          AND other.project_id = e.project_id AND r.project_id = e.project_id
        WHERE e.project_id = ?1 AND e.id = ?2
      UNION ALL
      SELECT 'cause', other.id, NULL
        FROM events AS e JOIN event_relations AS r ON r.effect_event_id = e.id
        LEFT JOIN events AS other ON other.id = r.cause_event_id
          AND other.project_id = e.project_id AND r.project_id = e.project_id
        WHERE e.project_id = ?1 AND e.id = ?2
    )`,
    [projectId, eventId],
    "all",
  );
  let version: number | null = null;
  let before: EventDeleteBefore | null = null;
  const participants: Array<AgentEventDeleteExpected["participants"][number]> =
    [];
  const sceneLinks: Array<AgentEventDeleteExpected["sceneLinks"][number]> = [];
  const effectEventIds: string[] = [];
  const causeEventIds: string[] = [];
  for (const [kind, id, value, total] of rows) {
    if (total !== rows.length || !isId(id)) return null;
    switch (kind) {
      case "event":
        if (version !== null || id !== eventId || !isVersion(value))
          return null;
        version = value;
        break;
      case "event_card":
        if (before !== null || id !== eventId) return null;
        before = readEventDeleteBefore(value);
        if (before === null) return null;
        break;
      case "participant":
        if (value !== null && typeof value !== "string") return null;
        participants.push({ codexEntryId: id, role: value });
        break;
      case "scene":
        if (typeof value !== "string") return null;
        sceneLinks.push({ sceneId: id, linkIncarnation: value });
        break;
      case "effect":
      case "cause":
        if (value !== null) return null;
        (kind === "effect" ? effectEventIds : causeEventIds).push(id);
        break;
      default:
        return null;
    }
  }
  if (version === null || before === null) return null;
  const expected = normalizeAgentEventDeleteExpected({
    kind: "delete_event",
    participants,
    sceneLinks,
    effectEventIds,
    causeEventIds,
  });
  if (!expected) return null;
  const sceneIds = sceneLinks.map(({ sceneId }) => sceneId);
  const codexLabels = await readRefLabelsByIds(
    readDb,
    "SELECT id, name FROM codex_entries",
    projectId,
    [
      ...participants.map(({ codexEntryId }) => codexEntryId),
      before.primaryCodexId,
      before.locationCodexId,
    ],
  );
  const sceneLabels = await readRefLabelsByIds(
    readDb,
    "SELECT id, title FROM tree_nodes",
    projectId,
    [...sceneIds, before.revealSceneId],
  );
  const eventLabels = await readRefLabelsByIds(
    readDb,
    "SELECT id, title FROM events",
    projectId,
    [...effectEventIds, ...causeEventIds],
  );
  return target(
    "delete_event",
    [{ kind: "event", id: eventId }],
    [
      { sourceKind: "event", sourceId: eventId, version: String(version) },
      {
        sourceKind: "event_delete_children",
        sourceId: eventId,
        contentHash: contentHash({
          participants: expected.participants,
          sceneLinks: expected.sceneLinks,
          effectEventIds: expected.effectEventIds,
          causeEventIds: expected.causeEventIds,
        }),
      },
    ],
    [{ id: eventId, version }],
    expected,
    {
      refLabels: new Map([...codexLabels, ...sceneLabels, ...eventLabels]),
      eventDelete: {
        eventTitle: before.title,
        before,
        participants,
        sceneIds,
        relations: [
          ...effectEventIds.map((effectEventId) => ({
            causeEventId: eventId,
            effectEventId,
          })),
          ...causeEventIds.map((causeEventId) => ({
            causeEventId,
            effectEventId: eventId,
          })),
        ],
        complete: true,
      },
    },
  );
}

async function readTreeCardFacts(
  readDb: CoreReadDbClient,
  projectId: string,
  ops: readonly Record<string, unknown>[],
  treeNodes: Map<string, TreeNodeBefore>,
): Promise<AgentApprovalCardFacts> {
  const ids = new Set<string>();
  for (const { op, nodeId, parentRef, newParentRef, pos } of ops) {
    const oldParent =
      op === "move" && typeof nodeId === "string"
        ? treeNodes.get(nodeId)?.parentId
        : null;
    for (const ref of [
      parentRef,
      newParentRef,
      isRecord(pos) ? pos.afterRef : null,
      oldParent,
    ]) {
      if (
        ids.size < MAX_TREE_NODES &&
        isId(ref) &&
        !ref.startsWith("tmp:") &&
        !treeNodes.has(ref)
      )
        ids.add(ref);
    }
  }
  const labels = await readRefLabelsByIds(
    readDb,
    "SELECT id, title FROM tree_nodes",
    projectId,
    ids,
  );
  for (const [id, title] of labels)
    treeNodes.set(id, { title, parentId: null });
  return { refLabels: new Map(), treeNodes };
}

export function createAgentApprovalTargetReader({
  readDb,
  eventPreviews,
  eventDeleteGate,
}: {
  readonly readDb: CoreReadDbClient;
  readonly eventDeleteGate?: AgentEventDeleteGate;
  readonly eventPreviews?: AgentApprovalEventPreviewDependencies;
}): (request: TargetRequest) => Promise<AgentApprovalTarget | null> {
  return async ({ projectId, toolName, modelInput }) => {
    if (
      !isId(projectId) ||
      !AGENT_APPROVAL_PROTECTED_TOOLS.has(toolName) ||
      !isRecord(modelInput)
    ) {
      return null;
    }

    if (
      toolName === "create_event" ||
      toolName === "update_event" ||
      toolName === "set_event_participants"
    ) {
      let observed: AgentApprovalTarget | null;
      if (toolName === "create_event") {
        observed = target(toolName, [], null, null);
      } else {
        const id = modelInput.eventId;
        if (!isId(id)) return null;
        try {
          const { rows } = await readDb(
            "SELECT id, version FROM events WHERE project_id = ? AND id = ? LIMIT 1",
            [projectId, id],
            "all",
          );
          const row = firstRow(rows);
          observed = row
            ? versionedTarget(toolName, "event", row[0], row[1])
            : null;
        } catch {
          eventPreviews?.hooks?.assertLive?.();
          return null;
        }
      }
      if (!observed || !eventPreviews) return observed;
      const event = observed.baseVersions?.[0];
      const cardFacts = await readAgentApprovalEventPreview(
        eventPreviews,
        { projectId, toolName, modelInput, event },
        (select, ids) => readRefLabelsByIds(readDb, select, projectId, ids),
      );
      if (!cardFacts) return observed;
      if (toolName !== "set_event_participants")
        return { ...observed, cardFacts };
      const hash = eventParticipantsHash(cardFacts.eventPreview);
      if (hash === undefined || !event || !observed.basis) return observed;
      return {
        ...observed,
        basis: [
          ...observed.basis,
          {
            sourceKind: "event_participants",
            sourceId: event.id,
            contentHash: hash,
          },
        ],
        cardFacts,
      };
    }

    if (toolName === "create_foreshadow") {
      return target(toolName, [], null, null, null, { refLabels: new Map() });
    }

    if (toolName === "create_codex_entry" || toolName === "create_snippet") {
      const refLabels =
        toolName === "create_codex_entry"
          ? await readRefLabels(
              readDb,
              "SELECT id, name FROM codex_entries WHERE project_id = ? AND id = ? LIMIT 1",
              projectId,
              modelInput.parentId,
            )
          : await readRefLabels(
              readDb,
              "SELECT id, title FROM tree_nodes WHERE project_id = ? AND id = ? AND node_type = 'scene' LIMIT 1",
              projectId,
              modelInput.sceneId,
            );
      return target(toolName, [], null, null, null, { refLabels });
    }

    try {
      if (toolName === "update_codex_entry") {
        const id = modelInput.id;
        if (!isId(id)) return null;
        const { rows } = await readDb(
          "SELECT id, version, name, summary, content, aliases FROM codex_entries WHERE project_id = ? AND id = ? LIMIT 1",
          [projectId, id],
          "all",
        );
        const [rowId, version, name, summary, content, aliases] =
          firstRow(rows) ?? [];
        if (
          !isId(rowId) ||
          typeof name !== "string" ||
          !isNullableString(summary) ||
          typeof content !== "string" ||
          !isNullableString(aliases)
        ) {
          return null;
        }
        return versionedTarget(toolName, "codex_entry", rowId, version, {
          refLabels: new Map(),
          codexBefore: {
            id: rowId,
            name,
            summary: summaryPlain(summary ?? ""),
            content,
            aliases: aliases ?? "[]",
          },
        });
      }

      if (toolName === "update_foreshadow") {
        const id = modelInput.id;
        if (!isId(id)) return null;
        const { rows } = await readDb(
          "SELECT id, version, title, intent, notes, load_bearing, payoff_confirmed, abandoned FROM foreshadows WHERE project_id = ? AND id = ? LIMIT 1",
          [projectId, id],
          "all",
        );
        const [
          rowId,
          version,
          title,
          intent,
          notes,
          loadBearing,
          payoffConfirmed,
          abandoned,
        ] = firstRow(rows) ?? [];
        if (
          !isId(rowId) ||
          typeof title !== "string" ||
          !isNullableString(intent) ||
          !isNullableString(notes) ||
          !isNullableString(loadBearing) ||
          (payoffConfirmed !== 0 && payoffConfirmed !== 1) ||
          (abandoned !== 0 && abandoned !== 1)
        ) {
          return null;
        }
        return versionedTarget(toolName, "foreshadow", rowId, version, {
          refLabels: new Map(),
          foreshadowBefore: {
            id: rowId,
            title,
            intent,
            notes,
            loadBearing,
            payoffConfirmed: payoffConfirmed === 1,
            abandoned: abandoned === 1,
          },
        });
      }

      if (toolName === "delete_event") {
        const id = modelInput.eventId;
        if (!isId(id)) return null;
        const target = await readEventDeleteTarget(readDb, projectId, id);
        if (target === null || !eventDeleteGate) return null;
        const verdict = await eventDeleteGate({ projectId, eventId: id });
        return verdict === "deletable" ? target : null;
      }

      if (
        toolName === "stamp_scene_event" ||
        toolName === "unstamp_scene_event"
      ) {
        const sceneId = modelInput.sceneId;
        const eventId = modelInput.eventId;
        if (!isId(sceneId) || !isId(eventId)) return null;
        const sourceId = JSON.stringify([sceneId, eventId]);
        if (!isId(sourceId)) return null;
        const { rows } = await readDb(
          "SELECT s.id AS scene_id, e.id AS event_id, e.version AS event_version, l.scene_id AS link_scene_id, l.incarnation_token AS link_incarnation, s.title AS scene_title, e.title AS event_title FROM tree_nodes AS s JOIN events AS e ON e.id = ? AND e.project_id = ? LEFT JOIN scene_events AS l ON l.scene_id = s.id AND l.event_id = e.id WHERE s.project_id = ? AND s.id = ? LIMIT 1",
          [eventId, projectId, projectId, sceneId],
          "all",
        );
        const row = firstRow(rows);
        if (
          !row ||
          row[0] !== sceneId ||
          row[1] !== eventId ||
          !isVersion(row[2])
        ) {
          return null;
        }
        const linked = row[3] !== null;
        if (linked && (row[3] !== sceneId || typeof row[4] !== "string"))
          return null;
        const linkIncarnation = linked ? (row[4] as string) : null;
        const expected: AgentApprovalExpected = {
          kind: "scene_event_link",
          linkIncarnation,
          eventVersion: row[2],
        };
        return target(
          toolName,
          [{ kind: "scene_event_link", id: sourceId }],
          [
            {
              sourceKind: "event",
              sourceId: eventId,
              version: String(row[2]),
            },
            {
              sourceKind: "scene_event_link",
              sourceId,
              contentHash: contentHash({ linked, linkIncarnation }),
            },
          ],
          null,
          expected,
          {
            refLabels: new Map([
              [sceneId, typeof row[5] === "string" ? row[5] : null],
              [eventId, typeof row[6] === "string" ? row[6] : null],
            ]),
            linkedBefore: linked,
          },
        );
      }

      if (
        toolName === "add_event_relation" ||
        toolName === "remove_event_relation"
      ) {
        const causeEventId = modelInput.causeEventId;
        const effectEventId = modelInput.effectEventId;
        if (
          !isId(causeEventId) ||
          !isId(effectEventId) ||
          causeEventId === effectEventId
        ) {
          return null;
        }
        const sourceId = JSON.stringify([causeEventId, effectEventId]);
        if (!isId(sourceId)) return null;
        // 関係の有無は Native の writer と同じく両端の組だけで決める
        // （作品の縛りは両端の出来事に掛かっている）。
        const { rows } = await readDb(
          "SELECT c.id AS cause_id, c.version AS cause_version, e.id AS effect_id, e.version AS effect_version, r.cause_event_id AS relation_cause_id, c.title AS cause_title, e.title AS effect_title FROM events AS c JOIN events AS e ON e.id = ? AND e.project_id = ? LEFT JOIN event_relations AS r ON r.cause_event_id = c.id AND r.effect_event_id = e.id WHERE c.project_id = ? AND c.id = ? LIMIT 1",
          [effectEventId, projectId, projectId, causeEventId],
          "all",
        );
        const row = firstRow(rows);
        if (
          !row ||
          row[0] !== causeEventId ||
          !isVersion(row[1]) ||
          row[2] !== effectEventId ||
          !isVersion(row[3])
        ) {
          return null;
        }
        const related = row[4] !== null;
        if (related && row[4] !== causeEventId) return null;
        const expected: AgentApprovalExpected = {
          kind: "event_relation",
          related,
          causeVersion: row[1],
          effectVersion: row[3],
        };
        return target(
          toolName,
          [{ kind: "event_relation", id: sourceId }],
          [
            {
              sourceKind: "event",
              sourceId: causeEventId,
              version: String(row[1]),
            },
            {
              sourceKind: "event",
              sourceId: effectEventId,
              version: String(row[3]),
            },
            {
              sourceKind: "event_relation",
              sourceId,
              contentHash: contentHash({
                causeEventId,
                effectEventId,
                related,
              }),
            },
          ],
          null,
          expected,
          {
            refLabels: new Map([
              [causeEventId, typeof row[5] === "string" ? row[5] : null],
              [effectEventId, typeof row[6] === "string" ? row[6] : null],
            ]),
            relatedBefore: related,
          },
        );
      }

      if (toolName === "apply_ai_tree_plan") {
        const refs = treeReferences(modelInput.ops);
        if (!refs) return null;
        const { ops, targetIds, ids, readIds } = refs;
        const { rows } =
          readIds.size === 0
            ? { rows: [] }
            : await readDb(
                `SELECT id, version, title, parent_id FROM tree_nodes WHERE project_id = ? AND id IN (${[...readIds].map(() => "?").join(", ")})`,
                [projectId, ...readIds],
                "all",
              );
        if (rows.length !== readIds.size) return null;
        const nodes = new Map<string, TreeNode>();
        const treeNodes = new Map<string, TreeNodeBefore>();
        for (const [id, version, title, parentId] of rows) {
          if (
            !isId(id) ||
            !readIds.has(id) ||
            typeof title !== "string" ||
            !isNullableString(parentId) ||
            treeNodes.has(id)
          ) {
            return null;
          }
          treeNodes.set(id, { title, parentId });
          if (targetIds.has(id)) {
            if (!isVersion(version)) return null;
            nodes.set(id, { id, version });
          }
        }
        const observation = treeObservation(projectId, refs, nodes, treeNodes);
        return {
          ...target(
            toolName,
            ids.map((id) => ({ kind: "tree_node", id })),
            observation.basis,
            observation.baseVersions,
            null,
            await readTreeCardFacts(readDb, projectId, ops, treeNodes),
          ),
          treeStateHash: observation.treeStateHash,
        };
      }

      return null;
    } catch {
      return null;
    }
  };
}
