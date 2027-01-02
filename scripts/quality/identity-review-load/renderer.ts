// 同定の review の負荷の測定（identity-review-load）の renderer entry。
// AI は呼ばない（startCodexStructureExtraction は useAi:false 固定）。
// window.identityLoad.* の戻り値は「件数・ID・hash（sha256 先頭 16 桁）」だけで、
// 原稿の本文・題・表記の文字列・引用を返さない。
// 範囲（records に書く）：workspace は製品の open lifecycle（workspaceOpenLifecycle）を通らず、
// open_workspace と setCurrentWorkspaceIdentity で開く（store の hydrate・lifecycle proof・
// quiescence lease は通らない）。(d) の live projection は保存なしの seam（skipNativePersist）で読む：
// 保存後の revisionId・application・restore 経路・永続化の時間は含まない。
// 保存つきの段（persist:true）の後だけ、readStoredProposals が保存済みの提案の件数（未 review など）を
// 製品の read-only の command で読む（件数・語だけ。問い 4）。
// このファイルは tsc の対象外（scripts/）で、Vite が評価時に直接読み込む。
import { generateNKeysBetween } from "fractional-indexing";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { setCurrentRuntimeProjectId } from "@/runtime/projectIdentity";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  createProject,
  getProject,
  listProjects,
} from "@/features/project/api";
import {
  getCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import { createNode, listNodes, loadSceneContent } from "@/features/tree/api";
import {
  getDescendantScenesInOrder,
  useTreeStore,
} from "@/features/tree/treeStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { kakuyomuBodyToProseMirror } from "@/features/import/kakuyomuMarkup";
import { captureMutationAuthority } from "@/features/concurrency/mutationAuthority";
import {
  createCodexEntry,
  listCodexEntries,
  updateCodexEntry,
} from "@/features/codex/api";
import { listCodexTypes } from "@/features/codex/typeApi";
import { listCodexRelations } from "@/features/codex/codexRelationApi";
import {
  buildCodexStructureCatalogs,
  startCodexStructureExtraction,
} from "@/features/codex/codexStructureExtractionApi";
// 保存済みの提案を読む surface の名前（readStoredProposals）。上の import の形は product-parity.test.mjs が固定している。
import { CODEX_STRUCTURE_EXTRACT_SURFACE_PATH } from "@/features/codex/codexStructureExtractionApi";
import {
  narrativeExtractionGetRun,
  narrativeExtractionGetRunReviewBundle,
  narrativeExtractionListResumableRuns,
} from "@/application/narrative-extraction/nativeApi";
import { isSafeForCodexEntityBulkApprove } from "@/features/codex/codexStructureExtractionStore";
import { isLearnedRuleChangeBlocked } from "@/features/codex/extraction/learnedRuleChange";
import {
  activeCandidates,
  candidateKey as productCandidateKey,
} from "@/features/codex/codexCandidates";
import {
  loadDismissedCandidateKeys,
  saveDismissedCandidateKeys,
} from "@/features/codex/codexCandidateDismissals";
import { judgeCandidates } from "@/features/codex/candidateJudgment";
import { listCodexIdsClosedForAiWithoutScene } from "@/features/codex/context/codexHiddenAnyPhase";
import { listCodexIdsHiddenFromAi } from "@/features/codex/context/codexHiddenFromAi";
import {
  MODEL_ROLES,
  ROLE_PROVIDERS_KEY,
  resolveRoleSendOverride,
  roleSettingKey,
} from "@/features/chat/modelRouting";
import {
  prepareSettingsHydration,
  useSettingsStore,
} from "@/features/settings/settingsStore";
import type { CodexCandidate } from "@/features/codex/candidateExtractor";
import { parseAliases } from "@/features/codex/codexMatcher";
import { detailAliases } from "@/features/codex/components/detailAliases";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts/index";
import { isAiFeatureBlockedByPolicy } from "@/features/ai-policy/policyGuard";
import { isWriteRestrictedByLicense } from "@/features/license/gate";
import {
  getAiSettings,
  saveAiSettings,
  saveApiKey,
  hasApiKey,
  deleteApiKey,
} from "@/features/chat/api";
import { useAiSettingsStore } from "@/features/chat/store";
import { buildExistingRelationCatalog } from "@/features/codex/extraction/existingRelationMatcher";
import { isRelationalTerm } from "@/features/codex/extraction/relationalTerms";
import { runEntityCandidatePrepass } from "@/features/codex/extraction/entityCandidatePrepass";
import { buildProjectNarrativeSnapshot } from "@/application/narrative-extraction/projectSnapshotAdapter";
import { derivePersistedNarrativeSceneScope } from "@/application/narrative-extraction/projectSnapshotAdapter";
import { buildNarrativeSourceView } from "@/features/narrative-extraction/source/sourceView";
import {
  planExtractionWindows,
  type WindowPlan,
} from "@/features/chronicle/extraction/windowPlanner";
import type {
  NarrativeCorpusSnapshot,
  NarrativeSourceView,
} from "@/features/narrative-extraction/source/types";
import {
  assertEntryTypesInCatalog,
  candidateKey,
  classifyS5Surfaces,
  comparePersistedScene,
  compareHashSets,
  countBulkApprovable,
  countRubyNotations,
  crossSetCounts,
  expectedCanonicalText,
  classifyJudgmentFailure,
  hashSurface,
  isBulkApprovableRow,
  planNestedFolders,
  reconcileSeedsWithProposals,
  rubyBaseText,
  rubySurfaceRelation,
  runGuardedJudge,
  seedMissingFromCandidates,
  safeErrorSummary,
  scenesFromWork,
  planProductVisibleRuns,
  planStoredRuns,
  STORED_RUN_LIST_LIMIT,
  summarizeCandidateInventory,
  summarizeSeedInventory,
  summarizeStoredProposals,
} from "./lib.mjs";

interface WorkJson {
  scenes: { index: number; paragraphs: string[] }[];
}

interface Active {
  projectId: string;
  workKey: string;
  sceneIds: string[]; // scenes JSON の並び
  folderIds: Record<string, string>; // "25" | "50" | "75" | "100"
  /** 場面ごとの段落数（ルビ記法を親文字だけにした本文の段落）。 */
  paragraphCounts: number[];
  expectedCanonicalTexts: string[];
  /** ルビの親文字（candidateKey。重複を潰した集合）。ルビの付いた表記の seed／候補の突合に使う。 */
  rubyBaseKeys: string[];
  rubyNodeCount: number;
  sceneIndexById: Map<string, number>; // 1 始まりの場面 index
}
let openRevision = 0;
let active: Active | null = null;

function requireActive(): Active {
  if (!active) throw new Error("[precheck] no prepared work");
  return active;
}

/** workspace を開き、project を作る（製品の作成画面と同じく Scene Scope の既定は main-line）。 */
async function openProject(input: {
  workspacePath: string;
  projectId: string;
  title: string;
  language: string;
}) {
  await invoke("open_workspace", { path: input.workspacePath });
  setCurrentWorkspaceIdentity({
    path: input.workspacePath,
    openRevision: ++openRevision,
  });
  publishCurrentProjectId(input.projectId);
  setCurrentRuntimeProjectId(input.projectId);
  await createProject(
    { id: input.projectId, title: input.title, language: input.language },
    { sceneScopeDefault: "main-line" },
  );
  useProjectStore.setState({
    currentProjectId: input.projectId,
    projects: await listProjects(),
  });
  usePhaseStore.setState({ resolutionMode: "reading" });
  return { language: input.language };
}

/**
 * (a)(b) scenes JSON から、入れ子 folder（F25⊂F50⊂F75⊂F100）に場面を置いた project を作る。
 * 1 段落 = 1 paragraph。段落は製品の取り込みと同じ変換（kakuyomuBodyToProseMirror）で
 * ProseMirror にする（`｜親文字《読み》` は ruby node）。変換の入力は段落ごと（段落の数は
 * 変わらない）。作成した本文と scenes JSON の一致（段落数・本文〔ルビは親文字を読む〕・
 * ruby node 数）を検査し、不一致は件数で返す。
 */
async function buildNestedWork(input: {
  projectId: string;
  workKey: string;
  work: WorkJson;
}) {
  const projectId = input.projectId;
  const scenes = scenesFromWork(input.work);
  const plan = planNestedFolders(scenes.length);
  const folderIds: Record<string, string> = {};
  for (const folder of plan.folders)
    folderIds[String(folder.percent)] = `${input.workKey}-f${folder.percent}`;
  const sceneIds = scenes.map(
    (scene) => `${input.workKey}-s${String(scene.index).padStart(3, "0")}`,
  );

  // root：F100 だけ。
  const rootKey = generateNKeysBetween(null, null, 1)[0];
  await createNode({
    id: folderIds["100"],
    projectId,
    nodeType: "folder",
    title: "F100",
    sortOrder: rootKey,
    parentId: null,
  });
  // 外側から内側へ（親が先に在る順）。F(k) の子は [F(k-1)（先頭）, ...追加の場面]。
  for (let i = plan.folders.length - 1; i >= 0; i--) {
    const folder = plan.folders[i];
    const childCount =
      (folder.childFolderPercent === null ? 0 : 1) +
      folder.addedSceneIndexes.length;
    const keys = generateNKeysBetween(null, null, childCount);
    let k = 0;
    if (folder.childFolderPercent !== null) {
      await createNode({
        id: folderIds[String(folder.childFolderPercent)],
        projectId,
        nodeType: "folder",
        title: `F${folder.childFolderPercent}`,
        sortOrder: keys[k++],
        parentId: folderIds[String(folder.percent)],
      });
    }
    for (const sceneIndex of folder.addedSceneIndexes) {
      const scene = scenes[sceneIndex];
      const blocks = scene.paragraphs.map((text) => {
        const converted = JSON.parse(kakuyomuBodyToProseMirror(text)) as {
          content?: unknown[];
        };
        if (converted.content?.length !== 1)
          throw new Error(
            "[artifact] PARAGRAPH_SPLIT markup conversion changed the paragraph count",
          );
        return converted.content[0];
      });
      const content = JSON.stringify({ type: "doc", content: blocks });
      await createNode({
        id: sceneIds[sceneIndex],
        projectId,
        nodeType: "scene",
        title: `S${scene.index}`,
        sortOrder: keys[k++],
        parentId: folderIds[String(folder.percent)],
        content,
      });
    }
  }
  const nodes = await listNodes(projectId);
  const identity = getCurrentWorkspaceIdentity();
  await useTreeStore
    .getState()
    .reloadTreeOrThrow(projectId, identity?.openRevision ?? openRevision);

  // 本文の一致検査（件数だけ返す）。prosemirrorToText は ruby を落とすので使わない。
  let sceneMismatched = 0;
  let paragraphCountMismatched = 0;
  let textMismatched = 0;
  let rubyMismatched = 0;
  let rubyPairMismatched = 0;
  let rubyNodeCount = 0;
  const rubyBaseKeys = new Set<string>();
  for (let i = 0; i < sceneIds.length; i++) {
    const check = comparePersistedScene(
      scenes[i].paragraphs,
      await loadSceneContent(sceneIds[i]),
    );
    if (!check.paragraphCountOk) paragraphCountMismatched++;
    if (!check.textOk) textMismatched++;
    if (!check.rubyOk) rubyMismatched++;
    rubyPairMismatched += check.rubyPairMismatchCount;
    if (!(check.paragraphCountOk && check.textOk && check.rubyOk))
      sceneMismatched++;
    rubyNodeCount += check.rubyCount;
    for (const base of check.rubyBases) rubyBaseKeys.add(candidateKey(base));
  }
  const text = {
    expected: scenes.length,
    actual: sceneIds.length,
    mismatched: sceneMismatched,
    paragraphCountMismatched,
    textMismatched,
    rubyMismatched,
    // 親文字・読みの並びが期待と違う ruby の数（致命にしない。記録のみ）。
    rubyPairMismatched,
  };
  const allParagraphs = scenes.flatMap((scene) => scene.paragraphs);
  const ruby = {
    nodeCount: rubyNodeCount,
    notationCount: countRubyNotations(allParagraphs),
    distinctBaseCount: rubyBaseKeys.size,
    scenesWithRuby: scenes.filter(
      (scene) => countRubyNotations(scene.paragraphs) > 0,
    ).length,
  };

  // folder ごとの場面の列が期待どおりか（derivePersistedNarrativeSceneScope と treeStore の両方）。
  const folderChecks: Record<string, unknown> = {};
  for (const folder of plan.folders) {
    const expected = sceneIds.slice(0, folder.cumulativeSceneCount);
    const derived = derivePersistedNarrativeSceneScope(
      nodes,
      folderIds[String(folder.percent)],
    );
    const viaStore = getDescendantScenesInOrder(
      useTreeStore.getState().nodes,
      folderIds[String(folder.percent)],
    ).map((n) => n.id);
    folderChecks[`F${folder.percent}`] = {
      expectedSceneCount: expected.length,
      derivedOk: derived.ok,
      derivedMatches:
        derived.ok &&
        derived.sceneIds.length === expected.length &&
        derived.sceneIds.every((id, i) => id === expected[i]),
      storeMatches:
        viaStore.length === expected.length &&
        viaStore.every((id, i) => id === expected[i]),
    };
  }

  active = {
    projectId,
    workKey: input.workKey,
    sceneIds,
    folderIds,
    paragraphCounts: scenes.map((scene) => scene.paragraphs.length),
    expectedCanonicalTexts: scenes.map((scene) =>
      expectedCanonicalText(scene.paragraphs.map(rubyBaseText)),
    ),
    rubyBaseKeys: [...rubyBaseKeys],
    rubyNodeCount,
    sceneIndexById: new Map(sceneIds.map((id, i) => [id, i + 1])),
  };
  return {
    workKey: input.workKey,
    sceneCount: scenes.length,
    paragraphCount: scenes.reduce((acc, s) => acc + s.paragraphs.length, 0),
    nodeCount: nodes.length,
    folderSceneCounts: plan.counts,
    text,
    ruby,
    folderChecks,
  };
}

/** (c) 名簿の Entry を登録する（IME の書出しは予約しない）。この段では空の名簿のまま呼ばない。 */
async function registerRoster(input: {
  projectId: string;
  entries: {
    id: string;
    type: string;
    name: string;
    aliases?: string[];
    readings?: string[];
  }[];
}) {
  let created = 0;
  for (const entry of input.entries) {
    await createCodexEntry(
      {
        id: entry.id,
        projectId: input.projectId,
        type: entry.type,
        name: entry.name,
        aliases: entry.aliases?.length ? JSON.stringify(entry.aliases) : null,
        readings: entry.readings?.length
          ? JSON.stringify(entry.readings)
          : null,
      },
      { suppressImeExport: true },
    );
    created++;
  }
  return { created };
}

/** 製品の dialog と同じ request の組み方で catalog を作る。 */
async function buildCatalogRequest(projectId: string) {
  const entries = await listCodexEntries(projectId);
  const projectTypes = await listCodexTypes(projectId);
  const catalogs = buildCodexStructureCatalogs({
    entries: entries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      aliases: entry.aliases,
      type: entry.type,
      version: entry.version,
    })),
    projectTypes,
  });
  // 登録した Entry の型が catalog に同じ型で載ったか（project の型の一覧に無い型は、製品が先頭の型に落とす）。
  // 落ちていれば bulkBind の人物の判定が実行時と食い違うので、判定できない・不一致なら抽出の前に止める。
  assertEntryTypesInCatalog({
    entries: entries.map((entry) => ({ id: entry.id, type: entry.type })),
    existingCatalog: catalogs.existingCatalog,
    typeCatalog: catalogs.typeCatalog,
  });
  const existingRelations = buildExistingRelationCatalog(
    (await listCodexRelations(projectId)).map((row) => ({
      id: row.id,
      fromCodexId: row.fromCodexId,
      toCodexId: row.toCodexId,
      relationType: row.relationType,
      directionality:
        row.directionality === "symmetric" ? "symmetric" : "directed",
      label: row.label,
      inverseLabel: row.inverseLabel,
      semanticKey: row.semanticKey,
      version: row.version,
    })),
  );
  return {
    existingEntries: catalogs.existingCatalog,
    typeCatalog: catalogs.typeCatalog,
    existingRelations,
    entryCount: entries.length,
    typeCount: projectTypes.length,
  };
}

