import {
  flushQuiescenceParticipantsForScopes,
  getQuiescenceParticipantRegistryRevision,
  hasPendingQuiescenceParticipantsForScopes,
  type QuiescenceParticipantScope,
} from "@/application/lifecycle/quiescenceParticipants";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import type { MutationAuthority } from "@/features/concurrency/mutationAuthority";
import {
  awaitPendingAuthoritativeMutations,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
import {
  flushWriteBacksForScenes,
  hasPendingWriteBack,
} from "@/features/external-mount/writeBack";
import {
  hasExternalMountReloadConflictForScene,
  settleExternalMountMutationsForSourceUris,
} from "@/features/external-mount/mountManager";
import {
  awaitCoordinatedDocumentMutationsForDocuments,
  hasPendingCoordinatedDocumentMutation,
} from "@/features/editor/document/documentSaveCoordinator";
import {
  flushAutoSavesForEntity,
  getAutoSaveRegistryRevision,
  hasPendingOrFailedAutoSaveForDocument,
} from "@/hooks/useAutoSave";
import {
  listNodes,
  loadProjectNarrativeSourceRows,
  type TreeNodeLite,
} from "@/features/tree/api";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import {
  getPanelWindowHandle,
  isPanelWindow,
} from "@/features/layout/multiwindow/panelWindow";
import { waitForTreeTopologyMutationsIdle } from "@/application/tree/treeTopologyMutationRegistry";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import { freezeDeep } from "@/features/narrative-extraction/source/immutability";
import type { NarrativeScopeAuthorityDocumentInputV2 } from "@/features/narrative-extraction/source/scopeAuthorityBasisV2";
import type {
  NarrativeCorpusSnapshot,
  NarrativeSnapshotDiagnostic,
  ProjectNarrativeSourceRow,
} from "@/features/narrative-extraction/source/types";

export type ScopeFlushBlockedReason =
  | "external-conflict"
  | "save-failed"
  | "authority-changed"
  | "document-unavailable"
  | "scope-not-quiescent";

export interface ScopeFlushResult {
  status: "already-clean" | "flushed" | "blocked";
  blockedDocuments: Array<{
    sceneId: string;
    reason: ScopeFlushBlockedReason;
  }>;
}

/**
 * How the requested Scene list relates to the folder.
 * - `folder-exact` (default): the list must be exactly the folder's full
 *   persisted DFS Scene list.
 * - `requested-direct-children`: each requested Scene must be a direct child
 *   Scene of the folder; other Scenes of the folder are neither required nor
 *   read nor awaited. Never persisted: it is not part of the Run scope or spec.
 */
export type NarrativeSceneScopeMode =
  | "folder-exact"
  | "requested-direct-children";

export interface NarrativeSceneScopeOptions {
  readonly sceneScopeMode?: NarrativeSceneScopeMode;
}

export interface ProjectSnapshotAdapterServices {
  /** A detached renderer cannot observe or flush another window's dirty draft. */
  canFlushCompleteScope?: () => boolean | Promise<boolean>;
  isAuthorityCurrent: (authority: MutationAuthority) => boolean;
  hasExternalConflict: (sceneId: string) => boolean;
  hasPendingAutoSave: (sceneId: string) => boolean;
  hasPendingDraft: (sceneId: string) => boolean;
  hasPendingWriteBack: (sceneId: string) => boolean;
  hasPendingDocumentMutation: (sceneId: string) => boolean;
  flushAutoSaves: (sceneId: string) => Promise<void>;
  flushDrafts: (sceneId: string) => Promise<void>;
  flushWriteBacks: (sceneIds: readonly string[]) => Promise<void>;
  flushDocumentMutations: (sceneIds: readonly string[]) => Promise<void>;
  loadSourceRows: (
    projectId: string,
    orderedSceneIds: readonly string[],
  ) => Promise<ProjectNarrativeSourceRow[]>;
  /** Final external-watcher fence held immediately before publishing. */
  settleExternalSourceMutations?: (
    projectId: string,
    folderId: string,
    sourceRows: readonly ProjectNarrativeSourceRow[],
    /** Passed only when a non-default scope mode was requested. */
    options?: NarrativeSceneScopeOptions,
  ) => Promise<void>;
  /** Optional production preflight; dependency-injected pure tests may omit it. */
  validateSceneScope?: (
    projectId: string,
    folderId: string,
    orderedSceneIds: readonly string[],
    /** Passed only when a non-default scope mode was requested. */
    options?: NarrativeSceneScopeOptions,
  ) => Promise<PersistedNarrativeSceneScopeResult>;
  /** Cross-registry revision used to repeat a scoped drain to a fixed point. */
  getScopeRevision?: () => string;
  /** Production mutation-admission boundary held from scope drain through seal. */
  acquireSourceReadLease?: () =>
    | {
        openReadPhase: () => void;
        release: () => void;
      }
    | Promise<{
        openReadPhase: () => void;
        release: () => void;
      }>;
  createSnapshotId: () => string;
  now: () => string;
}

export interface ProjectNarrativeSnapshotRequest {
  projectId: string;
  folderId: string;
  language: string;
  sceneIds: readonly string[];
  authority: MutationAuthority;
  /**
   * Omitted means `folder-exact`. Transient adapter argument only; it must not
   * be copied into a Run scope, spec digest, or sealed value.
   */
  sceneScopeMode?: NarrativeSceneScopeMode;
}

export type ProjectNarrativeSnapshotResult =
  | {
      ok: true;
      snapshot: NarrativeCorpusSnapshot;
      scopeAuthorityDocuments: readonly NarrativeScopeAuthorityDocumentInputV2[];
      flush: ScopeFlushResult;
    }
  | {
      ok: false;
      diagnostics: readonly NarrativeSnapshotDiagnostic[];
      flush?: ScopeFlushResult;
    };

function treeNodeScope(sceneId: string): QuiescenceParticipantScope {
  return { kind: "tree-node", entityId: sceneId };
}

function sceneDocumentKeys(sceneId: string) {
  return [
    { kind: "tree" as const, id: sceneId, storage: "database" as const },
    { kind: "tree" as const, id: sceneId, storage: "file" as const },
  ];
}

function hasPendingSceneAutoSave(sceneId: string): boolean {
  return (
    hasPendingOrFailedAutoSaveForDocument({
      kind: "tree",
      id: sceneId,
      storage: "database",
    }) ||
    hasPendingOrFailedAutoSaveForDocument({
      kind: "tree",
      id: sceneId,
      storage: "file",
    })
  );
}

type PersistedNarrativeTreeNode = Pick<
  TreeNodeLite,
  "id" | "parentId" | "nodeType" | "sortOrder"
>;

export type PersistedNarrativeSceneScopeResult =
  | {
      readonly ok: true;
      readonly sceneIds: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: "folder-unavailable" | "invalid-tree";
    };

/**
 * Include the selected folder itself so an empty external mount still fences
 * root-wide watcher reconciliation before an empty corpus can be published.
 */
export function collectNarrativeExternalSourceUris(
  nodes: readonly Pick<
    TreeNodeLite,
    "id" | "parentId" | "nodeType" | "sourceUri"
  >[],
  folderId: string,
  sourceRows: readonly Pick<ProjectNarrativeSourceRow, "sourceUri">[],
): string[] {
  const sourceUris = new Set(
    sourceRows
      .map((row) => row.sourceUri)
      .filter((sourceUri): sourceUri is string => sourceUri !== null),
  );
  const childrenByParent = new Map<string, typeof nodes>();
  for (const node of nodes) {
    if (node.parentId === null) continue;
    childrenByParent.set(node.parentId, [
      ...(childrenByParent.get(node.parentId) ?? []),
      node,
    ]);
  }
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const pendingFolderIds = [folderId];
  const visitedFolderIds = new Set<string>();
  while (pendingFolderIds.length > 0) {
    const currentFolderId = pendingFolderIds.pop();
    if (!currentFolderId || visitedFolderIds.has(currentFolderId)) continue;
    visitedFolderIds.add(currentFolderId);
    const folder = nodesById.get(currentFolderId);
    if (!folder || folder.nodeType !== "folder") continue;
    if (folder.sourceUri !== null) sourceUris.add(folder.sourceUri);
    for (const child of childrenByParent.get(currentFolderId) ?? []) {
      if (child.nodeType === "folder") pendingFolderIds.push(child.id);
    }
  }
  return [...sourceUris];
}

type PersistedFolderResolution =
  | { readonly ok: true; readonly folder: PersistedNarrativeTreeNode }
  | {
      readonly ok: false;
      readonly reason: "folder-unavailable" | "invalid-tree";
    };

/**
 * The folder must exist as a folder and every ancestor up to the root must be
 * a folder too (no cycles). Shared by the folder-exact and the
 * requested-direct-children derivations so both mean the same thing.
 */
function resolvePersistedFolderWithAncestors(
  nodesById: ReadonlyMap<string, PersistedNarrativeTreeNode>,
  folderId: string,
): PersistedFolderResolution {
  const requestedFolder = nodesById.get(folderId);
  if (!requestedFolder || requestedFolder.nodeType !== "folder") {
    return { ok: false, reason: "folder-unavailable" };
  }
  const ancestorIds = new Set<string>();
  let ancestor: PersistedNarrativeTreeNode | undefined = requestedFolder;
  while (ancestor) {
    if (ancestorIds.has(ancestor.id)) {
      return { ok: false, reason: "invalid-tree" };
    }
    ancestorIds.add(ancestor.id);
    if (ancestor.parentId === null) break;
    const parent: PersistedNarrativeTreeNode | undefined = nodesById.get(
      ancestor.parentId,
    );
    if (!parent || parent.nodeType !== "folder") {
      return { ok: false, reason: "invalid-tree" };
    }
    ancestor = parent;
  }
  return { ok: true, folder: requestedFolder };
}

/**
 * `requested-direct-children` derivation. Returns the requested Scenes that
 * are, in the persisted tree, direct child Scenes of the folder, in tree
 * order. A requested id that is missing, not a Scene, or not a direct child is
 * simply absent from the result, so the caller's existing "unavailable" /
 * "changed" comparisons fail closed with their usual codes.
 *
 * Deliberately NOT checked: other Scenes of the folder, and the consistency of
 * siblings that were not requested (duplicate sort keys, etc.). Checked: the
 * folder and its ancestors, a requested Scene having children, and ambiguous
 * (equal) sort keys between requested Scenes.
 */
export function deriveRequestedDirectChildSceneScope(
  nodes: readonly PersistedNarrativeTreeNode[],
  folderId: string,
  requestedSceneIds: readonly string[],
): PersistedNarrativeSceneScopeResult {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const folderResolution = resolvePersistedFolderWithAncestors(
    nodesById,
    folderId,
  );
  if (!folderResolution.ok) return folderResolution;

  const parentIdsWithChildren = new Set<string>();
  for (const node of nodes) {
    if (node.parentId !== null) parentIdsWithChildren.add(node.parentId);
  }
  const accepted: PersistedNarrativeTreeNode[] = [];
  for (const sceneId of new Set(requestedSceneIds)) {
    const node = nodesById.get(sceneId);
    if (!node || node.nodeType !== "scene" || node.parentId !== folderId) {
      continue;
    }
    if (parentIdsWithChildren.has(node.id)) {
      return { ok: false, reason: "invalid-tree" };
    }
    accepted.push(node);
  }
  accepted.sort((left, right) => cmpKeys(left.sortOrder, right.sortOrder));
  for (let index = 1; index < accepted.length; index += 1) {
    if (
      cmpKeys(accepted[index - 1].sortOrder, accepted[index].sortOrder) === 0
    ) {
      return { ok: false, reason: "invalid-tree" };
    }
  }
  return { ok: true, sceneIds: accepted.map((node) => node.id) };
}

/**
 * Source URIs to settle/verify for `requested-direct-children`: only the
 * requested Scenes' own files. The folder and external-mount root (`.mount`)
 * are excluded: verification of a directory/mount target requires every file
 * below it to be among the expectations, which sibling Scenes would break.
 */
export function collectRequestedSceneExternalSourceUris(
  sourceRows: readonly Pick<ProjectNarrativeSourceRow, "sourceUri">[],
): string[] {
  return [
    ...new Set(
      sourceRows
        .map((row) => row.sourceUri)
        .filter((sourceUri): sourceUri is string => sourceUri !== null),
    ),
  ];
}

/**
 * Resolve the same persisted DFS order used by the tree UI without trusting
 * the optimistic Zustand tree. Invalid/orphaned/cyclic subtrees are omitted,
 * which makes the caller fail closed when a requested Scene cannot be reached.
 */
export function derivePersistedNarrativeSceneScope(
  nodes: readonly PersistedNarrativeTreeNode[],
  folderId: string,
): PersistedNarrativeSceneScopeResult {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const folderResolution = resolvePersistedFolderWithAncestors(
    nodesById,
    folderId,
  );
  if (!folderResolution.ok) return folderResolution;
  return walkPersistedScenes(nodes, folderResolution.folder.id, null);
}

/** 作品の根から一度だけたどり、未到達の節も壊れた木として扱う。 */
export function derivePersistedProjectSceneScope(
  nodes: readonly PersistedNarrativeTreeNode[],
  folderIds: ReadonlySet<string> | null,
): PersistedNarrativeSceneScopeResult {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (
    byId.size !== nodes.length ||
    nodes.some(
      (node) =>
        !node.id || !["scene", "folder", "note"].includes(node.nodeType),
    )
  )
    return { ok: false, reason: "invalid-tree" };
  if (
    folderIds &&
    (!folderIds.size ||
      [...folderIds].some((id) => byId.get(id)?.nodeType !== "folder"))
  )
    return { ok: false, reason: "folder-unavailable" };
  return walkPersistedScenes(nodes, null, folderIds);
}

function walkPersistedScenes(
  nodes: readonly PersistedNarrativeTreeNode[],
  root: string | null,
  folderIds: ReadonlySet<string> | null,
): PersistedNarrativeSceneScopeResult {
  const childrenByParent = new Map<
    string | null,
    PersistedNarrativeTreeNode[]
  >();
  for (const node of nodes) {
    const siblings = childrenByParent.get(node.parentId) ?? [];
    siblings.push(node);
    childrenByParent.set(node.parentId, siblings);
  }
  for (const siblings of childrenByParent.values()) {
    siblings.sort((left, right) => cmpKeys(left.sortOrder, right.sortOrder));
  }

  const orderedSceneIds: string[] = [];
  const visitedFolders = new Set<string | null>();
  const visitingFolders = new Set<string | null>();
  let visited = 0;
  let invalidSubtree = false;
  const walkFolder = (folderId: string | null, selected: boolean) => {
    if (visitingFolders.has(folderId)) {
      invalidSubtree = true;
      return;
    }
    if (visitedFolders.has(folderId)) return;
    visitingFolders.add(folderId);
    const children = childrenByParent.get(folderId) ?? [];
    for (let index = 1; index < children.length; index += 1) {
      if (
        cmpKeys(children[index - 1].sortOrder, children[index].sortOrder) === 0
      ) {
        invalidSubtree = true;
        visitingFolders.delete(folderId);
        return;
      }
    }
    for (const child of children) {
      if (
        child.nodeType !== "folder" &&
        (childrenByParent.get(child.id)?.length ?? 0) > 0
      ) {
        invalidSubtree = true;
        break;
      }
      visited++;
      if (child.nodeType === "scene" && selected) {
        orderedSceneIds.push(child.id);
      } else if (child.nodeType === "folder") {
        walkFolder(child.id, selected || !!folderIds?.has(child.id));
      }
    }
    visitingFolders.delete(folderId);
    visitedFolders.add(folderId);
  };

  walkFolder(root, folderIds === null);
  return invalidSubtree || (root === null && visited !== nodes.length)
    ? { ok: false, reason: "invalid-tree" }
    : { ok: true, sceneIds: orderedSceneIds };
}

/** Default `requested-direct-children` validation: reads only requested rows. */
async function validateRequestedDirectChildScope(
  projectId: string,
  folderId: string,
  requestedSceneIds: readonly string[],
): Promise<PersistedNarrativeSceneScopeResult> {
  await awaitPendingAuthoritativeMutations();
  await waitForTreeTopologyMutationsIdle();
  const initialScope = deriveRequestedDirectChildSceneScope(
    await listNodes(projectId),
    folderId,
    requestedSceneIds,
  );
  if (!initialScope.ok) return initialScope;
  const initialRows = await loadProjectNarrativeSourceRows(
    projectId,
    initialScope.sceneIds,
  );
  await settleExternalMountMutationsForSourceUris(
    collectRequestedSceneExternalSourceUris(initialRows),
    initialRows.flatMap((row) =>
      row.sourceUri === null ? [] : [{ sourceUri: row.sourceUri }],
    ),
  );
  const persistedScope = deriveRequestedDirectChildSceneScope(
    await listNodes(projectId),
    folderId,
    requestedSceneIds,
  );
  if (!persistedScope.ok) return persistedScope;
  const availableRows = await loadProjectNarrativeSourceRows(
    projectId,
    persistedScope.sceneIds,
  );
  const available = new Set(availableRows.map((row) => row.nodeId));
  return {
    ok: true,
    sceneIds: persistedScope.sceneIds.filter((sceneId) =>
      available.has(sceneId),
    ),
  };
}

export const defaultProjectSnapshotAdapterServices: ProjectSnapshotAdapterServices =
  {
    canFlushCompleteScope: async () => {
      if (isPanelWindow()) return false;
      // These panels own tree-node draft participants in another renderer.
      // Until cross-window flush acknowledgements land, an open panel is
      // conservatively treated as potentially dirty.
      for (const panelId of [
        "scenes",
        "grid",
        "map",
        "timeline",
        "chronicle",
      ] as const) {
        if (await getPanelWindowHandle(panelId)) return false;
      }
      return true;
    },
    isAuthorityCurrent: isCurrentMutationAuthority,
    hasExternalConflict: (sceneId) =>
      hasExternalEditConflictForId(sceneId) ||
      hasExternalMountReloadConflictForScene(sceneId),
    hasPendingAutoSave: hasPendingSceneAutoSave,
    hasPendingDraft: (sceneId) =>
      hasPendingQuiescenceParticipantsForScopes([treeNodeScope(sceneId)]),
    hasPendingWriteBack,
    hasPendingDocumentMutation: (sceneId) =>
      sceneDocumentKeys(sceneId).some(hasPendingCoordinatedDocumentMutation),
    flushAutoSaves: (sceneId) => flushAutoSavesForEntity("tree", sceneId),
    flushDrafts: (sceneId) =>
      flushQuiescenceParticipantsForScopes([treeNodeScope(sceneId)]),
    flushWriteBacks: flushWriteBacksForScenes,
    flushDocumentMutations: (sceneIds) =>
      awaitCoordinatedDocumentMutationsForDocuments(
        sceneIds.flatMap(sceneDocumentKeys),
      ),
    loadSourceRows: loadProjectNarrativeSourceRows,
    settleExternalSourceMutations: async (
      projectId,
      folderId,
      sourceRows,
      options,
    ) => {
      if (options?.sceneScopeMode === "requested-direct-children") {
        // Requested Scenes' own files only: no folder / `.mount` target.
        await settleExternalMountMutationsForSourceUris(
          collectRequestedSceneExternalSourceUris(sourceRows),
          sourceRows.flatMap((row) =>
            row.sourceUri === null
              ? []
              : [{ sourceUri: row.sourceUri, content: row.content }],
          ),
        );
        return;
      }
      const nodes = await listNodes(projectId);
      const folder = nodes.find(
        (node) => node.id === folderId && node.nodeType === "folder",
      );
      if (!folder) {
        throw new Error("Narrative source folder is unavailable");
      }
      await settleExternalMountMutationsForSourceUris(
        collectNarrativeExternalSourceUris(nodes, folder.id, sourceRows),
        sourceRows.flatMap((row) =>
          row.sourceUri === null
            ? []
            : [{ sourceUri: row.sourceUri, content: row.content }],
        ),
      );
    },
    validateSceneScope: async (
      projectId,
      folderId,
      requestedSceneIds,
      options,
    ) => {
      if (options?.sceneScopeMode === "requested-direct-children") {
        return validateRequestedDirectChildScope(
          projectId,
          folderId,
          requestedSceneIds,
        );
      }
      await awaitPendingAuthoritativeMutations();
      await waitForTreeTopologyMutationsIdle();
      const initialNodes = await listNodes(projectId);
      const initialScope = derivePersistedNarrativeSceneScope(
        initialNodes,
        folderId,
      );
      if (!initialScope.ok) return initialScope;
      const initialFolder = initialNodes.find(
        (node) => node.id === folderId && node.nodeType === "folder",
      );
      if (!initialFolder) {
        return { ok: false, reason: "folder-unavailable" };
      }
      const initialRows = await loadProjectNarrativeSourceRows(
        projectId,
        initialScope.sceneIds,
      );
      await settleExternalMountMutationsForSourceUris(
        collectNarrativeExternalSourceUris(
          initialNodes,
          initialFolder.id,
          initialRows,
        ),
        initialRows.flatMap((row) =>
          row.sourceUri === null ? [] : [{ sourceUri: row.sourceUri }],
        ),
      );
      const persistedScope = derivePersistedNarrativeSceneScope(
        await listNodes(projectId),
        folderId,
      );
      if (!persistedScope.ok) return persistedScope;
      const availableRows = await loadProjectNarrativeSourceRows(
        projectId,
        persistedScope.sceneIds,
      );
      const available = new Set(availableRows.map((row) => row.nodeId));
      return {
        ok: true,
        sceneIds: persistedScope.sceneIds.filter((sceneId) =>
          available.has(sceneId),
        ),
      };
    },
    getScopeRevision: () =>
      `${getAutoSaveRegistryRevision()}:${getQuiescenceParticipantRegistryRevision()}`,
    acquireSourceReadLease: async () => {
      const lease =
        await acquireQuiescenceLeaseAfterTimelapseGenesis("narrative-snapshot");
      return {
        openReadPhase: lease.openControlledReadPhase,
        release: () => lease.release(),
      };
    },
    createSnapshotId: () => crypto.randomUUID(),
    now: () => new Date().toISOString(),
  };

const MAX_SCOPE_DRAIN_ROUNDS = 50;

async function canFlushCompleteSnapshotScope(
  services: ProjectSnapshotAdapterServices,
): Promise<boolean> {
  try {
    return (await services.canFlushCompleteScope?.()) ?? true;
  } catch {
    return false;
  }
}

/**
 * Drain every dirty Scene persistence surface in the selected corpus.
 * One failure blocks the whole snapshot, but the remaining targets are still
 * attempted so the review UI can report every blocked document at once.
 */
export async function flushProjectNarrativeScope(
  request: {
    projectId?: string;
    sceneIds: readonly string[];
    authority: MutationAuthority;
  },
  services: ProjectSnapshotAdapterServices = defaultProjectSnapshotAdapterServices,
): Promise<ScopeFlushResult> {
  if (
    (request.projectId !== undefined &&
      request.projectId !== request.authority.projectId) ||
    !services.isAuthorityCurrent(request.authority)
  ) {
    return {
      status: "blocked",
      blockedDocuments: request.sceneIds.map((sceneId) => ({
        sceneId,
        reason: "authority-changed" as const,
      })),
    };
  }

  let hadDirtyDocument = false;
  for (let round = 0; round < MAX_SCOPE_DRAIN_ROUNDS; round += 1) {
    const blockedDocuments: ScopeFlushResult["blockedDocuments"] = [];
    const revisionAtStart = services.getScopeRevision?.();
    let authorityStillCurrent = true;

    for (const sceneId of request.sceneIds) {
      if (!authorityStillCurrent) {
        blockedDocuments.push({ sceneId, reason: "authority-changed" });
        continue;
      }
      if (services.hasExternalConflict(sceneId)) {
        blockedDocuments.push({ sceneId, reason: "external-conflict" });
        continue;
      }

      const hasAutoSave = services.hasPendingAutoSave(sceneId);
      const hasDraft = services.hasPendingDraft(sceneId);
      const hasWriteBack = services.hasPendingWriteBack(sceneId);
      const hasDocumentMutation = services.hasPendingDocumentMutation(sceneId);
      if (!hasAutoSave && !hasDraft && !hasWriteBack && !hasDocumentMutation) {
        continue;
      }
      hadDirtyDocument = true;

      try {
        if (hasDocumentMutation) {
          await services.flushDocumentMutations([sceneId]);
        }
        if (hasAutoSave) await services.flushAutoSaves(sceneId);
        if (
          hasAutoSave &&
          hasDraft &&
          !services.isAuthorityCurrent(request.authority)
        ) {
          authorityStillCurrent = false;
          blockedDocuments.push({ sceneId, reason: "authority-changed" });
          continue;
        }
        if (hasDraft) await services.flushDrafts(sceneId);
        if (
          (hasWriteBack || services.hasPendingWriteBack(sceneId)) &&
          services.isAuthorityCurrent(request.authority)
        ) {
          await services.flushWriteBacks([sceneId]);
        }
      } catch {
        authorityStillCurrent = services.isAuthorityCurrent(request.authority);
        blockedDocuments.push({
          sceneId,
          reason: !authorityStillCurrent
            ? "authority-changed"
            : services.hasExternalConflict(sceneId)
              ? "external-conflict"
              : "save-failed",
        });
        continue;
      }

      authorityStillCurrent = services.isAuthorityCurrent(request.authority);
      if (!authorityStillCurrent) {
        blockedDocuments.push({ sceneId, reason: "authority-changed" });
      }
    }

    if (blockedDocuments.length > 0) {
      return { status: "blocked", blockedDocuments };
    }
    const conflictsAfterFlush = request.sceneIds.filter((sceneId) =>
      services.hasExternalConflict(sceneId),
    );
    if (conflictsAfterFlush.length > 0) {
      return {
        status: "blocked",
        blockedDocuments: conflictsAfterFlush.map((sceneId) => ({
          sceneId,
          reason: "external-conflict" as const,
        })),
      };
    }
    if (!services.getScopeRevision) {
      return {
        status: hadDirtyDocument ? "flushed" : "already-clean",
        blockedDocuments: [],
      };
    }

    const revisionAfterFlush = services.getScopeRevision();
    const stillPending = request.sceneIds.some(
      (sceneId) =>
        services.hasPendingAutoSave(sceneId) ||
        services.hasPendingDraft(sceneId) ||
        services.hasPendingWriteBack(sceneId) ||
        services.hasPendingDocumentMutation(sceneId),
    );
    if (revisionAtStart === revisionAfterFlush && !stillPending) {
      return {
        status: hadDirtyDocument ? "flushed" : "already-clean",
        blockedDocuments: [],
      };
    }
  }

  return {
    status: "blocked",
    blockedDocuments: request.sceneIds.map((sceneId) => ({
      sceneId,
      reason: "scope-not-quiescent" as const,
    })),
  };
}

function diagnostic(
  code: string,
  message: string,
  documentSourceKey?: string,
): NarrativeSnapshotDiagnostic {
  return {
    code,
    message,
    ...(documentSourceKey ? { documentSourceKey } : {}),
  };
}

/**
 * DR-IRB-2: the coarse cause of an exception thrown while the snapshot reads or
 * re-verifies its source. Only `ipc-timeout` and `query-failed` prove that the
 * read or its transport failed; everything else (a rejected pending mutation,
 * an external-mount conflict, a lifecycle cancellation, an unknown error) may
 * still mean the source is changing, so it keeps its fail-closed meaning.
 */
export type SnapshotReadFailureCause =
  | "ipc-timeout"
  | "query-failed"
  | "lifecycle"
  | "other";

const IPC_TIMEOUT_MESSAGE = /^IPC timeout after \d+ms: /;
const READ_ONLY_SQL = /^\s*(?:select|with)\b/i;
const LIFECYCLE_IPC_CODES: ReadonlySet<string> = new Set([
  "IPC_READ_CANCELLED",
  "IPC_DERIVED_CANCELLED",
  "IPC_MUTATION_CANCELLED",
  "WORKSPACE_SWITCHING",
  "NO_WORKSPACE_OPEN",
]);
const MAX_CAUSE_DEPTH = 8;

function isSelectQueryFailure(error: object): boolean {
  // Duck-typed: a lazy chunk may carry a DrizzleQueryError whose constructor is
  // not this bundle's. Only a failed SELECT proves a failed read; the failed
  // query of a rejected write must not be reported as a read failure.
  const { query, params } = error as { query?: unknown; params?: unknown };
  return (
    typeof query === "string" &&
    Array.isArray(params) &&
    READ_ONLY_SQL.test(query)
  );
}

/**
 * Classifies by the exception's own type and its `cause` chain only. It never
 * descends into `AggregateError.errors`: those are the failures of pending
 * mutations or external-source tasks, which can mean the source really changed.
 * The result never contains the exception's text, which can carry SQL, params
 * or Scene content.
 */
export function classifySnapshotReadFailure(
  error: unknown,
): SnapshotReadFailureCause {
  let sawLifecycle = false;
  let sawSelectFailure = false;
  const seen = new Set<object>();
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_DEPTH &&
    current !== null &&
    typeof current === "object" &&
    !seen.has(current);
    depth += 1
  ) {
    seen.add(current);
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (code === "IPC_TIMEOUT") return "ipc-timeout";
    if (current instanceof Error && IPC_TIMEOUT_MESSAGE.test(current.message)) {
      return "ipc-timeout";
    }
    if (typeof code === "string" && LIFECYCLE_IPC_CODES.has(code)) {
      sawLifecycle = true;
    }
    if (isSelectQueryFailure(current)) sawSelectFailure = true;
    current = cause;
  }
  if (sawLifecycle) return "lifecycle";
  return sawSelectFailure ? "query-failed" : "other";
}

