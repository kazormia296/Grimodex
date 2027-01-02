import { isCodexContextModeHiddenFromAi } from "@/../electron/shared/readDomain/features/codex/context/codexVisibilityPolicy";
import {
  getLoadedProjectId,
  getProjectRevision,
  getCurrentProjectId,
} from "@/application/project/currentProjectAuthority";
import { waitForTreeTopologyMutationsIdle } from "@/application/tree/treeTopologyMutationRegistry";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import { usePhaseStore } from "@/features/codex/phaseStore";
import {
  awaitPendingAuthoritativeMutations,
  captureMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { settleExternalMountMutationsForSourceUris } from "@/features/external-mount/mountManager";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import type { Sha256Digest } from "@/features/narrative-extraction/source/types";
import { getProject } from "@/features/project/api";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { listNodes, type TreeNodeLite } from "@/features/tree/api";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";
import type { PlotReviewInput } from "./aiTasks/plotReviewExtractionCore";
import { estimatePlotReviewInput } from "./d4SendLimits";
import { buildD4SourceSnapshot } from "./d4Source";
import {
  belongsToProject,
  buildPlotReviewCatalog,
  defaultPlotReviewContextServices,
  readPlotReviewContext,
  type PlotReviewContextServices,
} from "./plotReviewContext";
import {
  collectNarrativeExternalSourceUris,
  defaultProjectSnapshotAdapterServices,
  derivePersistedProjectSceneScope,
  flushProjectNarrativeScope,
  type ProjectSnapshotAdapterServices,
  type ScopeFlushResult,
} from "./projectSnapshotAdapter";

export type PlotReviewScope =
  | { readonly kind: "project" }
  | {
      readonly kind: "chapters";
      readonly folderIds: readonly [string, ...string[]];
    };

type Node = Pick<
  TreeNodeLite,
  | "id"
  | "projectId"
  | "parentId"
  | "sortOrder"
  | "nodeType"
  | "contextMode"
  | "sourceUri"
  | "storyTimeOrder"
>;

export interface PlotReviewMaterialServices extends PlotReviewContextServices {
  save: ProjectSnapshotAdapterServices;
  listNodes: (projectId: string) => Promise<Node[]>;
  getProject: (
    id: string,
  ) => Promise<{ id: string; language: string } | undefined>;
  settleExternal?: typeof settleExternalMountMutationsForSourceUris;
}

const defaults: PlotReviewMaterialServices = {
  ...defaultPlotReviewContextServices,
  listNodes,
  getProject,
  save: defaultProjectSnapshotAdapterServices,
};

const changed = { ok: false, reason: "changed" } as const;
function blocked(blockedDocuments: ScopeFlushResult["blockedDocuments"]) {
  return { ok: false, reason: "blocked", blockedDocuments } as const;
}

// 本文の確定で変わる版や更新時刻は、確定後の本文行どうしで比較する。
function treeKey(nodes: Node[]) {
  return JSON.stringify(
    nodes
      .map((n) => [
        n.id,
        n.projectId,
        n.parentId,
        n.sortOrder,
        n.nodeType,
        n.contextMode,
        n.sourceUri,
        n.storyTimeOrder,
      ])
      .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
  );
}

async function readTree(
  projectId: string,
  services: PlotReviewMaterialServices,
) {
  await awaitPendingAuthoritativeMutations();
  await waitForTreeTopologyMutationsIdle();
  return services.listNodes(projectId);
}

export async function collectPlotReviewMaterial(
  {
    projectId,
    scope,
    capsMaxOutputTokens,
  }: {
    projectId: string;
    scope: PlotReviewScope;
    capsMaxOutputTokens: PlotReviewInput["capsMaxOutputTokens"];
  },
  services: PlotReviewMaterialServices = defaults,
) {
  const folders = scope.kind === "project" ? null : new Set(scope.folderIds);
  const { save } = services;
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const projectRevision = getProjectRevision();
  const workspaceRevision = getWorkspaceBindingRevision();
  const epoch = usePhaseStore.getState().projectEpoch;
  const current = () =>
    authority.workspacePath !== null &&
    getLoadedProjectId() === projectId &&
    save.isAuthorityCurrent(authority) &&
    getProjectRevision() === projectRevision &&
    getWorkspaceBindingRevision() === workspaceRevision &&
    usePhaseStore.getState().projectEpoch === epoch &&
    useSettingsStore.getState().projectId === projectId &&
    useSettingsStore.getState().isLoaded;

  async function recheck(): Promise<Sha256Digest> {
    const result = await collect();
    if (!result.ok) throw new Error(result.reason);
    return result.input.planDigest;
  }

  async function collect() {
    let lease:
      | Awaited<ReturnType<NonNullable<typeof save.acquireSourceReadLease>>>
      | undefined;
    let sceneIds: readonly string[] = [];
    const conflicts = () =>
      sceneIds
        .filter(save.hasExternalConflict)
        .map((sceneId) => ({ sceneId, reason: "external-conflict" as const }));
    try {
      if (!current() || (await save.canFlushCompleteScope?.()) === false)
        return changed;
      lease = await save.acquireSourceReadLease?.();
      lease?.openReadPhase();
      const nodes = await readTree(projectId, services);
      if (!current() || nodes.some((n) => n.projectId !== projectId))
        return changed;
      const scope = derivePersistedProjectSceneScope(nodes, folders);
      if (!scope.ok) return scope;
      sceneIds = scope.sceneIds;
      const key = treeKey(nodes);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const scopedNodes = sceneIds.map((id) => byId.get(id)!);
      const uris = folders
        ? [
            ...new Set(
              [...folders].flatMap((id) =>
                collectNarrativeExternalSourceUris(nodes, id, scopedNodes),
              ),
            ),
          ]
        : nodes.flatMap((n) =>
            n.sourceUri && n.nodeType !== "note" ? [n.sourceUri] : [],
          );
      const settle =
        services.settleExternal ?? settleExternalMountMutationsForSourceUris;
      await settle(
        uris,
        scopedNodes.flatMap(({ sourceUri }) =>
          sourceUri === null ? [] : [{ sourceUri }],
        ),
      );
      const sameTree = async () =>
        treeKey(await readTree(projectId, services)) === key && current();
      if (!(await sameTree())) return changed;
      const flush = await flushProjectNarrativeScope(
        { projectId, sceneIds, authority },
        save,
      );
      if (!current()) return changed;
      if (flush.status === "blocked") return blocked(flush.blockedDocuments);

      const rows = await save.loadSourceRows(projectId, sceneIds);
      if (
        !current() ||
        rows.length !== sceneIds.length ||
        rows.some(
          (r, i) =>
            !belongsToProject(r, projectId) ||
            r.nodeId !== sceneIds[i] ||
            r.parentId !== scopedNodes[i].parentId ||
            r.sortOrder !== scopedNodes[i].sortOrder ||
            r.sourceUri !== scopedNodes[i].sourceUri,
        )
      )
        return changed;
      const rowKey = JSON.stringify(rows);
      const project = await services.getProject(projectId);
      if (
        !current() ||
        project?.id !== projectId ||
        (project.language !== "ja" && project.language !== "en")
      )
        return changed;
      const language = project.language;
      const visible = rows.filter(
        (_, i) =>
          !isCodexContextModeHiddenFromAi(
            scopedNodes[i].contextMode ?? "mentioned",
          ),
      );
      const visibleIds = visible.map((r) => r.nodeId);
      const unsettled = (id: string) =>
        save.hasPendingAutoSave(id) ||
        save.hasPendingDraft(id) ||
        save.hasPendingWriteBack(id) ||
        save.hasPendingDocumentMutation(id);
      const source = await buildD4SourceSnapshot({
        projectId,
        language,
        snapshotId: save.createSnapshotId(),
        createdAt: save.now(),
        sceneIds: visibleIds,
        confirmedSceneIds: visibleIds,
        rows: visible.map((r) => ({
          ...r,
          externalConflict: save.hasExternalConflict(r.nodeId),
          unsettled: unsettled(r.nodeId),
        })),
      });
      if (!current()) return changed;
      if (!source.ok) return source;
      const { snapshot } = source;
      const phase = usePhaseStore.getState();
      const phaseResolutionMode = readAiPhaseModeValue(phase);
      const instruction = () =>
        useSettingsStore.getState().get("aiPrompt.custom.plotThread", "");
      const context = await readPlotReviewContext(
        projectId,
        snapshot,
        { language, customInstruction: instruction(), capsMaxOutputTokens },
        { sceneTimeIndex: phase.sceneTimeIndex, phaseResolutionMode },
        services,
      );
      if (!context || !current()) return changed;
      const { input, threads, links } = context;
      const { documents } = snapshot;
      if (
        documents.length !== input.scenes.length ||
        documents.some(
          (d, i) =>
            d.origin.nodeId !== input.scenes[i].sceneId ||
            d.canonical.text !== input.scenes[i].bodyText,
        )
      )
        return changed;
      const sceneDocumentRefs = new Map(
        documents.map((d) => [d.origin.nodeId, d.ref]),
      );
      const sourceViews = await Promise.all(
        documents.map((document, i) =>
          buildNarrativeSourceView({
            ref: input.scenes[i].sourceRef,
            document,
            documentRange: { start: 0, end: document.canonical.text.length },
          }),
        ),
      );
      const existing = buildPlotReviewCatalog(
        projectId,
        threads,
        links,
        sceneDocumentRefs,
      );
      if (!existing) return changed;
      const { catalog, resolveExistingMarker, threadRows, markerRows } =
        existing;
      const coverage: "complete" | "partial" =
        documents.length === nodes.filter((n) => n.nodeType === "scene").length
          ? "complete"
          : "partial";

      // パネル確認や外部ファイルの照合中にも更新され得るので、最後に木と本文を再読する。
      const verify = async () =>
        (await sameTree()) &&
        JSON.stringify(await save.loadSourceRows(projectId, sceneIds)) ===
          rowKey &&
        current();
      if (!(await verify()) || (await save.canFlushCompleteScope?.()) === false)
        return changed;
      await settle(
        uris,
        rows.flatMap(({ sourceUri, content }) =>
          sourceUri === null ? [] : [{ sourceUri, content }],
        ),
      );
      if (
        !(await verify()) ||
        !current() ||
        input.customInstruction !== instruction() ||
        phase.sceneTimeIndex !== usePhaseStore.getState().sceneTimeIndex ||
        phaseResolutionMode !== readAiPhaseModeValue(usePhaseStore.getState())
      )
        return changed;
      const external = conflicts();
      if (external.length) return blocked(external);
      if (sceneIds.some(unsettled)) return changed;
      return {
        ok: true,
        input,
        estimate: estimatePlotReviewInput(input),
        recheck,
        units: {
          snapshot,
          sourceViews,
          sceneDocumentRefs,
          catalog,
          resolveExistingMarker,
          coverage,
          scopeEntry: "unknown",
          hasStableClosureEvidence: false,
        },
        threadRows,
        markerRows,
      } as const;
    } catch {
      const external = current() ? conflicts() : [];
      return external.length ? blocked(external) : changed;
    } finally {
      lease?.release();
    }
  }
  return collect();
}