function tally<T>(rows: readonly T[], key: (row: T) => string) {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const k = key(row);
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

interface SeedMapped {
  surface: string;
  occurrenceCount: number;
  sceneIds: string[];
  appearsAsProperName: boolean;
}

/**
 * 製品と同じ prepass の入口（snapshot → window → source view → prepass。最小出現 1）で seed を読み、
 * 本文の突合（snapshot の canonical.text と、作った本文の期待値）も数える。
 * inventory と extractStructure の両方が、同じ process でこれを使う。
 */
async function readSeeds(a: Active, folderId: string, sceneIds: string[]) {
  const authority = captureMutationAuthority(a.projectId, getCurrentProjectId);
  const snapshotResult = await buildProjectNarrativeSnapshot({
    projectId: a.projectId,
    folderId,
    language: "ja",
    sceneIds,
    authority,
  });
  if (!snapshotResult.ok) {
    return {
      ok: false as const,
      diagnostics: snapshotResult.diagnostics.map((d) => String(d.code)),
    };
  }
  const snapshot = snapshotResult.snapshot;
  const windowPlan = planExtractionWindows(snapshot);
  const sourceViews = await buildSourceViewsForPlan(snapshot, windowPlan);

  // snapshot の canonical.text（抽出器が実際に読む本文）と、作った本文の期待値の突合。
  const sceneOfDocument = new Map<string, string>();
  let canonicalMatched = 0;
  let canonicalMismatched = 0;
  const seenIndexes = new Set<number>();
  for (const document of snapshot.documents) {
    if (document.origin.kind !== "project-node") continue;
    sceneOfDocument.set(document.ref, document.origin.nodeId);
    const index = a.sceneIndexById.get(document.origin.nodeId);
    if (index === undefined || seenIndexes.has(index)) {
      canonicalMismatched++;
      continue;
    }
    seenIndexes.add(index);
    if (document.canonical.text === a.expectedCanonicalTexts[index - 1])
      canonicalMatched++;
    else canonicalMismatched++;
  }
  const canonicalText = {
    documentCount: snapshot.documents.length,
    expectedSceneCount: a.expectedCanonicalTexts.length,
    matched: canonicalMatched,
    mismatched: canonicalMismatched,
    missingScenes: a.expectedCanonicalTexts.length - seenIndexes.size,
  };

  const prepass = await runEntityCandidatePrepass({
    snapshot,
    sourceViews,
    minimumOccurrenceCount: 1,
    createEvidenceAnchorId: () => crypto.randomUUID(),
  });
  const seeds = prepass.status === "complete" ? prepass.seeds : [];
  const mapped: SeedMapped[] = seeds.map((seed) => ({
    surface: seed.surface as string,
    occurrenceCount: seed.occurrences.length as number,
    sceneIds: seed.occurrences.map(
      (o) => sceneOfDocument.get(o.documentRef) ?? "unknown",
    ) as string[],
    appearsAsProperName: Boolean(seed.features.appearsAsProperName),
  }));
  return {
    ok: true as const,
    mapped,
    canonicalText,
    prepass: {
      status: String(prepass.status),
      seedCount: seeds.length,
      rejectionCount: prepass.rejections.length,
      sourceViewCount: sourceViews.length,
      windowCount: windowPlan.windows.length,
      documentCount: snapshot.documents.length,
    },
  };
}

/**
 * 保存つきの構造抽出（persist:true）で作られ、その段が最後まで成功した（採用された）run の id（古い順）。
 * readStoredProposals が最後の 1 つを「この段の run」、それ以外を「前の回の run」と分けるために控える。
 * id は page の外へ返さない。
 */
const persistedRunIds: string[] = [];
/**
 * 保存つきの構造抽出で run が作られたが、その後でその段が失敗した（採用されなかった）run の id。
 * 次の段の「前の回の run」に数えず、別に数える（readStoredProposals の failedIds）。
 */
const unadoptedRunIds: string[] = [];

/**
 * (d) startCodexStructureExtraction（useAi:false）を指定 folder に対して呼び、projection を件数で返す。
 * 保存つきなら、run を作った後に段が失敗すれば、その run は採用された run の控えに入れず別に控える。
 */
async function extractStructure(input: {
  folderPercent: number;
  /** false：Native への Run/ProposalSet の保存を飛ばす（製品の test seam。live の projection だけ読む）。 */
  persist: boolean;
  /** 名簿の「場面で指す人が変わる表記」の hash（hashSurface。host が全体の名簿から作る）。無ければ内訳を返さない。 */
  s5Hashes?: string[];
  /** s5Hashes のうち候補画面の候補に出るものの hash（host が候補の一覧から照合）。null は候補が未計測。 */
  s5CandidateHashes?: string[] | null;
}) {
  const started: { runId?: string } = {};
  try {
    const result = await extractStructureBody(input, started);
    if (input.persist && started.runId !== undefined)
      persistedRunIds.push(started.runId);
    return result;
  } catch (error) {
    if (input.persist && started.runId !== undefined)
      unadoptedRunIds.push(started.runId);
    throw error;
  }
}

async function extractStructureBody(
  input: {
    folderPercent: number;
    persist: boolean;
    s5Hashes?: string[];
    s5CandidateHashes?: string[] | null;
  },
  started: { runId?: string },
) {
  const a = requireActive();
  const folderId = a.folderIds[String(input.folderPercent)];
  if (!folderId) throw new Error("[precheck] unknown folder percent");
  const projectId = a.projectId;
  const workspace = getCurrentWorkspaceIdentity();
  if (!workspace) throw new Error("[precheck] no workspace identity");
  const sceneNodes = getDescendantScenesInOrder(
    useTreeStore.getState().nodes,
    folderId,
  );
  if (sceneNodes.length === 0) throw new Error("[precheck] empty folder");
  const authority = captureMutationAuthority(projectId, getCurrentProjectId);
  const catalog = await buildCatalogRequest(projectId);
  // 同じ process で seed を独立に読む（製品の skip 経路の coverage は固定値で、観測にならない）。
  const observedSeeds = await readSeeds(
    a,
    folderId,
    sceneNodes.map((scene) => scene.id),
  );
  const projection = await startCodexStructureExtraction({
    projectId,
    folderId,
    sceneIds: sceneNodes.map((scene) => scene.id),
    authority,
    workspacePath: workspace.path,
    openRevision: workspace.openRevision,
    useAi: false,
    ...(input.persist ? {} : { skipNativePersist: true }),
    existingEntries: catalog.existingEntries,
    typeCatalog: catalog.typeCatalog,
    existingRelations: catalog.existingRelations,
  });
  started.runId = projection.runId;

  // 既存 Entry の catalog の ref（K0001…）→ Entry の id（名簿の実体 ID）。
  const refToEntityId = new Map<string, string>(
    catalog.existingEntries.map((e) => [e.ref, e.sourceKey]),
  );
  const entityIdOf = (ref: string) => refToEntityId.get(ref) ?? "unknown";
  // 提案の表記 → 出現場面（[場面 index, 出現数]）。seed を独立に読んだ結果から引く（本文は出さない）。
  const scenesBySurface = new Map<string, [number, number][]>();
  if (observedSeeds.ok) {
    for (const m of observedSeeds.mapped) {
      const per = new Map<number, number>();
      for (const sceneId of m.sceneIds) {
        const index = a.sceneIndexById.get(sceneId) ?? 0;
        per.set(index, (per.get(index) ?? 0) + 1);
      }
      scenesBySurface.set(
        m.surface,
        [...per.entries()].sort((x, y) => x[0] - y[0]),
      );
    }
  }
  const rows = [];
  for (const proposal of projection.proposals) {
    const payload = proposal.proposal.payload;
    const binding = payload.binding;
    rows.push({
      surfaceHash: await hashSurface(proposal.displayTitle),
      // 名簿との照合用：製品の candidateKey で正規化した表記の hash（名簿側も同じ式で作る）。
      keyHash: await hashSurface(candidateKey(proposal.displayTitle)),
      scenes: scenesBySurface.get(proposal.displayTitle) ?? [],
      coarseClass: String(payload.coarseClass),
      bindExistingEntityId:
        binding.kind === "bind-existing" ? entityIdOf(binding.entityRef) : null,
      candidates:
        binding.kind === "unresolved"
          ? binding.candidates.map((c) => ({
              id: entityIdOf(c.ref),
              score: c.score,
              methods: [...c.methods],
            }))
          : [],
      bindingKind: binding.kind,
      candidateCount:
        binding.kind === "unresolved" ? binding.candidates.length : 0,
      allowCreateNew:
        binding.kind === "unresolved" ? binding.allowCreateNew : null,
      applicability: String(proposal.applicability),
      status: String(proposal.status),
      blocked: proposal.applicability === "blocked",
      identityRuleExclusionApplied:
        proposal.identityRuleExclusionApplied === true,
      safe:
        !isLearnedRuleChangeBlocked(proposal) &&
        !proposal.identityRuleExclusionApplied &&
        isSafeForCodexEntityBulkApprove(proposal.safety),
      typeStatus: payload.typeResolution.status,
      form: proposal.safety.explicitProperName ? "proper-name" : "alias",
      evidenceCount: proposal.evidence.length,
    });
  }
  // 製品の画面（safeCount）・一括承認と同じ条件で数える。
  const rowsWithBulk = rows.map((row) => ({
    ...row,
    bulkApprovable: isBulkApprovableRow(row),
  }));
  // 製品が planner の前段で seed を落とした件数（呼び名・候補画面で却下済みの表記）。件数だけ返す（表記は返さない）。
  const skippedRelational = projection.skippedRelationalTerms ?? [];
  const foldedDismissed = projection.foldedDismissedSurfaces ?? [];
  const seedDrops = {
    relationalTerms: skippedRelational.length,
    relationalByKind: tally(skippedRelational, (t) => String(t.kind)),
    foldedDismissed: foldedDismissed.length,
    dismissalsUnavailable: projection.dismissalsUnavailable === true,
  };
  // seed の hash 集合と提案の hash 集合の突合。期待は「提案 ＝ seed − 製品が落とした表記」。
  // prepass が complete なのに成り立たなければ失敗（planner が seed を飛ばした、または prepass の読みが製品と違う）。
  let observed: Record<string, unknown>;
  // S5-roster の内訳（件数だけ。seed が complete で読めた run と、host が S5 の hash を渡した run だけ。無ければ null＝未計測）。
  let s5Breakdown: ReturnType<typeof classifyS5Surfaces> | null = null;
  if (observedSeeds.ok) {
    const seedVsProposal = compareHashSets(
      await Promise.all(
        observedSeeds.mapped.map((m) => hashSurface(m.surface)),
      ),
      rows.map((r) => r.surfaceHash),
    );
    // S5 の内訳は、同じ seed を別に hash して集合の所属から数える（上の突合の入力は変えない）。
    if (
      observedSeeds.prepass.status === "complete" &&
      Array.isArray(input.s5Hashes)
    )
      s5Breakdown = classifyS5Surfaces({
        s5Hashes: input.s5Hashes,
        seedHashes: await Promise.all(
          observedSeeds.mapped.map((m) => hashSurface(m.surface)),
        ),
        proposalHashes: rows.map((r) => r.surfaceHash),
        candidateHashes: input.s5CandidateHashes ?? null,
      });
    const seedReconciliation = reconcileSeedsWithProposals({
      seedHashes: await Promise.all(
        observedSeeds.mapped.map((m) => hashSurface(m.surface)),
      ),
      proposalHashes: rows.map((r) => r.surfaceHash),
      droppedRelationalHashes: await Promise.all(
        skippedRelational.map((t) => hashSurface(t.surface)),
      ),
      droppedDismissedHashes: await Promise.all(
        foldedDismissed.map((t) => hashSurface(t.surface)),
      ),
    });
    observed = {
      prepass: observedSeeds.prepass,
      canonicalText: observedSeeds.canonicalText,
      seedVsProposal,
      seedReconciliation,
    };
    if (observedSeeds.prepass.status === "complete" && !seedReconciliation.ok) {
      throw new Error(
        `[artifact] SEED_PROPOSAL_SET_DIFFERS seed and proposal hash sets differ beyond the seeds the product dropped: seedOnly=${seedReconciliation.seedOnlyUnexplained} proposalOnly=${seedReconciliation.proposalOnlyUnexplained} droppedNotInSeed=${seedReconciliation.droppedNotInSeed} droppedAndProposed=${seedReconciliation.droppedAndProposed} relationalAndDismissed=${seedReconciliation.relationalAndDismissed}`,
      );
    }
  } else {
    observed = {
      prepass: { status: "snapshot-failed" },
      diagnostics: observedSeeds.diagnostics,
    };
  }
  return {
    folderPercent: input.folderPercent,
    persisted: input.persist,
    sceneCount: sceneNodes.length,
    scope: [
      "no-product-open-lifecycle",
      "live-projection-without-persist-seam",
      "no-restore-column-no-persist-time",
    ],
    observed,
    seedDrops,
    s5Breakdown,
    runStatus: projection.status,
    entryCountInCatalog: catalog.entryCount,
    typeCountInCatalog: catalog.typeCount,
    entityProposalCount: projection.proposals.length,
    relationProposalCount: projection.relationProposals.length,
    baseDetailProposalCount: projection.baseDetailProposals.length,
    phaseProposalCount: projection.phaseProposals.length,
    // 製品が skip 経路で返す固定値（prepass の状態とは無関係）。観測としては使わない。
    coverageReportedByProduct: {
      mode: projection.coverage.mode ?? null,
      documentCount: projection.coverage.documentCount ?? null,
      windowCount: projection.coverage.windowCount ?? null,
      gapCount: projection.coverage.gaps?.length ?? 0,
    },
    counts: {
      bindingKind: tally(rows, (r) => r.bindingKind),
      typeStatus: tally(rows, (r) => r.typeStatus),
      form: tally(rows, (r) => r.form),
      applicability: tally(rows, (r) => r.applicability),
      reviewStatus: tally(rows, (r) => r.status),
      blocked: rows.filter((r) => r.blocked).length,
      safe: rows.filter((r) => r.safe).length,
      bulkApprovable: countBulkApprovable(rows),
      unresolvedWithCandidates: rows.filter(
        (r) => r.bindingKind === "unresolved" && r.candidateCount > 0,
      ).length,
      candidateTotal: rows.reduce((acc, r) => acc + r.candidateCount, 0),
      withoutEvidence: rows.filter((r) => r.evidenceCount === 0).length,
    },
    rows: rowsWithBulk,
  };
}

/** 製品の buildSourceViewsForPlan と同じ（非 export のため写し）。 */
async function buildSourceViewsForPlan(
  snapshot: NarrativeCorpusSnapshot,
  plan: WindowPlan,
): Promise<NarrativeSourceView[]> {
  const documentByRef = new Map(
    snapshot.documents.map((document) => [document.ref, document] as const),
  );
  const views: NarrativeSourceView[] = [];
  for (const window of plan.windows) {
    const document = documentByRef.get(window.documentRef);
    if (!document) continue;
    const ranges = [...window.ownedRanges, ...window.contextRanges];
    views.push(
      await buildNarrativeSourceView({
        ref: window.sourceRef,
        document,
        documentRange: {
          start: Math.min(...ranges.map((range) => range.start)),
          end: Math.max(...ranges.map((range) => range.end)),
        },
      }),
    );
  }
  return views;
}

/**
 * (e) 0 回目の目録。AI なし。
 * - seed：製品と同じ prepass の入口（readSeeds。最小出現 1）
 * - 候補画面の候補：extract_codex_candidates を IPC で直接（ラッパは失敗を [] に潰す）。
 *   Rust は scope なしの project 全体を読むので、F100（全場面が入る folder）のときだけ取る。
 * 戻り値は件数と、表記ごとの hash・出現数・場面 index だけ（surfaces は launcher が
 * repo 外の 0600 の file にだけ書く走査用で、検査対象の出力には入れない）。
 */
async function inventory(input: { folderPercent: number }) {
  const a = requireActive();
  const folderId = a.folderIds[String(input.folderPercent)];
  const sceneNodes = getDescendantScenesInOrder(
    useTreeStore.getState().nodes,
    folderId,
  );
  const read = await readSeeds(
    a,
    folderId,
    sceneNodes.map((scene) => scene.id),
  );
  if (!read.ok) {
    return {
      seed: { status: "snapshot-failed", diagnostics: read.diagnostics },
    };
  }
  const mapped = read.mapped;
  const sceneIndexOf = (sceneId: string) => a.sceneIndexById.get(sceneId) ?? 0;
  const seedSurfaces = mapped.map((m) => m.surface);
  const seedRows = await Promise.all(
    mapped.map(async (m) => {
      const perScene = new Map<number, number>();
      for (const sceneId of m.sceneIds) {
        const index = sceneIndexOf(sceneId);
        perScene.set(index, (perScene.get(index) ?? 0) + 1);
      }
      return {
        surfaceHash: await hashSurface(m.surface),
        occurrenceCount: m.occurrenceCount,
        sceneCount: perScene.size,
        // 出現場面：[場面 index（1 始まり）, その場面での出現数]（index 昇順）。
        scenes: [...perScene.entries()].sort((x, y) => x[0] - y[0]),
        properName: m.appearsAsProperName,
      };
    }),
  );
  const seedSection: Record<string, unknown> = {
    ...read.prepass,
    ...summarizeSeedInventory(mapped),
  };

  const candidateSections: Record<string, unknown> = {};
  let defaultCandidateSurfaces: string[] = [];
  // min1（minCount=1 の raw）の候補の表記と出現数。ルビの突合の主指標に使う（既定の閾値と混ぜない）。
  let min1CandidateOccurrence: [string, number][] | null = null;
  let candidateRows: {
    surfaceHash: string;
    count: number;
    firstSceneIndex: number;
  }[] = [];
  let seedVsCandidateDefault: ReturnType<typeof crossSetCounts> | null = null;
  let occurrenceCrossCheck: Record<string, unknown> | null = null;
  if (input.folderPercent !== 100) {
    candidateSections.status = "skipped-not-f100";
  } else {
    let min1Occurrences: number | null = null;
    for (const [label, minCount] of [
      ["default", null],
      ["min1", 1],
    ] as const) {
      try {
        const raw = (await invoke("extract_codex_candidates", {
          projectId: a.projectId,
          minCount,
        })) as { surface: string; count: number; firstSceneId: string }[];
        const summary = summarizeCandidateInventory(raw);
        candidateSections[label] = { status: "ok", ...summary };
        if (label === "min1") {
          min1Occurrences = summary.occurrenceCount as number;
          min1CandidateOccurrence = raw.map(
            (c) => [c.surface, c.count] as [string, number],
          );
        }
        if (label === "default") {
          defaultCandidateSurfaces = raw.map((c) => c.surface);
          candidateRows = await Promise.all(
            raw.map(async (c) => ({
              surfaceHash: await hashSurface(c.surface),
              count: c.count,
              firstSceneIndex: sceneIndexOf(c.firstSceneId),
            })),
          );
        }
      } catch (error) {
        candidateSections[label] = {
          status: "failed",
          errorName: error instanceof Error ? error.name : "unknown",
        };
      }
    }
    seedVsCandidateDefault = crossSetCounts(
      seedSurfaces,
      defaultCandidateSurfaces,
    );
    // 候補の出現数（min1）と seed の出現数の合計の突合（差は記録するだけ。成否には使わない）。
    const seedOccurrences = mapped.reduce(
      (acc, m) => acc + m.occurrenceCount,
      0,
    );
    occurrenceCrossCheck = {
      seedOccurrences,
      candidateMin1Occurrences: min1Occurrences,
      equal: min1Occurrences === seedOccurrences,
    };
  }
  // ルビの付いた表記：親文字の集合と、seed（TS の canonical＝親文字を読む）・候補画面の候補
  // （Rust の本文＝ruby を落とす）の突合。表記の文字列は出さず、hash の集合で比べる。
  const seedRuby = rubySurfaceRelation(a.rubyBaseKeys, seedSurfaces);
  const candidateRuby = rubySurfaceRelation(
    a.rubyBaseKeys,
    defaultCandidateSurfaces,
  );
  const seedExactHashes = await Promise.all(
    seedRuby.exactSurfaces.map(hashSurface),
  );
  const candidateExactHashes = await Promise.all(
    candidateRuby.exactSurfaces.map(hashSurface),
  );
  // 主指標：seed のうち min1 の候補に無い表記を直接数え、親文字との関係で 3 分類する。
  // 閾値（min-count）の影響を混ぜないため、既定の候補ではなく min1 を使う。
  let min1Missing: ReturnType<typeof seedMissingFromCandidates> | null = null;
  const min1MissingHashes: Record<string, string[]> = {
    exact: [],
    containing: [],
    other: [],
  };
  if (input.folderPercent === 100 && min1CandidateOccurrence !== null) {
    min1Missing = seedMissingFromCandidates(
      a.rubyBaseKeys,
      mapped.map((m) => [m.surface, m.occurrenceCount] as [string, number]),
      min1CandidateOccurrence,
    );
    for (const cls of ["exact", "containing", "other"] as const)
      min1MissingHashes[cls] = await Promise.all(
        min1Missing.classes[cls].keys.map(hashSurface),
      );
  }
  const min1MissingCounts = min1Missing
    ? {
        seedDistinct: min1Missing.seedDistinct,
        candidateDistinct: min1Missing.candidateDistinct,
        missing: min1Missing.missing,
        presentOccurrenceDiff: min1Missing.presentOccurrenceDiff,
        exact: {
          surfaces: min1Missing.classes.exact.surfaces,
          occurrences: min1Missing.classes.exact.occurrences,
        },
        containing: {
          surfaces: min1Missing.classes.containing.surfaces,
          occurrences: min1Missing.classes.containing.occurrences,
          shortOnly: min1Missing.classes.containing.shortOnly,
        },
        other: {
          surfaces: min1Missing.classes.other.surfaces,
          occurrences: min1Missing.classes.other.occurrences,
        },
      }
    : null;
  const rubySection = {
    nodeCount: a.rubyNodeCount,
    distinctBaseCount: a.rubyBaseKeys.length,
    // 主指標（min1 の候補との差）。
    seedMissingFromMin1Candidates: min1MissingCounts,
    // 既定の閾値での値（閾値の影響が混ざる。参考）。
    defaultThreshold: {
      seedExact: seedRuby.exact,
      seedContaining: seedRuby.containing,
      candidateExact: candidateRuby.exact,
      candidateContaining: candidateRuby.containing,
      exactCompare:
        input.folderPercent === 100
          ? compareHashSets(seedExactHashes, candidateExactHashes)
          : null,
    },
  };
  const rubyRows = {
    baseHashes: await Promise.all(a.rubyBaseKeys.map(hashSurface)),
    seedExactHashes,
    candidateExactHashes,
    min1MissingHashes,
  };
  return {
    folderPercent: input.folderPercent,
    sceneCount: sceneNodes.length,
    scope: ["no-product-open-lifecycle"],
    ruby: rubySection,
    rubyRows,
    seed: seedSection,
    canonicalText: read.canonicalText,
    candidates: candidateSections,
    seedVsCandidateDefault,
    occurrenceCrossCheck,
    seedRows,
    candidateRows,
    surfaces: { seed: seedSurfaces, candidate: defaultCandidateSurfaces },
  };
}

// ---- 測定 B（候補画面）----------------------------------------------------------
// 画面の式（CodexCandidatesReport.tsx）と同じ：IPC extract_codex_candidates（直接。ラッパは失敗を [] に潰す）
// → activeCandidates(candidates, entries) → 却下キーで除く → judgeCandidates(visible, entries)。
// 候補の本文・表記は page の中に持ち、node へは hash・件数・場面 index だけを返す。

/** candidateJudgment.ts の MAX_CANDIDATES／MAX_ENTRIES（非 export のため写し。node 側で件数を突き合わせる）。 */
const JUDGMENT_MAX_CANDIDATES = 50;
const JUDGMENT_MAX_ENTRIES = 200;

/** bJudge は、key を入れた設定（bConfigureAi が key つきで成功）の間だけ送る。乾いた実行では常に false。 */
let sendArmed = false;

interface BState {
  raw: CodexCandidate[];
  rawKeyHashes: string[];
  entries: Awaited<ReturnType<typeof listCodexEntries>>;
  dismissed: Set<string>;
  visible: CodexCandidate[];
  activeCount: number;
  keyHashToSurface: Map<string, string>;
}
let bState: BState | null = null;
let synthBase: CodexCandidate[] | null = null;

function requireB(): BState {
  if (!bState) throw new Error("[precheck] B_NOT_PREPARED no candidate screen");
  return bState;
}

async function bRefresh(rescan: boolean) {
  const a = requireActive();
  const previous = bState;
  const raw =
    rescan || !previous
      ? ((await invoke("extract_codex_candidates", {
          projectId: a.projectId,
          minCount: null,
        })) as CodexCandidate[])
      : previous.raw;
  const entries = await listCodexEntries(a.projectId);
  const dismissed = await loadDismissedCandidateKeys(a.projectId);
  const active = activeCandidates(raw, entries);
  const visible = active.filter(
    (c) => !dismissed.has(productCandidateKey(c.surface)),
  );
  const keyHashToSurface = new Map<string, string>();
  // scan の結果（既知名の除外の前）の表記の hash。登録した表記が、完全一致で除かれたのか、そもそも候補に上がらないのかの区別に使う。
  const rawKeyHashes: string[] =
    rescan || !previous
      ? await Promise.all(raw.map((c) => hashSurface(candidateKey(c.surface))))
      : previous.rawKeyHashes;
  const rows = [];
  for (const c of visible) {
    const keyHash = await hashSurface(candidateKey(c.surface));
    keyHashToSurface.set(keyHash, c.surface);
    rows.push({
      keyHash,
      count: c.count,
      firstSceneIndex: a.sceneIndexById.get(c.firstSceneId) ?? 0,
      // 製品の候補画面は、呼び名（isRelationalTerm）には AI が別名を勧めても別名ボタンを出さない。
      relationalTerm: isRelationalTerm(c.surface),
    });
  }
  bState = {
    raw,
    rawKeyHashes,
    entries,
    dismissed,
    visible,
    activeCount: active.length,
    keyHashToSurface,
  };
  return {
    rawCount: raw.length,
    activeCount: active.length,
    visibleCount: visible.length,
    dismissedCount: dismissed.size,
    entryCount: entries.length,
    rawKeyHashes,
    candidates: rows,
  };
}

/** 候補画面の候補を作る（要求の前の AI なしの段。要求数と費用の再計算の基になる N）。 */
async function bPrepare(input: { rescan: boolean }) {
  return bRefresh(input.rescan);
}

/**
 * 要求の本文を、judgeCandidates と同じ式で作る（送らない）。文字数と件数だけを返す。
 * judgeCandidates 本体は prompt の組み立てと送信が 1 つの関数に入っているので、組み立ての式を写した。
 * 写しの乖離は、node 側で judgedSlots == min(visible, 50)・entrySlots == min(entries, 200) を突き合わせる。
 */
async function bEstimate() {
  const a = requireActive();
  const b = requireB();
  const project = await getProject(a.projectId);
  const lang = project?.language ?? "ja";
  await ensurePromptsForLanguage(lang);
  const candidates = b.visible.slice(0, JUDGMENT_MAX_CANDIDATES);
  const entries = b.entries.slice(0, JUDGMENT_MAX_ENTRIES);
  const prompt = getPromptCatalog(
    lang,
  ).codexJudgment.buildCandidateJudgmentPrompt({
    candidates: candidates.map((c) => ({
      surface: c.surface,
      lemma: c.lemma,
      count: c.count,
      context: c.context,
    })),
    existingEntries: entries.map((e) => ({
      id: e.id,
      name: e.name ?? "",
      aliases: parseAliases(e.aliases),
    })),
  });
  const countChars = (text: string) => {
    let nonAscii = 0;
    for (const ch of text) if ((ch.codePointAt(0) ?? 0) > 0x7f) nonAscii++;
    return { chars: [...text].length, nonAscii };
  };
  const catalog = getPromptCatalog(lang).codexJudgment;
  const candidateInput = candidates.map((c) => ({
    surface: c.surface,
    lemma: c.lemma,
    count: c.count,
    context: c.context,
  }));
  const entryInput = entries.map((e) => ({
    id: e.id,
    name: e.name ?? "",
    aliases: parseAliases(e.aliases),
  }));
  // 内訳（乾いた実行の外挿用）：候補なし・Entry なしの土台／候補だけの増分／Entry だけの増分。
  const base = countChars(
    catalog.buildCandidateJudgmentPrompt({
      candidates: [],
      existingEntries: [],
    }),
  );
  const withCandidates = countChars(
    catalog.buildCandidateJudgmentPrompt({
      candidates: candidateInput,
      existingEntries: [],
    }),
  );
  const withEntries = countChars(
    catalog.buildCandidateJudgmentPrompt({
      candidates: [],
      existingEntries: entryInput,
    }),
  );
  const total = countChars(prompt);
  return {
    language: lang,
    promptChars: total.chars,
    promptNonAsciiChars: total.nonAscii,
    parts: {
      baseChars: base.chars,
      baseNonAscii: base.nonAscii,
      candidatesChars: withCandidates.chars - base.chars,
      candidatesNonAscii: withCandidates.nonAscii - base.nonAscii,
      entriesChars: withEntries.chars - base.chars,
      entriesNonAscii: withEntries.nonAscii - base.nonAscii,
    },
    judgedSlots: candidates.length,
    entrySlots: entries.length,
    entryAliasCount: entries.reduce(
      (acc, e) => acc + parseAliases(e.aliases).length,
      0,
    ),
    contextChars: candidates.reduce((acc, c) => acc + [...c.context].length, 0),
  };
}

/** 送信の前に要る状態（policy・license・言語）。空の Map を返す経路を失敗として数えるための確認。 */
async function bAiGate() {
  const a = requireActive();
  const project = await getProject(a.projectId);
  return {
    policyBlocked: isAiFeatureBlockedByPolicy("analysis"),
    licenseRestricted: isWriteRestrictedByLicense(),
    language: project?.language ?? "unknown",
  };
}

/** AI 設定（provider・model）を明示し、key を製品の save_api_key で入れる。値は返さない。 */
async function bConfigureAi(input: {
  provider: string;
  model: string;
  key: string | null;
}) {
  // 製品の AI 送信は、監査の begin で useWorkspaceStore の activeWorkspacePath を読む（snapshotAiAuditWorkspacePath）。
  // 製品はこれを workspace の open lifecycle が置くが、道具は lifecycle を通らない（openProject は identity を直接置く）ので、
  // 空のままだと judgeCandidates が送信の前に "AI audit requires a stable active workspace" で止まる（試走の 1 回目の原因）。
  // AI を使う B の経路（この関数）だけ、道具が開いた workspace の path と open revision を置く。openProject は変えない
  // （測定 A・目録の経路に影響させない）。
  const identity = getCurrentWorkspaceIdentity();
  if (!identity)
    throw new Error(
      "[artifact] AUDIT_WORKSPACE_IDENTITY_MISSING the workspace identity is not set",
    );
  useWorkspaceStore.setState({
    activeWorkspacePath: identity.path,
    workspaceOpenRevision: identity.openRevision,
  });
  const settings = await getAiSettings();
  await saveAiSettings({
    ...settings,
    provider: input.provider as typeof settings.provider,
    model: input.model,
  });
  if (input.key)
    await saveApiKey(input.provider as typeof settings.provider, input.key);
  await useAiSettingsStore.getState().loadSettings();
  const after = await getAiSettings();
  const keyPresent = await hasApiKey(after.provider);
  sendArmed = Boolean(input.key) && keyPresent;
  return {
    provider: String(after.provider),
    model: String(after.model),
    thinkingEnabled: Boolean(after.thinkingEnabled),
    keyPresent,
  };
}

async function bDeleteKey(input: { provider: string }) {
  sendArmed = false;
  await deleteApiKey(input.provider as never);
  return { keyPresent: await hasApiKey(input.provider as never) };
}

/**
 * 送る前の guard（F2 の R4）：役割の上書き（aiModel.role.*・aiModel.roleProviders）が空・既定で、製品が送信時に使う
 * resolveRoleSendOverride("codex_judgment") の 4 欄が全部 null であること。保存先の 3 層（legacy・project・global）は
 * prepareSettingsHydration で read-only に読み（store は hydrate しない）、live の store の値も見る。
 * 返すのは件数と真偽だけ（設定の値は返さない）。読めなければ throw（node 側は止める）。
 */
async function bAssertRoleDefaults() {
  const a = requireActive();
  const snapshot = await prepareSettingsHydration(a.projectId);
  const layers: Record<string, string>[] = [
    snapshot.layers.legacy,
    snapshot.layers.project,
    snapshot.layers.global,
  ];
  const live = useSettingsStore.getState();
  const rawOf = (key: string): string[] => [
    ...layers.map((layer) => String(layer[key] ?? "")),
    String(live.get(key) ?? ""),
  ];
  let nonDefaultRoleKeys = 0;
  for (const role of MODEL_ROLES)
    if (rawOf(roleSettingKey(role)).some((value) => value.trim() !== ""))
      nonDefaultRoleKeys++;
  const providersNonDefault = rawOf(ROLE_PROVIDERS_KEY).some((value) => {
    if (value.trim() === "") return false;
    try {
      const parsed: unknown = JSON.parse(value);
      return (
        parsed === null ||
        typeof parsed !== "object" ||
        Object.keys(parsed as object).length > 0
      );
    } catch {
      return true; // 解釈できない値は既定として扱わない（fail-closed）。
    }
  });
  const override = resolveRoleSendOverride("codex_judgment");
  return {
    checked: true as const,
    roleKeysChecked: MODEL_ROLES.length,
    nonDefaultRoleKeys,
    roleProvidersNonDefault: providersNonDefault,
    sendOverrideClear:
      override.model === null &&
      override.provider === null &&
      override.apiVariant === null &&
      override.endpointId === null,
  };
}

/** 製品の hidden 判定（DB に無い id・不明な mode も hidden に数える）に掛けた Entry の件数。ids は先頭からの窓でもよい。 */
async function countHiddenAmong(projectId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  const hidden = await listCodexIdsHiddenFromAi({
    entryIds: unique,
    projectId,
  });
  return { checkedCount: unique.length, hiddenCount: hidden.size };
}

/**
 * 送る前の guard（F2）：名簿（project の全 Entry。judgeCandidates に渡る entries の元）に hidden が 0 件であること。
 * 判定は製品の listCodexIdsHiddenFromAi（resolveCodexForAi と同じ。失敗は throw で、node 側は止める）。
 */
async function bAssertRosterNotHidden() {
  const a = requireActive();
  const entries = await listCodexEntries(a.projectId);
  const counted = await countHiddenAmong(
    a.projectId,
    entries.map((entry) => entry.id),
  );
  return {
    checked: true as const,
    entryCount: entries.length,
    checkedCount: counted.checkedCount,
    hiddenCount: counted.hiddenCount,
  };
}

/**
 * 1 要求（judgeCandidates）。失敗は理由の分類だけを返し、メッセージは返さない。
 * 送る前の guard の順序（key の導入・policy・候補・役割の上書き・名簿の hidden）は runGuardedJudge（lib.mjs。
 * fake で振る舞いを試験している）。判定できなければ送らない。
 */
async function bJudge() {
  const b = requireB();
  const started = Date.now();
  return runGuardedJudge({
    // 乾いた実行・key の導入前は送らない（送信の関数が page にあっても、ここで止める）。
    sendArmed,
    blockedByPolicyOrLicense: () =>
      isAiFeatureBlockedByPolicy("analysis") || isWriteRestrictedByLicense(),
    visibleCount: b.visible.length,
    // 送信の直前の guard（node 側の beforeSend と同じ条件）。
    assertRoleDefaults: bAssertRoleDefaults,
    countHiddenInSentWindow: async () =>
      (
        await countHiddenAmong(
          requireActive().projectId,
          b.entries.slice(0, JUDGMENT_MAX_ENTRIES).map((entry) => entry.id),
        )
      ).hiddenCount,
    judge: async () => {
      try {
        const map = await judgeCandidates(b.visible, b.entries);
        if (map.size === 0)
          return {
            ok: false as const,
            kind: "empty-map",
            durationMs: Date.now() - started,
          };
        const knownIds = new Set(b.entries.map((e) => e.id));
        const judgments = [];
        for (const [key, j] of map) {
          judgments.push({
            keyHash: await hashSurface(key),
            suggestedType: j.suggestedType,
            aliasOfId: j.aliasOfId,
            aliasKnown: j.aliasOfId === null || knownIds.has(j.aliasOfId),
          });
        }
        return {
          ok: true as const,
          judgments,
          durationMs: Date.now() - started,
        };
      } catch (error) {
        return {
          ok: false as const,
          ...classifyJudgmentFailure(error),
          // 失敗の種類が other のとき、原因を読むための定型の要約（名前・[precheck]の印・大文字の code・数値の対。自由文は載せない）。
          diag: safeErrorSummary(error),
          durationMs: Date.now() - started,
        };
      }
    },
  });
}

/**
 * 乾いた実行の探針：送信の直前の経路（製品の judgeCandidates）が測定ページで最後まで通るかを、外へ出さずに調べる。
 * 外へ出ない理由は二重：(1) この関数が key の無いこと（hasApiKey が false）を確かめ、あれば呼ばない。
 * (2) main の入口の拒否層（dispatch-block.mjs。node 側が有効を確かめてから呼ぶ）が、外向きの命令を本物の handler の前で止める。
 * 返すのは真偽・件数・定型の要約（safeErrorSummary）だけ。段ごとの結果は、judgeCandidates が投げた例外の段を切り分けるための
 * 読み取りだけの呼び出し（hidden の判定・動的 import・route の解決）。
 */
async function bProbeJudge() {
  const b = requireB();
  const a = requireActive();
  const settings = await getAiSettings();
  if (await hasApiKey(settings.provider))
    return { refused: "key-present" as const };
  const stage = async (run: () => unknown) => {
    try {
      await run();
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, diag: safeErrorSummary(error) };
    }
  };
  const stages = {
    // 製品の judgeCandidates は、tree store の projectId を入口で読む（requireAuditProjectId）。
    treeProjectMatchesActive:
      useTreeStore.getState().projectId?.trim() === a.projectId,
    // 製品が送信の直前に使う hidden の判定（道具の guard が使う listCodexIdsHiddenFromAi とは別の関数）。
    hiddenAnyPhase: await stage(() =>
      listCodexIdsClosedForAiWithoutScene({
        entryIds: b.entries.map((entry) => entry.id),
        projectId: a.projectId,
      }),
    ),
    // 製品の送信は動的 import（lazyTransportApi）で読む。測定ページで解決するか。
    transportImport: await stage(
      () => import("@/features/chat/singleShotTransport"),
    ),
    // 製品の監査の begin が読む workspace の path（snapshotAiAuditWorkspacePath）。bConfigureAi が置く。
    auditWorkspace: await stage(async () => {
      const audit = await import("@/features/ai-audit/api");
      audit.snapshotAiAuditWorkspacePath();
    }),
    // judgeCandidates と同じ引数（役割の上書きが空）で route を解決する。
    route: await stage(async () => {
      const transport = await import("@/features/chat/singleShotTransport");
      transport.resolveChatAuditRoute({
        apiVariant: null,
        model: null,
        provider: null,
        endpointId: null,
      });
    }),
  };
  const gate = await bAiGate();
  let judge:
    | { threw: false; mapSize: number }
    | {
        threw: true;
        kind: string;
        diag: ReturnType<typeof safeErrorSummary>;
      };
  try {
    const map = await judgeCandidates(b.visible, b.entries);
    judge = { threw: false, mapSize: map.size };
  } catch (error) {
    judge = {
      threw: true,
      kind: classifyJudgmentFailure(error).kind,
      diag: safeErrorSummary(error),
    };
  }
  return { refused: null, gate, stages, judge };
}