function withFailureCause(message: string, error: unknown): string {
  return `${message} (cause: ${classifySnapshotReadFailure(error)})`;
}

/**
 * For the fences that otherwise report SNAPSHOT_SOURCE_CHANGED when they throw:
 * a proven read/transport failure is a read failure; any other exception keeps
 * the conservative SOURCE_CHANGED. Either way the snapshot fails closed.
 */
function sourceReadOrChangedCode(
  error: unknown,
): "SNAPSHOT_SOURCE_READ_FAILED" | "SNAPSHOT_SOURCE_CHANGED" {
  const cause = classifySnapshotReadFailure(error);
  return cause === "ipc-timeout" || cause === "query-failed"
    ? "SNAPSHOT_SOURCE_READ_FAILED"
    : "SNAPSHOT_SOURCE_CHANGED";
}

const NARRATIVE_SOURCE_ROW_FIELDS = [
  "nodeId",
  "parentId",
  "title",
  "content",
  "sortOrder",
  "storyTimeOrder",
  "orderIndex",
  "version",
  "updatedAt",
  "sourceUri",
] as const satisfies readonly (keyof ProjectNarrativeSourceRow)[];

function sourceRowsMatch(
  before: readonly ProjectNarrativeSourceRow[],
  after: readonly ProjectNarrativeSourceRow[],
): boolean {
  return (
    before.length === after.length &&
    before.every((row, index) => {
      const candidate = after[index];
      return (
        candidate !== undefined &&
        NARRATIVE_SOURCE_ROW_FIELDS.every(
          (field) => row[field] === candidate[field],
        )
      );
    })
  );
}

