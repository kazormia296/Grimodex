import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import type {
  NarrativeCorpusSnapshot,
  NarrativeSnapshotDiagnostic,
  ProjectNarrativeSourceRow,
} from "@/features/narrative-extraction/source/types";

type D4SourceRow = ProjectNarrativeSourceRow & {
  readonly unsettled: boolean;
  readonly externalConflict: boolean;
};

export interface D4SourceInput {
  readonly projectId: string;
  readonly language: string;
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly sceneIds: readonly string[];
  readonly confirmedSceneIds: readonly string[];
  readonly rows: readonly D4SourceRow[];
}

export type D4SourceResult =
  | { readonly ok: true; readonly snapshot: NarrativeCorpusSnapshot }
  | {
      readonly ok: false;
      readonly reason:
        | "invalid-scope"
        | "changed"
        | "out-of-scope"
        | "duplicate-row"
        | "missing-row"
        | "external-conflict"
        | "unsettled-edit"
        | "snapshot-invalid";
      readonly sceneId?: string;
      readonly diagnostics?: readonly NarrativeSnapshotDiagnostic[];
    };

export async function buildD4SourceSnapshot(
  input: D4SourceInput,
): Promise<D4SourceResult> {
  const { sceneIds, confirmedSceneIds, rows, projectId } = input;
  const scope = new Set(sceneIds);
  if (scope.size === 0 || scope.size !== sceneIds.length) {
    return { ok: false, reason: "invalid-scope" };
  }
  if (
    confirmedSceneIds.length !== sceneIds.length ||
    sceneIds.some((id, index) => id !== confirmedSceneIds[index])
  ) {
    return { ok: false, reason: "changed" };
  }

  const unexpected = rows.find((row) => !scope.has(row.nodeId));
  if (unexpected) {
    return { ok: false, reason: "out-of-scope", sceneId: unexpected.nodeId };
  }
  const byId = new Map<string, D4SourceRow>();
  for (const row of rows) {
    if (byId.has(row.nodeId)) {
      return { ok: false, reason: "duplicate-row", sceneId: row.nodeId };
    }
    byId.set(row.nodeId, row);
  }

  const ordered: D4SourceRow[] = [];
  for (const sceneId of sceneIds) {
    const row = byId.get(sceneId);
    if (!row) return { ok: false, reason: "missing-row", sceneId };
    ordered.push(row);
  }
  const conflict = ordered.find((row) => row.externalConflict);
  if (conflict) {
    return { ok: false, reason: "external-conflict", sceneId: conflict.nodeId };
  }
  const unsettled = ordered.find((row) => row.unsettled);
  if (unsettled) {
    return { ok: false, reason: "unsettled-edit", sceneId: unsettled.nodeId };
  }

  try {
    const result = await buildNarrativeCorpusSnapshot({
      snapshotId: input.snapshotId,
      createdAt: input.createdAt,
      language: input.language,
      origin: { kind: "grimodex-project", projectId },
      documents: ordered.map((row, orderIndex) => ({
        sourceKey: `project:scene:${row.nodeId}`,
        parentSourceKey:
          row.parentId !== null && scope.has(row.parentId)
            ? `project:scene:${row.parentId}`
            : null,
        title: row.title,
        orderIndex,
        proseMirrorJson: row.content,
        origin: {
          kind: "project-node",
          projectId,
          nodeId: row.nodeId,
          sourceVersion: row.version,
          sourceUpdatedAt: row.updatedAt,
          sourceUri: row.sourceUri,
        },
      })),
      omissions: [],
    });
    return result.ok ? result : { ...result, reason: "snapshot-invalid" };
  } catch {
    return { ok: false, reason: "snapshot-invalid" };
  }
}