/**
 * 乾いた実行用の合成の名簿（件数の見積りだけに使う。品質の主張には使わない）。
 * 実体 i の名前＝候補一覧（既知の名前を除く前の raw）の i 番目、別名＝それより後ろの候補を
 * 実体へ順に割り当てたもの（aliasTotal 個まで。段が進むと同じ割り当てに足す）。
 * 実体の ID は synth-NNN。本物の名簿ではない（表記は原稿の候補から取るので repo 外の workspace に限る）。
 */
async function bSynthRoster(input: {
  entityCount: number;
  aliasTotal: number;
}) {
  const a = requireActive();
  const b = requireB();
  // 最初の呼び出し（Codex が空のときの候補一覧）を基準に固定する。登録すると raw の走査結果が縮むため。
  if (!synthBase) synthBase = b.raw.slice();
  const raw = synthBase;
  const names = raw.slice(0, input.entityCount);
  const pool = raw.slice(
    input.entityCount,
    input.entityCount + input.aliasTotal,
  );
  const existing = new Set(b.entries.map((e) => e.id));
  let created = 0;
  let updated = 0;
  for (let i = 0; i < names.length; i++) {
    const id = `synth-${String(i + 1).padStart(3, "0")}`;
    const aliases = pool
      .filter((_, j) => j % names.length === i)
      .map((c) => c.surface);
    if (!existing.has(id)) {
      await createCodexEntry(
        {
          id,
          projectId: a.projectId,
          type: "character",
          name: names[i].surface,
          aliases: aliases.length ? JSON.stringify(aliases) : null,
        },
        { suppressImeExport: true },
      );
      created++;
    } else if (aliases.length > 0) {
      await updateCodexEntry(a.projectId, id, {
        aliases: JSON.stringify(aliases),
      });
      updated++;
    }
  }
  return { created, updated, aliasAssigned: pool.length };
}

