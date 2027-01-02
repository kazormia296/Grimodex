import { buildReadInputs } from "@/../electron/shared/readDomain/core/readInputs";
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
import { D4_SEND_LIMITS, estimatePlotReviewInput } from "./d4SendLimits";
import {
  belongsToProject,
  buildPlotReviewCatalog,
  defaultPlotReviewContextServices,
  readPlotReviewContext,
  type PlotReviewContextServices,
} from "./plotReviewContext";
import {
  collectNarrativeExternalSourceUris,
  collectRequestedSceneExternalSourceUris,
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
  | "archivedAt"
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
const panelOpen = { ok: false, reason: "panel-open" } as const;
const readFailed = { ok: false, reason: "read-failed" } as const;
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
        n.archivedAt,
      ])
      .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
  );
}

// 章どうしの順序に必要な祖先と選択した部分木だけで、並び順の重複を検査する。
function chapterTree(
  nodes: Node[],
  folders: ReadonlySet<string>,
  byId: Map<string, Node>,
) {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of nodes) {
    if (parentId === null) continue;
    const list = children.get(parentId) ?? [];
    list.push(id);
    children.set(parentId, list);
  }
  const selected = new Set(folders);
  for (const id of selected) {
    for (const child of children.get(id) ?? []) selected.add(child);
  }
  for (const id of folders) {
    let parent = byId.get(id)?.parentId;
    while (parent && !selected.has(parent)) {
      selected.add(parent);
      parent = byId.get(parent)?.parentId;
    }
  }
  return nodes.filter((node) => selected.has(node.id));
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
      if (!current()) return changed;
      if ((await save.canFlushCompleteScope?.()) === false) return panelOpen;
      lease = await save.acquireSourceReadLease?.();
      lease?.openReadPhase();
      const nodes = await readTree(projectId, services);
      if (!current() || nodes.some((n) => n.projectId !== projectId))
        return changed;
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const scope = derivePersistedProjectSceneScope(
        folders ? chapterTree(nodes, folders, byId) : nodes,
        folders,
      );
      if (!scope.ok) return scope;
      const scopedNodes = scope.sceneIds
        .map((id) => byId.get(id)!)
        .filter(
          (node) =>
            !isCodexContextModeHiddenFromAi(node.contextMode ?? "mentioned"),
        );
      sceneIds = scopedNodes.map((node) => node.id);
      if (!sceneIds.length) return { ok: false, reason: "no-scenes" } as const;
      // 本文の一括読み取りで許される件数を超えると字数を見積もれない。
      if (sceneIds.length > 900)
        return { ok: false, reason: "scope-too-large" } as const;
      const key = treeKey(nodes);
      // 除外場面があると、フォルダー単位の照合はそのファイルまで要求してしまう。
      const uris =
        sceneIds.length !== scope.sceneIds.length
          ? collectRequestedSceneExternalSourceUris(scopedNodes)
          : folders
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
      const coverage: "complete" | "partial" =
        rows.length === nodes.filter((n) => n.nodeType === "scene").length
          ? "complete"
          : "partial";
      const unsettled = (id: string) =>
        save.hasPendingAutoSave(id) ||
        save.hasPendingDraft(id) ||
        save.hasPendingWriteBack(id) ||
        save.hasPendingDocumentMutation(id);
      const instruction = () =>
        useSettingsStore.getState().get("aiPrompt.custom.plotThread", "");
      const mode = () => readAiPhaseModeValue(usePhaseStore.getState());
      const phaseResolutionMode = mode();
      const { sceneTimeIndex } = buildReadInputs({
        projectId,
        treeRows: nodes,
        project: { phaseResolutionMode },
        currentSceneId: null,
      });
      const source = {
        projectId,
        snapshotId: save.createSnapshotId(),
        createdAt: save.now(),
        sceneIds,
        confirmedSceneIds: sceneIds,
        rows: rows.map((r) => ({
          ...r,
          externalConflict: save.hasExternalConflict(r.nodeId),
          unsettled: unsettled(r.nodeId),
        })),
      };
      const readContext = async () => {
        const project = await services.getProject(projectId);
        if (
          !current() ||
          project?.id !== projectId ||
          (project.language !== "ja" && project.language !== "en")
        )
          return null;
        const language = project.language;
        return readPlotReviewContext(
          projectId,
          { ...source, language },
          { language, customInstruction: instruction(), capsMaxOutputTokens },
          { sceneTimeIndex, phaseResolutionMode: mode() },
          coverage,
          services,
        );
      };
      const context = await readContext();
      if (!context || !current()) return changed;
      if (!context.ok) return context;
      const { input, threads, links, snapshot } = context;
      const estimate = estimatePlotReviewInput(input);
      if (
        estimate.scenes > D4_SEND_LIMITS.maxScenes ||
        estimate.totalChars > D4_SEND_LIMITS.maxTotalChars
      )
        return { ok: false, reason: "over-estimate", estimate } as const;
      if (!input.scenes.some((scene) => scene.bodyText.trim()))
        return { ok: false, reason: "empty-body" } as const;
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
        threads,
        links,
        sceneDocumentRefs,
      );
      if (!existing) return changed;
      const { catalog, resolveExistingMarker, threadRows, markerRows } =
        existing;

      const verifySource = async () =>
        (await sameTree()) &&
        JSON.stringify(await save.loadSourceRows(projectId, sceneIds)) ===
          rowKey &&
        current();
      if (!(await verifySource())) return changed;
      if ((await save.canFlushCompleteScope?.()) === false) return panelOpen;
      if (!current()) return changed;
      await settle(
        uris,
        rows.flatMap(({ sourceUri, content }) =>
          sourceUri === null ? [] : [{ sourceUri, content }],
        ),
      );
      // 設定・筋を再読し、その間に変わり得る木と保存本文は元の行に照らす。
      const verified = await readContext();
      if (
        !verified?.ok ||
        verified.input.planDigest !== input.planDigest ||
        !current() ||
        !(await verifySource()) ||
        !current() ||
        input.customInstruction !== instruction() ||
        phaseResolutionMode !== mode()
      )
        return changed;
      const external = conflicts();
      if (external.length) return blocked(external);
      if (sceneIds.some(unsettled)) return changed;
      return {
        ok: true,
        input,
        estimate,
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
      return external.length ? blocked(external) : readFailed;
    } finally {
      lease?.release();
    }
  }
  return collect();
}