/** Build an immutable corpus only after every Scene in the scope is durable. */
export async function buildProjectNarrativeSnapshot(
  untrustedRequest: ProjectNarrativeSnapshotRequest,
  services: ProjectSnapshotAdapterServices = defaultProjectSnapshotAdapterServices,
): Promise<ProjectNarrativeSnapshotResult> {
  const request = freezeDeep<ProjectNarrativeSnapshotRequest>({
    projectId: untrustedRequest.projectId,
    folderId: untrustedRequest.folderId,
    language: untrustedRequest.language,
    sceneIds: [...untrustedRequest.sceneIds],
    authority: {
      projectId: untrustedRequest.authority.projectId,
      currentProjectId: untrustedRequest.authority.currentProjectId,
      workspacePath: untrustedRequest.authority.workspacePath,
      workspaceOpenRevision: untrustedRequest.authority.workspaceOpenRevision,
    },
    // Anything but the one explicit value stays folder-exact (fail closed).
    ...(untrustedRequest.sceneScopeMode === "requested-direct-children"
      ? { sceneScopeMode: "requested-direct-children" as const }
      : {}),
  });
  // Non-default options are forwarded only when selected, so the default path
  // keeps calling the injected services with their original arguments.
  const scopeOptions: NarrativeSceneScopeOptions | undefined =
    request.sceneScopeMode === "requested-direct-children"
      ? { sceneScopeMode: "requested-direct-children" }
      : undefined;
  const callValidateSceneScope = (
    validate: NonNullable<ProjectSnapshotAdapterServices["validateSceneScope"]>,
  ) =>
    scopeOptions
      ? validate(
          request.projectId,
          request.folderId,
          request.sceneIds,
          scopeOptions,
        )
      : validate(request.projectId, request.folderId, request.sceneIds);
  if (!(await canFlushCompleteSnapshotScope(services))) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SNAPSHOT_SCOPE_NOT_FLUSHED",
          "Close detached Scene-related panels and retry from the primary window so every dirty Scene can be flushed",
        ),
      ],
    };
  }
  if (request.projectId !== request.authority.projectId) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SNAPSHOT_AUTHORITY_MISMATCH",
          "Requested Project does not match the captured mutation authority",
        ),
      ],
    };
  }
  if (!services.isAuthorityCurrent(request.authority)) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SNAPSHOT_AUTHORITY_CHANGED",
          "Project or workspace authority changed before snapshot creation",
        ),
      ],
    };
  }

  const uniqueSceneIds = new Set(request.sceneIds);
  if (uniqueSceneIds.size !== request.sceneIds.length) {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SNAPSHOT_DUPLICATE_SOURCE_KEY",
          "The requested Project scope contains a duplicate Scene identity",
        ),
      ],
    };
  }

  let sourceReadLease:
    | { openReadPhase: () => void; release: () => void }
    | undefined;
  try {
    sourceReadLease = await services.acquireSourceReadLease?.();
  } catch {
    return {
      ok: false,
      diagnostics: [
        diagnostic(
          "SNAPSHOT_ADMISSION_BUSY",
          "Another lifecycle operation is currently changing the workspace",
        ),
      ],
    };
  }

  try {
    sourceReadLease?.openReadPhase();

    if (services.validateSceneScope) {
      let validation: PersistedNarrativeSceneScopeResult;
      try {
        validation = await callValidateSceneScope(services.validateSceneScope);
      } catch (error) {
        return {
          ok: false,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SCOPE_VALIDATION_FAILED",
              withFailureCause(
                "The requested Project scope could not be validated",
                error,
              ),
            ),
          ],
        };
      }
      if (!validation.ok) {
        return {
          ok: false,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SCOPE_UNAVAILABLE",
              "The requested folder is unavailable or has an invalid persisted hierarchy",
            ),
          ],
        };
      }
      const availableSceneIds = validation.sceneIds;
      if (!services.isAuthorityCurrent(request.authority)) {
        return {
          ok: false,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_AUTHORITY_CHANGED",
              "Project or workspace authority changed during scope validation",
            ),
          ],
        };
      }

      const available = new Set(availableSceneIds);
      const unavailable = request.sceneIds.filter(
        (sceneId) => !available.has(sceneId),
      );
      const unexpected = availableSceneIds.filter(
        (sceneId) => !uniqueSceneIds.has(sceneId),
      );
      if (
        unavailable.length > 0 ||
        available.size !== availableSceneIds.length ||
        available.size !== uniqueSceneIds.size
      ) {
        const unavailableIds = [...new Set([...unavailable, ...unexpected])];
        const blockedSceneIds =
          unavailableIds.length > 0 ? unavailableIds : [...uniqueSceneIds];
        const flush: ScopeFlushResult = {
          status: "blocked",
          blockedDocuments: blockedSceneIds.map((sceneId) => ({
            sceneId,
            reason: "document-unavailable",
          })),
        };
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SCOPE_NOT_FLUSHED",
              "One or more requested Scenes are unavailable in this Project",
            ),
          ],
        };
      }
      if (
        availableSceneIds.some(
          (sceneId, index) => sceneId !== request.sceneIds[index],
        )
      ) {
        const flush: ScopeFlushResult = {
          status: "blocked",
          blockedDocuments: request.sceneIds.map((sceneId) => ({
            sceneId,
            reason: "scope-not-quiescent",
          })),
        };
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SCOPE_ORDER_MISMATCH",
              "The requested Scene order does not match the persisted Project tree",
            ),
          ],
        };
      }
    }

    const flush = await flushProjectNarrativeScope(request, services);
    if (flush.status === "blocked") {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SCOPE_NOT_FLUSHED",
            "One or more Scene drafts could not be persisted",
          ),
        ],
      };
    }
    if (!services.isAuthorityCurrent(request.authority)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_AUTHORITY_CHANGED",
            "Project or workspace authority changed before source read",
          ),
        ],
      };
    }

    let rows: ProjectNarrativeSourceRow[];
    try {
      rows = await services.loadSourceRows(request.projectId, request.sceneIds);
    } catch (error) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SOURCE_READ_FAILED",
            withFailureCause(
              "Persisted Scene sources could not be read",
              error,
            ),
          ),
        ],
      };
    }
    if (!services.isAuthorityCurrent(request.authority)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_AUTHORITY_CHANGED",
            "Project or workspace authority changed during source read",
          ),
        ],
      };
    }

    const requestedIds = new Set(request.sceneIds);
    const rowsById = new Map<string, ProjectNarrativeSourceRow>();
    const rowDiagnostics: NarrativeSnapshotDiagnostic[] = [];
    for (const row of rows) {
      if (!requestedIds.has(row.nodeId)) {
        rowDiagnostics.push(
          diagnostic(
            "SNAPSHOT_SOURCE_UNEXPECTED",
            `Scene ${row.nodeId} was not part of the requested Project scope`,
            `project:scene:${row.nodeId}`,
          ),
        );
        continue;
      }
      if (rowsById.has(row.nodeId)) {
        rowDiagnostics.push(
          diagnostic(
            "SNAPSHOT_SOURCE_DUPLICATE",
            `Scene ${row.nodeId} appeared more than once in the source read`,
            `project:scene:${row.nodeId}`,
          ),
        );
        continue;
      }
      rowsById.set(row.nodeId, row);
    }
    rowDiagnostics.push(
      ...request.sceneIds.flatMap((sceneId) =>
        rowsById.has(sceneId)
          ? []
          : [
              diagnostic(
                "SNAPSHOT_SOURCE_MISSING",
                `Scene ${sceneId} was unavailable in the persisted Project scope`,
                `project:scene:${sceneId}`,
              ),
            ],
      ),
    );
    if (rowDiagnostics.length > 0) {
      return { ok: false, flush, diagnostics: rowDiagnostics };
    }

    const sourceKeys = new Set(
      request.sceneIds.map((id) => `project:scene:${id}`),
    );
    let buildResult: Awaited<ReturnType<typeof buildNarrativeCorpusSnapshot>>;
    try {
      buildResult = await buildNarrativeCorpusSnapshot({
        snapshotId: services.createSnapshotId(),
        language: request.language,
        origin: { kind: "grimodex-project", projectId: request.projectId },
        documents: request.sceneIds.map((sceneId, orderIndex) => {
          const row = rowsById.get(sceneId);
          if (!row) {
            throw new Error(`Validated Scene row disappeared: ${sceneId}`);
          }
          const parentSourceKey = row.parentId
            ? `project:scene:${row.parentId}`
            : null;
          return {
            sourceKey: `project:scene:${row.nodeId}`,
            parentSourceKey:
              parentSourceKey && sourceKeys.has(parentSourceKey)
                ? parentSourceKey
                : null,
            title: row.title,
            // The resolved DFS scope is authoritative; SQL and injected loaders
            // are never allowed to redefine corpus ordering.
            orderIndex,
            proseMirrorJson: row.content,
            origin: {
              kind: "project-node" as const,
              projectId: request.projectId,
              nodeId: row.nodeId,
              sourceVersion: row.version,
              sourceUpdatedAt: row.updatedAt,
              sourceUri: row.sourceUri,
            },
          };
        }),
        omissions: [],
        createdAt: services.now(),
      });
    } catch {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SEAL_FAILED",
            "The persisted Scene corpus could not be sealed",
          ),
        ],
      };
    }
    if (!services.isAuthorityCurrent(request.authority)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_AUTHORITY_CHANGED",
            "Project or workspace authority changed while sealing the snapshot",
          ),
        ],
      };
    }
    if (!buildResult.ok) {
      return { ok: false, diagnostics: buildResult.diagnostics, flush };
    }

    if (services.validateSceneScope) {
      let validation: PersistedNarrativeSceneScopeResult;
      try {
        validation = await callValidateSceneScope(services.validateSceneScope);
      } catch (error) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              sourceReadOrChangedCode(error),
              withFailureCause(
                "The persisted folder scope could not be verified after sealing",
                error,
              ),
            ),
          ],
        };
      }
      if (!validation.ok) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SOURCE_CHANGED",
              "The persisted folder became unavailable while the corpus was being sealed",
            ),
          ],
        };
      }
      const verifiedSceneIds = validation.sceneIds;
      if (
        verifiedSceneIds.length !== request.sceneIds.length ||
        verifiedSceneIds.some(
          (sceneId, index) => sceneId !== request.sceneIds[index],
        )
      ) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SOURCE_CHANGED",
              "The persisted folder scope changed while the corpus was being sealed",
            ),
          ],
        };
      }
    }

    let verificationRows: ProjectNarrativeSourceRow[];
    try {
      verificationRows = await services.loadSourceRows(
        request.projectId,
        request.sceneIds,
      );
    } catch (error) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SOURCE_READ_FAILED",
            withFailureCause(
              "Persisted Scene sources could not be verified after sealing",
              error,
            ),
          ),
        ],
      };
    }
    if (!services.isAuthorityCurrent(request.authority)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_AUTHORITY_CHANGED",
            "Project or workspace authority changed during source verification",
          ),
        ],
      };
    }
    if (!sourceRowsMatch(rows, verificationRows)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SOURCE_CHANGED",
            "One or more persisted Scenes changed while the corpus was being sealed",
          ),
        ],
      };
    }

    // This async cross-renderer capability check must precede the final
    // external/scope/source fences. Any fact arriving while it runs is then
    // either drained or observed by the checks below before publication.
    if (!(await canFlushCompleteSnapshotScope(services))) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SCOPE_NOT_FLUSHED",
            "Close detached Scene-related panels and retry so every dirty Scene can be flushed",
          ),
        ],
      };
    }

    if (services.settleExternalSourceMutations) {
      try {
        await (scopeOptions
          ? services.settleExternalSourceMutations(
              request.projectId,
              request.folderId,
              verificationRows,
              scopeOptions,
            )
          : services.settleExternalSourceMutations(
              request.projectId,
              request.folderId,
              verificationRows,
            ));
      } catch (error) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              sourceReadOrChangedCode(error),
              withFailureCause(
                "The external Scene source fence could not be completed after sealing",
                error,
              ),
            ),
          ],
        };
      }
      if (!services.isAuthorityCurrent(request.authority)) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_AUTHORITY_CHANGED",
              "Project or workspace authority changed during final source settlement",
            ),
          ],
        };
      }
      if (request.sceneIds.some(services.hasExternalConflict)) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SOURCE_CHANGED",
              "An external Scene conflict was discovered during final source settlement",
            ),
          ],
        };
      }
    }

    if (services.validateSceneScope) {
      let publishedScope: PersistedNarrativeSceneScopeResult;
      try {
        publishedScope = await callValidateSceneScope(
          services.validateSceneScope,
        );
      } catch (error) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              sourceReadOrChangedCode(error),
              withFailureCause(
                "The persisted folder scope could not be fenced before publication",
                error,
              ),
            ),
          ],
        };
      }
      if (
        !publishedScope.ok ||
        publishedScope.sceneIds.length !== request.sceneIds.length ||
        publishedScope.sceneIds.some(
          (sceneId, index) => sceneId !== request.sceneIds[index],
        )
      ) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_SOURCE_CHANGED",
              "The persisted folder scope changed before snapshot publication",
            ),
          ],
        };
      }
      if (!services.isAuthorityCurrent(request.authority)) {
        return {
          ok: false,
          flush,
          diagnostics: [
            diagnostic(
              "SNAPSHOT_AUTHORITY_CHANGED",
              "Project or workspace authority changed before snapshot publication",
            ),
          ],
        };
      }
    }

    let publicationRows: ProjectNarrativeSourceRow[];
    try {
      publicationRows = await services.loadSourceRows(
        request.projectId,
        request.sceneIds,
      );
    } catch (error) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SOURCE_READ_FAILED",
            withFailureCause(
              "Persisted Scene sources could not be fenced before publication",
              error,
            ),
          ),
        ],
      };
    }
    if (!services.isAuthorityCurrent(request.authority)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_AUTHORITY_CHANGED",
            "Project or workspace authority changed before snapshot publication",
          ),
        ],
      };
    }
    if (!sourceRowsMatch(verificationRows, publicationRows)) {
      return {
        ok: false,
        flush,
        diagnostics: [
          diagnostic(
            "SNAPSHOT_SOURCE_CHANGED",
            "One or more persisted Scenes changed before snapshot publication",
          ),
        ],
      };
    }
    const publicationRowsBySourceKey = new Map<
      string,
      ProjectNarrativeSourceRow
    >(
      publicationRows.map(
        (row) => [`project:scene:${row.nodeId}`, row] as const,
      ),
    );
    const scopeAuthorityDocuments = buildResult.snapshot.documents.map(
      (document): NarrativeScopeAuthorityDocumentInputV2 => {
        const row = publicationRowsBySourceKey.get(document.sourceKey);
        if (!row) {
          throw new Error(
            `Published snapshot document has no fenced source row: ${document.sourceKey}`,
          );
        }
        return {
          documentRef: document.ref,
          sourceKey: `project:scene:${row.nodeId}`,
          rawStoryKey: row.storyTimeOrder,
        };
      },
    );
    return {
      ok: true,
      snapshot: buildResult.snapshot,
      scopeAuthorityDocuments: freezeDeep(scopeAuthorityDocuments),
      flush,
    };
  } finally {
    sourceReadLease?.release();
  }
}