/**
 * B2 の模擬作者の決定を、製品の handler と同じ呼び出しで反映する。
 * accept＝createCodexEntry（handleCreateEntry）、alias＝entry の aliases 更新（handleRegisterAlias）、
 * dismiss＝却下キー集合の保存（handleDismiss）。反映の後に候補を作り直す（再スキャンはしない）。
 */
async function bApply(input: {
  decisions: {
    keyHash: string;
    action: "accept" | "alias" | "dismiss";
    targetId?: string;
    type?: string;
    newId?: string;
  }[];
}) {
  const a = requireActive();
  const b = requireB();
  const counts = {
    accept: 0,
    alias: 0,
    dismiss: 0,
    missing: 0,
    // 呼び名への別名の決定。製品の画面に別名ボタンが無いので反映しない（missing にも数え、その作品の B2 は判断不能になる）。
    aliasSuppressedRelational: 0,
  };
  const dismissed = new Set(b.dismissed);
  let entries = b.entries;
  for (const d of input.decisions) {
    const surface = b.keyHashToSurface.get(d.keyHash);
    if (surface === undefined) {
      counts.missing++;
      continue;
    }
    if (d.action === "dismiss") {
      dismissed.add(productCandidateKey(surface));
      counts.dismiss++;
    } else if (d.action === "accept") {
      await createCodexEntry(
        {
          id: d.newId ?? crypto.randomUUID(),
          projectId: a.projectId,
          type: d.type ?? "character",
          name: surface,
        },
        { suppressImeExport: true },
      );
      // 同じ batch で、受理した実体への別名の決定が後ろにあっても見つかるよう、取り直す。
      entries = await listCodexEntries(a.projectId);
      counts.accept++;
    } else {
      if (isRelationalTerm(surface)) {
        counts.aliasSuppressedRelational++;
        counts.missing++;
        continue;
      }
      const target = entries.find((e) => e.id === d.targetId);
      if (!target) {
        counts.missing++;
        continue;
      }
      const { values } = detailAliases(target.aliases);
      if (values === null) {
        counts.missing++;
        continue;
      }
      const aliases = parseAliases(target.aliases);
      const key = productCandidateKey(surface);
      const dup =
        productCandidateKey(target.name ?? "") === key ||
        aliases.some((x) => productCandidateKey(x) === key);
      if (!dup) {
        await updateCodexEntry(a.projectId, target.id, {
          aliases: JSON.stringify([...values, surface]),
        });
      }
      entries = await listCodexEntries(a.projectId);
      counts.alias++;
    }
  }
  if (counts.dismiss > 0)
    await saveDismissedCandidateKeys(a.projectId, dismissed);
  const refreshed = await bRefresh(false);
  return { counts, ...refreshed };
}

/**
 * 保存済みの未 review の提案の件数（事前登録の問い 4）。製品の restore と同じ read-only の読み
 * （narrative_extraction_list_resumable_runs → narrative_extraction_get_run_review_bundle）だけを使い、
 * 新しい IPC も DB への書き込みも無い。この page の中で件数に縮約し、本文・証拠・表記・id は返さない
 * （kind と status の語、run の status の語、件数だけ）。
 * 製品の restoreCodexStructureExtractionReview・runRepository.listResumableRuns は使わない
 * （warm store の早期 return・limit 8・失敗を握りつぶす fallback があるため、生の nativeApi を直接呼ぶ）。
 * 列挙は製品の列挙（再開できる run。limit 100）に、この page が保存した run（前の段の run も、失敗した段の run も）を
 * 足した和集合。失敗した段の run は前の回に数えず、別に数える。作者に見える run（製品の restore が出す run。
 * folder ごと・先頭 8 件）は planProductVisibleRuns が決め、未 review を見える分とそれ以外に分ける。
 */
async function readStoredProposals() {
  const a = requireActive();
  const currentRunId = persistedRunIds.at(-1);
  if (currentRunId === undefined)
    throw new Error("[precheck] STORED_NO_PERSISTED_RUN no persisted run");
  const listed = await narrativeExtractionListResumableRuns({
    projectId: a.projectId,
    surfacePathId: CODEX_STRUCTURE_EXTRACT_SURFACE_PATH,
    limit: STORED_RUN_LIST_LIMIT,
  });
  const statusOf = new Map(listed.map((s) => [s.runId, String(s.status)]));
  // 製品の列挙に、この page が保存した run（前の段の run も、失敗した段の run も）を必ず足す。列挙は run の状態で
  // 絞られるため、前の段の run が一覧から落ちても DB に残る未 review を 0 と読まない。
  const plan = planStoredRuns({
    listedIds: listed.map((s) => s.runId),
    trackedIds: persistedRunIds,
    failedIds: unadoptedRunIds,
  });
  // run の状態と、scope の folder の識別子（作者に見える run の判定に比べるだけ。page の外へ出さない）。
  const infoById = new Map<
    string,
    { runStatus: string; folderKey: string | null }
  >();
  for (const { runId } of plan) {
    const projection = await narrativeExtractionGetRun({
      runId,
      projectId: a.projectId,
    });
    const scope = projection.run.scopeJson as Record<string, unknown> | null;
    const folderId = scope && typeof scope === "object" ? scope.folderId : null;
    infoById.set(runId, {
      runStatus: statusOf.get(runId) ?? String(projection.run.status),
      folderKey: typeof folderId === "string" ? folderId : null,
    });
  }
  const visibleRunIds = planProductVisibleRuns({
    listed: listed.map((s) => ({
      runId: s.runId,
      runStatus: infoById.get(s.runId)?.runStatus ?? String(s.status),
      folderKey: infoById.get(s.runId)?.folderKey ?? null,
    })),
  });
  const runs = [];
  for (const { runId, role, listedByProduct, tracked, failedStage } of plan) {
    const bundle = await narrativeExtractionGetRunReviewBundle({
      runId,
      projectId: a.projectId,
    });
    runs.push({
      role,
      listedByProduct,
      tracked,
      failedStage,
      visibleToAuthor: visibleRunIds.has(runId),
      folderKnown: infoById.get(runId)?.folderKey != null,
      runStatus: infoById.get(runId)?.runStatus ?? "other",
      setStatus: bundle.proposalSet ? String(bundle.proposalSet.status) : null,
      proposals: bundle.proposals.map((proposal) => ({
        kind: String(proposal.kind),
        status: String(proposal.status),
        applied: proposal.application != null,
      })),
    });
  }
  return summarizeStoredProposals({ runs, listedCount: listed.length });
}

Object.assign(window, {
  identityLoad: {
    openProject,
    buildNestedWork,
    registerRoster,
    extractStructure,
    readStoredProposals,
    inventory,
    bPrepare,
    bSynthRoster,
    bEstimate,
    bAiGate,
    bConfigureAi,
    bDeleteKey,
    bAssertRoleDefaults,
    bAssertRosterNotHidden,
    bJudge,
    bProbeJudge,
    bApply,
    ready: true,
  },
});
