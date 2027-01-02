import { CHAT_FIGURES_OPEN } from "@/../electron/shared/chatFigureAvailability";
import {
  canShowFigure,
  chatToolAllowed,
} from "@/../electron/shared/chatFigureTool";
import { CHAT_PAGES_OPEN } from "@/../electron/shared/chatPageAvailability";
import { SHOW_PAGE } from "@/../electron/shared/chatPageTool";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { getSessionMutationTail } from "@/application/chat/chatSessionAuthority";
import { estimateContextWindowUsage } from "@/application/chat/chatTurnPayload";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";
import type {
  InjectionExposureEvidence,
  InjectionPromptRender,
} from "@/features/chat/context/agentRunInjectionExposure";
import { releasedCodexResolution } from "@/../electron/shared/readDomain/features/codex/context/codexAiVisibility";
import i18next from "@/lib/i18n";
import { debugLog, errorDetail } from "@/lib/debugLog";
import { markEnd, markStart } from "@/lib/perfLog";
import { mentionIdsInDocs } from "@/lib/prosemirror";
import {
  copyBodySource,
  joinBodies,
  trimmedBody,
} from "@/features/chat/context/chatBodySources";
import { documentBody } from "@/features/chat/context/chatDocumentBody";
import { readCodexNames } from "@/../electron/shared/readDomain/core/chronicleReaders";
import { db } from "@/db/client";
import { visibleMentionNames } from "@/features/codex/context/codexMentionAi";
import {
  type ChatContextPreparationInput,
  type ChatContextPreparationPort,
  type ChatContextPreparationAuthority,
  type ChatContextPreparationSnapshot,
  type ChatContextPreparationSnapshotInput,
  type PreparedChatContext,
} from "@/application/chat/chatContextPreparation";
import { createContextPlan } from "@/features/ai-context/types";
import {
  buildSystemPrompt,
  computeResponseReservation,
  countTokens,
  ensureTokenizer,
  RequiredFocusBudgetError,
  type BuildSystemPromptInput,
  type ProjectContext,
  type SceneContext,
} from "@/features/chat/contextBuilder";
import * as chatApi from "@/features/chat/chatApi";
import {
  fetchSemanticRecall,
  SEMANTIC_RECALL_SEED_BODY_TAIL_CHARS,
} from "@/features/chat/semanticRecall";
import {
  isSemanticRerankerDevShadowEnabled,
  resolveSemanticRerankerMode,
} from "@/features/chat/semanticRerankerMode";
import { isElectron } from "@/lib/tauri";
import { fetchChatRecall } from "@/features/chat/chatRecall";
import { planChatContext } from "@/features/chat/context/chatContextPlanner";
import { createDefaultContextPlannerDeps } from "@/features/chat/context/defaultContextPlannerDeps";
import { planNonSceneChatContext } from "@/features/chat/context/nonSceneContextPlanner";
import {
  createNonSceneTurnContextRequest,
  createSceneTurnContextRequest,
  prepareTurn,
  type ContextScopeTarget,
  type NonSceneTurnContextRequest,
  type SceneTurnContextRequest,
} from "@/features/chat/context/prepareTurn";
import {
  collectSceneContext,
  createSceneContextSourceDeps,
  noteContext,
  type SceneContextSourceDeps,
} from "@/features/chat/context/sources/sceneContextSource";
import {
  collectNonSceneContext,
  createNonSceneContextSourceDeps,
  nonSceneTemporalAnchor,
  scopeForInput,
  type NonSceneContextSourceDeps,
} from "@/features/chat/context/sources/nonSceneContextSource";
import type { ChatContextPlan } from "@/features/chat/context/types";
import { fetchProjectContext as fetchProjectContextAtom } from "@/features/project/contextAtoms";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { cmpKeys } from "@/features/tree/fractionalIndex";
import {
  getNode,
  listNodes,
  loadSceneContent,
  loadSceneContents,
  loadScenesFull,
  type TreeNode,
  type TreeNodeLite,
} from "@/features/tree/api";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { awaitPendingSceneWriteStrict } from "@/features/tree/pendingSceneWrites";
import { saveDocumentsForEntity } from "@/features/editor/editorSaveRegistry";
import { flushAutoSavesForEntity } from "@/hooks/useAutoSave";
import {
  listCodexContextMetadata,
  listCodexContextSnapshot,
  listCodexEntriesForContext,
  listCodexEntriesForContextByIds,
  type CodexContextEntry,
} from "@/features/codex/api";
import { findMentionedEntriesAsync } from "@/features/codex/rustMatcher";
import {
  listContextDetailsByEntryIds,
  listRawDetailValuesByEntryIds,
} from "@/features/codex/detailApi";
import {
  listDetailOverridesByPhaseIds,
  listPhasesByEntryIds,
} from "@/features/codex/phaseApi";
import { readAiPhaseModeValue } from "@/features/codex/context/aiPhaseResolution";
import {
  canExposeResolvedCodexIdentity,
  isNoteHiddenFromAi,
} from "@/features/codex/context/codexVisibilityPolicy";
import { isExcludedNoteNode } from "@/features/tree/noteAiVisibility";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { createEntryExclusionWatch } from "@/features/codex/context/codexExclusionCheck";
import {
  computeGlobalSceneOrder,
  type SceneTimeIndex,
} from "@/features/codex/phaseResolver";
import { listCodexRelations } from "@/features/codex/codexRelationApi";
import { getSnippet } from "@/features/snippets/api";
import { useTabStore } from "@/features/editor/tabStore";
import {
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "@/features/editor/beat/unplacedBeatsStore";
import { buildPendingBeatsSection } from "@/features/editor/beat/pendingBeatsContext";
import { visiblePendingBeatNames } from "@/features/editor/beat/visiblePendingBeatNames";
import { useMapStore } from "@/features/map/mapStore";
import {
  getMapBoard,
  listAiBranches as listMapAiBranches,
  listFrames as listMapFrames,
  listNodePositions as listMapNodePositions,
  listStickies as listMapStickies,
  listUserEdges as listMapUserEdges,
} from "@/features/map/mapApi";
import {
  buildMapContextMarkdown,
  type ResolvedLabel,
} from "@/features/map/mapToContextPrompt";
import {
  getProjectCalendar,
  listEventParticipantsForProject,
  listEventRelations,
  listEvents,
  listSceneEventsForProject,
} from "@/features/chronicle/api";
import { assembleChronicleSnapshotText } from "@/features/chronicle/chronicleSnapshot";
import {
  collectChronicleCandidateCodexIds,
  dropHiddenCodexFromChronicleInput,
} from "@/../electron/shared/readDomain/features/chronicle/chronicleHiddenCodex";
import { calendarFromRow } from "@/features/chronicle/chronicleTime";
import { useChronicleStore } from "@/features/chronicle/chronicleStore";
import { listCodexIdsHiddenFromAi } from "@/features/codex/context/codexHiddenFromAi";
import { PLOT_PHASE_TYPES, type PlotPhaseType } from "@/db/schema";
import { usePlotThreadStore } from "@/features/plot-threads/plotThreadStore";
import { computeSceneThreadContext } from "@/features/plot-threads/sceneThreadTracks";
import {
  getSceneForeshadowContext,
  listOpenForeshadowsForContext,
  type SceneForeshadowContext,
} from "@/features/foreshadow/api";
import { listNodeLabels } from "@/features/labels/labelApi";
import { getAgentControlPrompts } from "@/prompts/index";
import { checkRelationPathForChat } from "@/features/chat/relationPath/checkRelationPathForChat";
import {
  insertRelationPathBlock,
  relationPathBlock,
} from "@/features/chat/relationPath/insertRelationPathBlock";
import {
  sameRelationPathTarget,
  useRelationPathAttachmentStore,
} from "@/features/chat/relationPath/relationPathAttachmentStore";
import { RelationPathSendError } from "@/features/chat/relationPath/relationPathSendError";
import {
  getWorkspaceBindingRevision,
  isCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";

import { bindChatSendSources } from "@/features/chat/chatSendContext";
import { chatSendSources } from "./chatSendSources";

const PLOT_THREAD_MAX_MARKERS = 24;

/** 送る前に採った、場面の組み立ての入力（同期の値だけ）。 */
interface CapturedSceneSource {
  projectId: string;
  noteScopeCurrent: () => boolean;
  sceneId: string;
  treeNodes: TreeNodeData[];
  temporalResolution: CapturedNonSceneContext["temporalResolution"];
  plotThreads: PlotThreadCapture | undefined;
  unplacedBeats: UnplacedBeat[];
}

interface CapturedSceneContext {
  request: Pick<SceneTurnContextRequest, "map" | "activeTab" | "settings">;
  source: CapturedSceneSource;
}

interface CapturedNonSceneContext {
  noteScopeCurrent: () => boolean;
  scope: Exclude<ContextScopeTarget, { kind: "scene" }>;
  map: NonSceneTurnContextRequest["map"];
  activeTab: NonSceneTurnContextRequest["activeTab"];
  settings: NonSceneTurnContextRequest["settings"];
  sourceSnapshot: NonSceneTurnContextRequest["sourceSnapshot"];
  temporalResolution: {
    sceneTimeIndex: SceneTimeIndex;
    resolutionMode: unknown;
  };
}

function authoritySnapshot(): ChatContextPreparationAuthority {
  return Object.freeze({
    chronicleRevision: useChronicleStore.getState().revisionCounter,
  });
}

function isAuthorityCurrent(
  authority: ChatContextPreparationAuthority,
): boolean {
  return (
    useChronicleStore.getState().revisionCounter === authority.chronicleRevision
  );
}

function emptyPlan(requestId: string): ChatContextPlan {
  return createContextPlan({
    requestId,
    items: [],
    decisions: [],
    usage: {
      candidateTokens: 0,
      selectedTokens: 0,
      trimmedTokens: 0,
      budgetTokens: null,
    },
  }) as ChatContextPlan;
}

function focusedContextTab(): SceneTurnContextRequest["activeTab"] {
  const tabState = useTabStore.getState();
  const tabs =
    tabState.activeGroupIndex === 1 ? tabState.secondaryTabs : tabState.tabs;
  const activeId =
    tabState.activeGroupIndex === 1
      ? tabState.secondaryActiveTabId
      : tabState.activeTabId;
  const active = tabs.find((tab) => tab.nodeId === activeId);
  return active?.contentType === "codex" || active?.contentType === "snippet"
    ? { nodeId: active.nodeId, contentType: active.contentType }
    : null;
}

function contextSettings(): SceneTurnContextRequest["settings"] {
  const settings = useSettingsStore.getState();
  const semanticRecallEnabled = settings.getBoolean("ai.semanticRecall", true);
  const hybridRecallEnabled = settings.getBoolean("ai.hybridRecall", true);
  const electronRuntime = isElectron();
  return {
    injectBeats: settings.getBoolean("beat.injectIntoContext", true),
    chronicleEnabled: settings.getBoolean("aiPrompt.chronicle.enabled", true),
    semanticRecallEnabled,
    episodicRecallEnabled: settings.getBoolean("ai.chatRecall", true),
    hybridRecallEnabled,
    semanticRerankerMode: resolveSemanticRerankerMode({
      applyEnabled: settings.getBoolean("ai.semanticReranker", false),
      devShadowEnabled: isSemanticRerankerDevShadowEnabled(),
      semanticRecallEnabled,
      hybridRecallEnabled,
      capability: {
        language:
          typeof document === "undefined"
            ? null
            : document.documentElement.lang,
        electronRuntime,
        resourcesAvailable: electronRuntime,
      },
    }),
    customChatInstruction: settings.get("aiPrompt.custom.chat", ""),
  };
}

function mapSelection(
  input: Pick<
    ChatContextPreparationSnapshotInput,
    "includeMapBoard" | "mapBoardId"
  >,
): SceneTurnContextRequest["map"] {
  return {
    enabled: input.includeMapBoard,
    boardId: input.mapBoardId,
    activeBoardId: useMapStore.getState().activeBoardId,
  };
}

function cloneTemporalResolution(): CapturedNonSceneContext["temporalResolution"] {
  const phaseState = usePhaseStore.getState();
  return {
    sceneTimeIndex: {
      ...phaseState.sceneTimeIndex,
      readingOrder: new Map(phaseState.sceneTimeIndex.readingOrder),
      explicitStoryOrder: new Map(phaseState.sceneTimeIndex.explicitStoryOrder),
      inheritedStoryOrder: new Map(
        phaseState.sceneTimeIndex.inheritedStoryOrder,
      ),
    },
    resolutionMode: readAiPhaseModeValue(phaseState),
  };
}

/** 保存された @ の ID は場面とノートで共用する。送信先の作品の木だけで種類を決める。 */
function splitTreeMentions(
  ids: readonly string[],
  nodes: readonly TreeNodeData[],
) {
  const sceneIds: string[] = [];
  const noteIds = new Set<string>();
  if (ids.length) {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const id of new Set(ids)) {
      const node = byId.get(id);
      if (!node || node.archivedAt != null) continue;
      if (node.nodeType === "scene") sceneIds.push(id);
      if (node.nodeType === "note") noteIds.add(id);
    }
  }
  return { sceneIds, noteIds };
}

/** AI に渡さないノートの ID と、その題。題は伏線の仕掛け先の照合に使う。 */
interface HiddenNotes {
  ids: Set<string>;
  titles: Set<string>;
  savedTitles: Map<string, string>;
  unavailable: Set<string>;
  restoredNodes: Map<string, TreeNodeData>;
}

/**
 * hidden は画面と保存のどちらでも除外する。場面の「手動のみ」は書込みを待って
 * 保存一覧で決め、書込み失敗・一覧の読取失敗・行の欠落時はそのノートを外す。
 */
async function resolveHiddenNoteIds(
  input: ChatContextPreparationInput,
  screenNodes: readonly TreeNodeData[],
): Promise<HiddenNotes> {
  const notes = screenNodes.filter((node) => node.nodeType === "note");
  const result: HiddenNotes = {
    ids: new Set(),
    titles: new Set(),
    savedTitles: new Map(),
    unavailable: new Set(),
    restoredNodes: new Map(),
  };
  if (notes.length === 0) return result;
  if (input.effectiveSceneId !== null || input.mentionedSceneIds.length) {
    await Promise.all(
      notes.map(async (node) => {
        if (isNoteHiddenFromAi(node)) return;
        if (
          input.effectiveSceneId === null &&
          !input.mentionedSceneIds.includes(node.id)
        )
          return;
        try {
          await awaitPendingSceneWriteStrict(node.id);
        } catch {
          result.unavailable.add(node.id);
        }
      }),
    );
  }
  let savedById: Map<string, TreeNodeLite> | null;
  try {
    const rows = await listNodes(input.projectId);
    savedById = new Map(rows.map((row) => [row.id, row] as const));
  } catch {
    savedById = null;
  }
  for (const node of notes) {
    const saved = savedById?.get(node.id);
    const excludedOnScreen = isNoteHiddenFromAi(node);
    if (
      !excludedOnScreen &&
      !result.unavailable.has(node.id) &&
      saved?.nodeType === "note" &&
      saved.projectId === input.projectId &&
      saved.archivedAt == null &&
      !isExcludedNoteNode(saved, input)
    ) {
      result.savedTitles.set(node.id, saved.title);
      // 常時・言及の候補選びにも、古い「手動のみ」を引き継がない。
      if (
        input.effectiveSceneId !== null &&
        node.contextMode === "suppress" &&
        saved.contextMode !== "suppress"
      ) {
        result.restoredNodes.set(node.id, {
          ...node,
          contextMode: saved.contextMode,
        });
      }
      continue;
    }
    result.ids.add(node.id);
    if (
      saved?.nodeType !== "note" &&
      !excludedOnScreen &&
      (savedById ||
        node.contextMode === "always" ||
        node.id === input.effectiveSceneId ||
        input.mentionedSceneIds.includes(node.id) ||
        input.mentionedCodexIds.includes(node.id) ||
        input.inputPinnedEntryIds.includes(node.id))
    )
      result.unavailable.add(node.id);
    const title = saved ? saved.title : node.title;
    if (title) result.titles.add(title);
  }
  return result;
}

/**
 * 除外されたノートの中身を木から消す。題・要旨・意図・時期・本文・別名は空にし、
 * contextMode は hidden に固定する。木の形（親子・順序）は残す。
 */
function redactHiddenNoteNodes(
  treeNodes: readonly TreeNodeData[],
  { ids, restoredNodes }: HiddenNotes,
): TreeNodeData[] {
  if (!ids.size && !restoredNodes.size) return [...treeNodes];
  return treeNodes.map((node) =>
    ids.has(node.id)
      ? {
          ...node,
          title: "",
          synopsis: null,
          intent: null,
          storyTimeLabel: null,
          content: "",
          aliases: null,
          excludedAliases: null,
          charCount: 0,
          contextMode: "hidden",
        }
      : (restoredNodes.get(node.id) ?? node),
  );
}

function excludedSceneContext(sceneId: string): SceneContext {
  return {
    id: sceneId,
    title: "",
    synopsis: undefined,
    intent: undefined,
    content: "",
    contentJson: "",
    storyTimeLabel: null,
  };
}

interface SceneContextLoad {
  scene: SceneContext;
  excluded: boolean;
}

type ReadNote = (id: string) => Promise<TreeNode | undefined>;

type BodyNames = (
  bodies: Iterable<string>,
) => Promise<ReadonlyMap<string, string>>;

/** 今の場面の本文から自動選択するノートなど、後で確定する本文にも同じ判定を使う。 */
function createBodyNames(
  input: ChatContextPreparationInput,
  treeNodes: readonly TreeNodeData[],
  usedIds: Set<string>,
): BodyNames {
  const { projectId, effectiveSceneId, activeSceneId } = input;
  const sceneId = (effectiveSceneId ?? activeSceneId).trim() || null;
  const multipleSources =
    input.mentionedSceneIds.length > 0 ||
    (effectiveSceneId && treeNodes.some((node) => node.nodeType === "note"));
  let visible: Promise<Map<string, string>> | undefined;
  return async (bodies) => {
    const ids = mentionIdsInDocs(bodies);
    if (!ids.length) return new Map();
    visible ??= readCodexNames(db, projectId)
      .then(({ rows }) =>
        visibleMentionNames(
          multipleSources ? rows.map(({ id }) => id) : ids,
          rows,
          projectId,
          [sceneId],
        ),
      )
      .catch(() => new Map<string, string>());
    const names = await visible;
    const selected = new Map<string, string>();
    for (const id of ids) {
      const name = names.get(id);
      if (!name) continue;
      selected.set(id, name);
      usedIds.add(id);
    }
    return selected;
  };
}

/** 木の本文は作品を開いた時点の値。選んだノートだけ、保存後の行で除外も確かめ直す。 */
async function readSavedNote(
  id: string,
  input: ChatContextPreparationInput,
  current: () => boolean,
) {
  try {
    if (input.purpose === "send") {
      if (!current()) return;
      await saveDocumentsForEntity("tree", id);
      if (!current()) return;
      await flushAutoSavesForEntity("tree", id);
    }
    await awaitPendingSceneWriteStrict(id);
    if (!current()) return;
    const row = await getNode(id);
    if (
      current() &&
      row?.id === id &&
      row.projectId === input.projectId &&
      row.nodeType === "note" &&
      row.archivedAt == null &&
      !isExcludedNoteNode(row, input)
    ) {
      return row;
    }
  } catch {
    // 保存できなかった時も、最後に読めた本文には戻らない。
    return undefined;
  }
}

/**
 * 今の場面の中身を、保存の値で読む。除外のノートは中身を読まず、空の場面を返す。
 * 保存が読めない・無い時、画面で既知のノートは除外として空で返す。それ以外は
 * 従来どおり null（送信の失敗）にする。
 */
async function fetchSceneContext(
  sceneId: string,
  input: ChatContextPreparationInput,
  screenNode: TreeNodeData | undefined,
  readNote: ReadNote,
  bodyNames: BodyNames,
): Promise<SceneContextLoad | null> {
  let node: Awaited<ReturnType<typeof getNode>>;
  try {
    node =
      screenNode?.nodeType === "note"
        ? await readNote(sceneId)
        : await getNode(sceneId);
  } catch {
    node = undefined;
  }
  if (!node) {
    if (screenNode?.nodeType === "note") {
      return { scene: excludedSceneContext(sceneId), excluded: true };
    }
    return null;
  }
  if (node.projectId && node.projectId !== input.projectId) {
    throw new Error("scene context project mismatch");
  }
  if (
    isExcludedNoteNode(node, input) ||
    (screenNode && isNoteHiddenFromAi(screenNode))
  ) {
    return { scene: excludedSceneContext(sceneId), excluded: true };
  }
  let content: Awaited<ReturnType<typeof loadSceneContent>>;
  try {
    content =
      node.nodeType === "note" ? node.content : await loadSceneContent(sceneId);
  } catch {
    return null;
  }
  return {
    scene: documentBody(
      {
        id: node.id,
        title: node.title,
        synopsis: node.synopsis ?? undefined,
        intent: node.intent ?? undefined,
        contentJson: content ?? "",
        storyTimeLabel: node.storyTimeLabel ?? null,
      },
      content ?? "",
      await bodyNames([content ?? ""]),
    ),
    excluded: false,
  };
}

async function fetchRequiredProjectContext(
  projectId: string,
): Promise<ProjectContext> {
  const project = await fetchProjectContextAtom(projectId);
  if (!project) {
    throw new Error("required project context is unavailable");
  }
  return project;
}

async function assertSessionProject(
  input: ChatContextPreparationInput,
): Promise<void> {
  if (
    input.sessionId &&
    !(await chatApi.getSessionForProject(input.sessionId, input.projectId))
  ) {
    throw new Error("chat session project mismatch");
  }
}

function buildPublicWebSearchSystemPrompt(input: {
  language: string;
  commandInstruction?: string;
  useHermes: boolean;
}): string {
  const control = getAgentControlPrompts(input.language);
  const instruction = input.useHermes
    ? control.webSearchInstructionHermes
    : control.webSearchInstruction;
  const command = input.commandInstruction?.trim();
  return command ? `${command}\n\n${instruction}` : instruction;
}

async function preparePublicWebContext(
  input: ChatContextPreparationInput,
  authority: ChatContextPreparationAuthority,
): Promise<PreparedChatContext> {
  await ensureTokenizer();
  await assertSessionProject(input);
  const project = await fetchRequiredProjectContext(input.projectId);
  const prompt = buildPublicWebSearchSystemPrompt({
    language: project.language ?? "ja",
    commandInstruction: input.commandInstruction,
    useHermes: input.mode === "agent" && input.route?.toolProtocol === "hermes",
  });
  return {
    privacy: "public-web",
    prompt,
    totalTokens: countTokens(prompt),
    layers: [],
    contextPlan: emptyPlan(input.requestId),
    detectedEntries: [],
    alwaysEntries: [],
    fullyInjectedIds: [],
    stableContextIds: [],
    recalledMessages: [],
    scopeAnchor: null,
    projectOutline: undefined,
    chapterOutlines: [],
    authority,
  };
}

function preparedSceneResult(
  result: Awaited<ReturnType<typeof planChatContext>>,
  authority: ChatContextPreparationAuthority,
): PreparedChatContext {
  return {
    privacy: "private",
    prompt: result.prompt,
    totalTokens: result.totalTokens,
    layers: result.layers,
    contextPlan: result.contextPlan,
    cacheSegments: result.cacheSegments,
    volatileTail: result.volatileTail,
    detectedEntries: result.detectedEntries,
    alwaysEntries: result.alwaysEntries,
    fullyInjectedIds: result.fullyInjectedIds,
    stableContextIds: result.stableCodexIds,
    recalledMessages: result.recalledMessages,
    scopeAnchor: null,
    projectOutline: result.projectOutline,
    chapterOutlines: result.chapterOutlines,
    authority,
  };
}

function preparedNonSceneResult(
  result: Awaited<ReturnType<typeof planNonSceneChatContext>>,
  authority: ChatContextPreparationAuthority,
): PreparedChatContext {
  return {
    privacy: "private",
    prompt: result.prompt,
    totalTokens: result.totalTokens,
    layers: result.layers,
    contextPlan: result.contextPlan,
    cacheSegments: result.cacheSegments,
    volatileTail: result.volatileTail,
    detectedEntries: result.detectedEntries,
    alwaysEntries: result.alwaysEntries,
    fullyInjectedIds: result.fullyInjectedIds,
    stableContextIds: result.stableContextIds,
    recalledMessages: [],
    scopeAnchor: result.scopeAnchor,
    projectOutline: result.projectOutline,
    chapterOutlines: result.chapterOutlines,
    authority,
  };
}

/** 言及・常時の重複と会話ごとの除外を解決した後、予算を計算する前に本文を入れる。 */
async function fillSelectedNoteBodies(
  context: { promptInput: BuildSystemPromptInput; stableCodexIds?: string[] },
  request: SceneTurnContextRequest | NonSceneTurnContextRequest,
  mentioned: ReadonlySet<string>,
  readNote: ReadNote,
  hidden: HiddenNotes,
  bodyNames: BodyNames,
) {
  const { promptInput } = context;
  const { unavailable } = hidden;
  const scene = "sceneId" in request ? request.sourceSnapshot.scene : null;
  const automatic = new Map(
    promptInput.noteEntries?.map((note) => [note.id, note]),
  );
  const ids = new Set([...automatic.keys(), ...mentioned]);
  if (!ids.size && !unavailable.size) return;
  const always = new Set(promptInput.alwaysNoteIds);
  const notes = await Promise.all(
    [...ids].map(async (id) => {
      if (hidden.ids.has(id)) return;
      const note = automatic.get(id);
      if (note && id === scene?.id && !mentioned.has(id)) {
        return { note, content: scene.content };
      }
      const row = await readNote(id);
      if (!row) {
        unavailable.add(id);
        return;
      }
      if (note && !mentioned.has(id)) return { row, note };
      if (row.contextMode === "always") always.add(id);
      else always.delete(id);
      return { row };
    }),
  );
  const names = await bodyNames(
    notes.flatMap((item) => (item?.row ? [item.row.content] : [])),
  );
  promptInput.noteEntries = notes
    .filter((item) => item !== undefined)
    .map(({ note, row, content }) => {
      if (!row) {
        const current = { ...note, content };
        copyBodySource(promptInput.scene, current);
        return current;
      }
      return note
        ? documentBody(note, row.content, names)
        : noteContext(row, names);
    });
  promptInput.alwaysNoteIds = [...always];
  if (context.stableCodexIds) {
    context.stableCodexIds = context.stableCodexIds.filter(
      (id) => !unavailable.has(id),
    );
    for (const note of promptInput.noteEntries) {
      if (!automatic.has(note.id)) context.stableCodexIds.push(note.id);
    }
  }
  const excluded = new Set(request.excludedAutoEntryIds);
  for (const id of unavailable) {
    if (id !== scene?.id && excluded.has(id)) continue;
    (promptInput.contextDecisions ??= []).push({
      key: `note:${id}`,
      status: "unavailable",
      reason: "missing-source",
      tokensBefore: 0,
      tokensAfter: 0,
    });
  }
}

/** 先に選んだ要約がある時は、それを使って読み直さない。 */
const chosenSummaries = (input: ChatContextPreparationInput) => {
  const summaries = input.omitUnboundedConversationContext
    ? []
    : input.conversationSummaries;
  return summaries && { listSummaries: async () => [...summaries] };
};

async function prepareCapturedScene(
  input: ChatContextPreparationInput,
  captured: CapturedSceneContext,
  authority: ChatContextPreparationAuthority,
  renderPrompt: typeof buildSystemPrompt,
  exposure?: TrackedInjection,
): Promise<PreparedChatContext> {
  const sceneId = input.effectiveSceneId;
  if (!sceneId) throw new Error("scene context authority mismatch");
  await assertSessionProject(input);
  const screenNodes = captured.source.treeNodes;
  const bodyMentionIds = new Set<string>();
  const bodyNames = createBodyNames(input, screenNodes, bodyMentionIds);
  const screenNode = screenNodes.find((node) => node.id === sceneId);
  const { sceneIds, noteIds } = splitTreeMentions(
    input.mentionedSceneIds,
    screenNodes,
  );
  const currentNoteMentioned = noteIds.has(sceneId);
  const visibility = resolveHiddenNoteIds(input, screenNodes);
  const readNote = async (id: string) => {
    if ((await visibility).ids.has(id)) return;
    return readSavedNote(id, input, captured.source.noteScopeCurrent);
  };
  const [hiddenNotes, sceneLoad, project] = await Promise.all([
    visibility,
    currentNoteMentioned
      ? { scene: excludedSceneContext(sceneId), excluded: false }
      : fetchSceneContext(sceneId, input, screenNode, readNote, bodyNames),
    fetchRequiredProjectContext(input.projectId),
  ]);
  const { ids: hiddenNoteIds, titles: hiddenNoteTitles } = hiddenNotes;
  if (!sceneLoad) throw new Error("required scene context is unavailable");
  if (
    sceneLoad.excluded &&
    screenNode?.nodeType === "note" &&
    !hiddenNoteIds.has(sceneId)
  ) {
    hiddenNoteIds.add(sceneId);
    hiddenNoteTitles.add(screenNode.title);
    hiddenNotes.unavailable.add(sceneId);
  }
  const sceneExcluded =
    currentNoteMentioned || sceneLoad.excluded || hiddenNoteIds.has(sceneId);
  const scene = sceneExcluded ? excludedSceneContext(sceneId) : sceneLoad.scene;
  const sourceDeps = createProductionSceneSourceDeps({
    bodyNames,
    projectId: captured.source.projectId,
    sceneId,
    excludedSceneId: sceneExcluded ? sceneId : null,
    treeNodes: redactHiddenNoteNodes(screenNodes, hiddenNotes),
    temporalResolution: captured.source.temporalResolution,
    plotThreads: captured.source.plotThreads,
    hiddenNoteIds,
    hiddenNoteTitles,
    unplacedBeats: sceneExcluded ? [] : captured.source.unplacedBeats,
  });

  const outgoing = input.outgoingUserMessage.trim();
  const latestUser = [...input.messages]
    .reverse()
    .find((message) => message.role === "user" && !message.isSummarized)
    ?.content.trim();
  const recallSeed =
    outgoing ||
    (input.allowSceneRecallSeedFallback
      ? latestUser || scene.content.slice(-SEMANTIC_RECALL_SEED_BODY_TAIL_CHARS)
      : "");
  const request = createSceneTurnContextRequest({
    requestId: input.requestId,
    purpose: input.purpose,
    projectId: input.projectId,
    ...(input.workspaceIdentity
      ? { workspaceIdentity: { ...input.workspaceIdentity } }
      : {}),
    sessionId: input.sessionId,
    sceneId,
    mode: input.mode,
    route: input.route,
    budget: input.budget,
    messages: input.messages,
    outgoingUserMessage: recallSeed,
    commandInstruction: input.commandInstruction,
    mentionedSceneIds: sceneIds,
    mentionedCodexIds: input.mentionedCodexIds,
    inputPinnedEntryIds: input.inputPinnedEntryIds,
    excludedAutoEntryIds: input.excludedAutoEntryIds,
    sessionStableCodexIds: input.sessionStableCodexIds,
    sessionStableContextInitialized: input.sessionStableContextInitialized,
    includeBodies: input.includeBodies,
    map: captured.request.map,
    activeTab: captured.request.activeTab,
    settings: captured.request.settings,
    trackRecallPromote: input.trackRecallPromote,
    sourceSnapshot: { scene, project },
  });
  let sendSources: PreparedChatContext["sendSources"];
  const result = await prepareTurn(
    request,
    {
      scene: createDefaultContextPlannerDeps({
        renderPrompt(args) {
          const rendered = renderPrompt(args);
          if (input.purpose === "send")
            sendSources = chatSendSources(
              request,
              screenNodes,
              noteIds,
              hiddenNotes.savedTitles,
              captured.source.noteScopeCurrent,
              args,
              renderPrompt,
              rendered.contextPlan,
            );
          return rendered;
        },
        collectRequiredSceneContext: (sourceRequest) =>
          collectSceneContext(
            sourceRequest,
            {
              ...sourceDeps,
              ...(input.omitUnboundedConversationContext && {
                fetchChatRecall: async () => [],
              }),
              ...chosenSummaries(input),
              completeSceneBodies: async (context) => {
                // 開いているノートを選んだ場合も、見出し・本文は L4 のノートだけに置く。
                if (currentNoteMentioned)
                  context.promptInput.scene = excludedSceneContext("");
                // request の不変コピーには送信用の出所を含めない。
                copyBodySource(scene, context.promptInput.scene);
                await fillSelectedNoteBodies(
                  context,
                  sourceRequest,
                  noteIds,
                  readNote,
                  hiddenNotes,
                  bodyNames,
                );
                return bodyMentionIds;
              },
            },
            AGENT_RUN_NOTIFY_ENABLED ? exposure?.evidence : undefined,
          ),
      }),
    },
    {
      planScene: planChatContext,
      planNonScene: planNonSceneChatContext,
    },
  );
  return bindChatSendSources(
    preparedSceneResult(result, authority),
    sendSources,
  );
}

async function prepareCapturedNonScene(
  input: ChatContextPreparationInput,
  captured: CapturedNonSceneContext,
  authority: ChatContextPreparationAuthority,
  renderPrompt: typeof buildSystemPrompt,
  exposure?: TrackedInjection,
): Promise<PreparedChatContext> {
  await assertSessionProject(input);
  const { treeNodes } = captured.sourceSnapshot;
  const bodyMentionIds = new Set<string>();
  const bodyNames = createBodyNames(input, treeNodes, bodyMentionIds);
  const { sceneIds, noteIds } = splitTreeMentions(
    input.mentionedSceneIds,
    treeNodes,
  );
  const hiddenNotes = await resolveHiddenNoteIds(input, treeNodes);
  const request = createNonSceneTurnContextRequest({
    requestId: input.requestId,
    purpose: input.purpose,
    projectId: input.projectId,
    sessionId: input.sessionId,
    mode: input.mode,
    route: input.route,
    budget: input.budget,
    messages: input.messages,
    outgoingUserMessage: input.outgoingUserMessage,
    commandInstruction: input.commandInstruction,
    mentionedSceneIds: sceneIds,
    mentionedCodexIds: input.mentionedCodexIds,
    inputPinnedEntryIds: input.inputPinnedEntryIds,
    excludedAutoEntryIds: input.excludedAutoEntryIds,
    sessionStableCodexIds: input.sessionStableCodexIds,
    sessionStableContextInitialized: input.sessionStableContextInitialized,
    includeBodies: input.includeBodies,
    map: captured.map,
    activeTab: captured.activeTab,
    settings: captured.settings,
    trackRecallPromote: input.trackRecallPromote,
    scope: captured.scope,
    containerScope: input.chatScope,
    scopeAnchorId: input.scopeAnchorId,
    activeSceneId: input.activeSceneId,
    activeProjectId: input.activeProjectId,
    agentToolsAvailable: input.agentToolsAvailable,
    sourceSnapshot: {
      ...captured.sourceSnapshot,
      treeNodes: redactHiddenNoteNodes(
        captured.sourceSnapshot.treeNodes,
        hiddenNotes,
      ),
    },
  });
  let sendSources: PreparedChatContext["sendSources"];
  const result = await prepareTurn(
    request,
    {
      nonScene: {
        ensureTokenizer,
        renderPrompt(args) {
          const rendered = renderPrompt(args);
          if (input.purpose === "send")
            sendSources = chatSendSources(
              request,
              treeNodes,
              noteIds,
              hiddenNotes.savedTitles,
              captured.noteScopeCurrent,
              args,
              renderPrompt,
              rendered.contextPlan,
            );
          return rendered;
        },
        source: createProductionNonSceneSourceDeps(
          request,
          captured.temporalResolution,
          bodyNames,
          AGENT_RUN_NOTIFY_ENABLED ? exposure?.evidence : undefined,
        ),
        collectContext: (sourceRequest, deps) =>
          collectNonSceneContext(sourceRequest, {
            ...deps,
            ...chosenSummaries(input),
            async completeSceneBodies(context) {
              if (noteIds.size) {
                await fillSelectedNoteBodies(
                  context,
                  sourceRequest,
                  noteIds,
                  (id) => readSavedNote(id, input, captured.noteScopeCurrent),
                  hiddenNotes,
                  bodyNames,
                );
              }
              return bodyMentionIds;
            },
          }),
      },
    },
    {
      planScene: planChatContext,
      planNonScene: planNonSceneChatContext,
    },
  );
  return bindChatSendSources(
    preparedNonSceneResult(result, authority),
    sendSources,
  );
}

async function loadMentionedScenes(
  ids: readonly string[],
  currentSceneId: string | null,
  treeNodes: readonly TreeNodeData[],
  bodyNames: BodyNames,
): Promise<Array<{ id: string; title: string; content: string }>> {
  if (ids.length === 0) return [];
  const nodesById = new Map(treeNodes.map((node) => [node.id, node]));
  const candidates: Array<{ id: string; title: string }> = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (currentSceneId && id === currentSceneId) continue;
    const node = nodesById.get(id);
    if (!node || node.nodeType !== "scene") continue;
    candidates.push({ id, title: node.title });
  }
  const contents = await loadSceneContents(
    candidates.map((candidate) => candidate.id),
  ).catch(() => new Map<string, string>());
  const names = await bodyNames(contents.values());
  return candidates.flatMap((candidate) => {
    const scene = documentBody(
      candidate,
      contents.get(candidate.id) ?? "",
      names,
    );
    return scene.content ? [scene] : [];
  });
}

type AggregatedPrefacePolicy = "folder" | "project";

function buildChildrenByParentIndex(
  nodes: TreeNodeData[],
): Map<string | null, TreeNodeData[]> {
  const childrenByParent = new Map<string | null, TreeNodeData[]>();
  for (const node of nodes) {
    const children = childrenByParent.get(node.parentId) ?? [];
    children.push(node);
    childrenByParent.set(node.parentId, children);
  }
  for (const children of childrenByParent.values()) {
    children.sort((left, right) => cmpKeys(left.sortOrder, right.sortOrder));
  }
  return childrenByParent;
}

function formatAggregatedFolderSection(folder: TreeNodeData): string {
  const header = `=== ${folder.title} ===`;
  const outline = folder.synopsis?.trim();
  return outline
    ? `${header}\nOutline: ${outline}`
    : `${header}\n(outline 未記入)`;
}

function formatAggregatedSceneSynopsis(
  scene: TreeNodeData,
  activeSceneId: string | null,
  beatSection?: string,
): string {
  const synopsis = scene.synopsis?.trim();
  const header = `--- ${scene.title}${
    scene.id === activeSceneId ? " [current edit]" : ""
  } ---`;
  const base = synopsis
    ? `${header}\nSynopsis: ${synopsis}`
    : `${header}\n(synopsis 未記入)`;
  const beats = beatSection?.trim();
  return beats ? `${base}\n${beats}` : base;
}

type SceneBody = { content: string };

function formatAggregatedSceneWithBody(
  scene: TreeNodeData,
  body: SceneBody | undefined,
  activeSceneId: string | null,
): SceneBody {
  const header = `--- ${scene.title}${
    scene.id === activeSceneId ? " [current edit]" : ""
  } ---`;
  const synopsis = scene.synopsis?.trim();
  const synopsisLine = synopsis ? `Synopsis: ${synopsis}\n\n` : "";
  return joinBodies([
    `${header}\n${synopsisLine}`,
    body ? trimmedBody(body) : "",
  ]);
}

function formatTopLevelScenesSection(
  scenes: TreeNodeData[],
  activeSceneId: string | null,
): string {
  return `=== (top level) ===\n${scenes
    .map(
      (scene) =>
        `- ${scene.title}${
          scene.id === activeSceneId ? " [current edit]" : ""
        }`,
    )
    .join("\n")}`;
}

function appendProjectGroupedParts(
  parentId: string | null,
  childrenByParent: Map<string | null, TreeNodeData[]>,
  guard: Set<string>,
  parts: (string | SceneBody)[],
  mode: "tier1" | "tier2" | "foldersOnly",
  activeSceneId: string | null,
  bodyBySceneId: Map<string, SceneBody>,
  beatSectionBySceneId: Map<string, string>,
): void {
  const children = childrenByParent.get(parentId) ?? [];
  if (parentId === null && mode === "foldersOnly") {
    const topLevelScenes = children.filter((node) => node.nodeType === "scene");
    if (topLevelScenes.length > 0) {
      parts.push(formatTopLevelScenesSection(topLevelScenes, activeSceneId));
    }
  }

  for (const node of children) {
    if (node.nodeType === "scene") {
      if (mode === "foldersOnly") continue;
      parts.push(
        mode === "tier1"
          ? formatAggregatedSceneWithBody(
              node,
              bodyBySceneId.get(node.id),
              activeSceneId,
            )
          : formatAggregatedSceneSynopsis(
              node,
              activeSceneId,
              beatSectionBySceneId.get(node.id),
            ),
      );
      continue;
    }
    if (node.nodeType !== "folder" || guard.has(node.id)) continue;
    guard.add(node.id);
    parts.push(formatAggregatedFolderSection(node));
    appendProjectGroupedParts(
      node.id,
      childrenByParent,
      guard,
      parts,
      mode,
      activeSceneId,
      bodyBySceneId,
      beatSectionBySceneId,
    );
  }
}

async function buildAggregatedScene(input: {
  bodyNames: BodyNames;
  projectId: string;
  anchorId: string;
  anchorTitle: string;
  descendants: TreeNodeData[];
  includeBodies: boolean;
  activeSceneId: string | null;
  prefacePolicy: AggregatedPrefacePolicy;
  allEntries: CodexContextEntry[];
  detectableEntries?: CodexContextEntry[];
  allNodes?: TreeNodeData[];
  injectBeats: boolean;
  agentMode: boolean;
  exposure?: InjectionExposureEvidence;
}): Promise<{
  aggregatedScene: { id: string; title: string; content: string };
  aggregatedDetected: CodexContextEntry[];
} | null> {
  const {
    anchorId,
    anchorTitle,
    descendants,
    includeBodies,
    activeSceneId,
    prefacePolicy,
    allEntries,
    detectableEntries,
    allNodes,
    injectBeats,
    agentMode,
  } = input;
  const isProjectGrouped = prefacePolicy === "project" && !!allNodes?.length;
  const hasScenes = descendants.length > 0;
  if (!hasScenes && !isProjectGrouped) return null;

  const totalChars = descendants.reduce(
    (sum, scene) => sum + (scene.charCount ?? 0),
    0,
  );
  const agentPullProject = agentMode && isProjectGrouped;
  const canTier1 =
    hasScenes &&
    includeBodies &&
    descendants.length <= 30 &&
    totalChars <= 100_000;
  const canTier2 = hasScenes && descendants.length <= 200 && !agentPullProject;
  const tier1Preface =
    prefacePolicy === "folder"
      ? `[この章「${anchorTitle}」配下のシーンを reading order (sortOrder) で集約しています。各シーンは「--- {タイトル} ---」区切りで列挙され、Synopsis 行があるシーンはその要約、[current edit] マーカー付きが現在編集中のシーンです]`
      : `[このプロジェクト「${anchorTitle}」の全シーンをフォルダ階層（=== フォルダ名 ===）ごとに集約しています。フォルダ見出しの Outline は各フォルダの synopsis、配下シーンは「--- {タイトル} ---」区切りで reading order に並び、[current edit] マーカー付きが現在編集中のシーンです]`;
  const tier2BodyNote = includeBodies
    ? "シーン数または総文字数が本文集約の上限を超えたため、本文は注入されていません"
    : "eco モード: 本文は注入されていません";
  const tier2Preface =
    prefacePolicy === "folder"
      ? `[この章「${anchorTitle}」配下のシーンを synopsis 単位で集約しています（${tier2BodyNote}）。各シーンは「--- {タイトル} ---」区切りで reading order に並んでおり、[current edit] マーカー付きが現在編集中のシーンです]`
      : `[このプロジェクト「${anchorTitle}」の全シーンをフォルダ階層（=== フォルダ名 ===）ごとに synopsis 単位で集約しています（${tier2BodyNote}）。フォルダ見出しの Outline は各フォルダの synopsis、配下シーンは「--- {タイトル} ---」区切りです]`;
  const tier3ProjectPreface = agentPullProject
    ? `[このプロジェクト「${anchorTitle}」のフォルダ階層 Outline（=== フォルダ名 ===）のみを事前注入しています。個別シーンの synopsis / 本文はトークン節約のため事前注入していません。必要に応じて get_chapter_summaries（全シーンのあらすじ一覧）、list_chapters（章・シーン構成）、search_scenes（本文横断検索）、get_scene（個別シーンの本文）で取得してください]`
    : descendants.length === 0
      ? `[このプロジェクト「${anchorTitle}」のフォルダ階層の Outline（=== フォルダ名 ===）を注入しています。シーンはまだ作成されていません]`
      : `[このプロジェクト「${anchorTitle}」はシーン数が多いため、フォルダ階層の Outline のみを注入しています（=== フォルダ名 ===）。個別シーンの synopsis / 本文は省略されています]`;

  const detectFromJoined = async (
    joined: string,
  ): Promise<CodexContextEntry[]> => {
    try {
      const detectable = (detectableEntries ?? allEntries).filter(
        (entry) =>
          entry.contextMode !== "hidden" && entry.contextMode !== "suppress",
      );
      const matched = await findMentionedEntriesAsync(joined, detectable);
      const matchedIds = new Set(matched.map((entry) => entry.id));
      return detectable.filter((entry) => matchedIds.has(entry.id));
    } catch {
      return [];
    }
  };

  const buildProjectParts = (
    mode: "tier1" | "tier2" | "foldersOnly",
    bodyBySceneId: Map<string, SceneBody>,
    beatSectionBySceneId: Map<string, string>,
  ) => {
    const parts: (string | SceneBody)[] = [];
    appendProjectGroupedParts(
      null,
      buildChildrenByParentIndex(allNodes!),
      new Set(),
      parts,
      mode,
      activeSceneId,
      bodyBySceneId,
      beatSectionBySceneId,
    );
    return parts;
  };

  if (canTier1) {
    const rawBodies = await loadSceneContents(
      descendants.map((scene) => scene.id),
    ).catch((cause) => {
      debugLog.warn(
        "ChatContextPreparation",
        "loadSceneContents failed in aggregate",
        errorDetail(cause),
      );
      return new Map<string, string>();
    });
    const names = await input.bodyNames(rawBodies.values());
    const bodyBySceneId = new Map(
      descendants.map((scene) => [
        scene.id,
        documentBody({}, rawBodies.get(scene.id) ?? "", names),
      ]),
    );
    const parts = isProjectGrouped
      ? buildProjectParts("tier1", bodyBySceneId, new Map())
      : descendants.map((scene) =>
          formatAggregatedSceneWithBody(
            scene,
            bodyBySceneId.get(scene.id),
            activeSceneId,
          ),
        );
    if (parts.length === 0) return null;
    const joined = joinBodies([tier1Preface, ...parts], "\n\n");
    const aggregatedScene = {
      id: anchorId,
      title: anchorTitle,
      content: joined.content,
    };
    copyBodySource(joined, aggregatedScene);
    return {
      aggregatedScene,
      aggregatedDetected: await detectFromJoined(joined.content),
    };
  }

  if (canTier2) {
    const beatSectionBySceneId = new Map<string, string>();
    if (injectBeats && descendants.length > 0) {
      const loaded = await loadScenesFull(
        descendants.map((scene) => scene.id),
      ).catch(
        () => new Map<string, { content: string; unplacedBeatsDoc: string }>(),
      );
      const resolveCharacterName = (id: string): string | null => {
        const name = allEntries.find((entry) => entry.id === id)?.name ?? null;
        if (AGENT_RUN_NOTIFY_ENABLED && name && input.exposure) {
          input.exposure.aggregateBeatHasPov = true;
        }
        return name;
      };
      for (const scene of descendants) {
        const { content, unplacedBeatsDoc } = loaded.get(scene.id) ?? {
          content: "",
          unplacedBeatsDoc: "[]",
        };
        const sceneDocument: unknown = (() => {
          try {
            return content ? JSON.parse(content) : null;
          } catch {
            return null;
          }
        })();
        let unplacedBeats: UnplacedBeat[] = [];
        try {
          const parsed: unknown = JSON.parse(unplacedBeatsDoc);
          if (Array.isArray(parsed)) {
            unplacedBeats = parsed as UnplacedBeat[];
          }
        } catch {
          unplacedBeats = [];
        }
        const pendingSource = {
          sceneDocJson: sceneDocument,
          unplacedBeats,
          currentBeatId: null,
          scenePovCharacterId: scene.povCharacterId ?? null,
        };
        const mentionNames = await visiblePendingBeatNames(
          pendingSource,
          allEntries,
          { projectId: input.projectId, sceneId: scene.id },
        );
        const section = buildPendingBeatsSection({
          ...pendingSource,
          resolveCharacterName,
          resolveMentionName: (id) => mentionNames.get(id) ?? null,
        });
        if (section) beatSectionBySceneId.set(scene.id, section);
      }
    }
    const parts = isProjectGrouped
      ? buildProjectParts("tier2", new Map(), beatSectionBySceneId)
      : descendants.map((scene) =>
          formatAggregatedSceneSynopsis(
            scene,
            activeSceneId,
            beatSectionBySceneId.get(scene.id),
          ),
        );
    if (parts.length === 0) return null;
    const joined = `${tier2Preface}\n\n${parts.join("\n\n")}`;
    return {
      aggregatedScene: { id: anchorId, title: anchorTitle, content: joined },
      aggregatedDetected: await detectFromJoined(joined),
    };
  }

  if (!isProjectGrouped) return null;
  const parts = buildProjectParts("foldersOnly", new Map(), new Map());
  if (parts.length === 0) return null;
  const joined = `${tier3ProjectPreface}\n\n${parts.join("\n\n")}`;
  return {
    aggregatedScene: { id: anchorId, title: anchorTitle, content: joined },
    aggregatedDetected: await detectFromJoined(joined),
  };
}

export async function loadMapBoardMarkdown(
  eligibleEntries: readonly Pick<CodexContextEntry, "id" | "name">[],
  selection: SceneTurnContextRequest["map"] & {
    projectId: string;
    treeNodes: readonly Pick<TreeNodeData, "id" | "title" | "contextMode">[];
    effectiveIndexEntries: readonly Pick<
      CodexContextEntry,
      "id" | "name" | "aliases" | "parentId"
    >[];
    excludedAutoIds: ReadonlySet<string>;
  },
  exposure?: InjectionExposureEvidence,
): Promise<string | undefined> {
  if (!selection.enabled) return undefined;
  const boardId = selection.boardId ?? selection.activeBoardId;
  if (!boardId) return undefined;
  try {
    const [board, stickies, edges, frames, positions, aiBranches] =
      await Promise.all([
        getMapBoard(boardId),
        listMapStickies(boardId),
        listMapUserEdges(boardId),
        listMapFrames(boardId),
        listMapNodePositions(boardId),
        listMapAiBranches(boardId),
      ]);
    if (!board || board.projectId !== selection.projectId) return undefined;

    const endpointIds = new Set(
      edges.flatMap((edge) => [edge.fromPositionId, edge.toPositionId]),
    );
    const treeEndpointIds = new Set<string>();
    for (const pos of positions) {
      if (
        (pos.nodeRefType === "scene" || pos.nodeRefType === "note") &&
        pos.treeNodeId &&
        endpointIds.has(pos.id)
      ) {
        treeEndpointIds.add(pos.treeNodeId);
      }
    }
    const treeTitles = new Map<string, string>();
    if (treeEndpointIds.size > 0) {
      const canReference = (node: Pick<TreeNodeData, "contextMode">) =>
        canExposeResolvedCodexIdentity(
          node.contextMode ?? "mentioned",
          "map-reference",
        );
      const allowedAtCapture = new Set<string>();
      for (const node of selection.treeNodes) {
        if (
          treeEndpointIds.has(node.id) &&
          !selection.excludedAutoIds.has(node.id) &&
          canReference(node)
        ) {
          allowedAtCapture.add(node.id);
        }
      }
      const savedNodes = await listNodes(selection.projectId).catch(() => []);
      for (const node of savedNodes) {
        if (
          node.projectId === selection.projectId &&
          allowedAtCapture.has(node.id) &&
          canReference(node)
        ) {
          treeTitles.set(node.id, node.title);
        }
      }
    }
    const codexById = new Map(
      eligibleEntries.map((entry) => [entry.id, entry] as const),
    );
    const aiBranchById = new Map(
      aiBranches.map((branch) => [branch.id, branch] as const),
    );
    const snippetCache = new Map<string, string>();
    const fillSnippetTitle = (id: string): string | null => {
      const cached = snippetCache.get(id);
      if (cached !== undefined) return cached;
      getSnippet(selection.projectId, id)
        .then((snippet) => {
          if (snippet) snippetCache.set(id, snippet.title);
        })
        .catch(() => {});
      return null;
    };
    const resolveLabel = (
      position: (typeof positions)[number],
    ): ResolvedLabel | null => {
      if (position.nodeRefType === "scene" || position.nodeRefType === "note") {
        if (!position.treeNodeId) return null;
        const title = treeTitles.get(position.treeNodeId);
        if (title === undefined) return null;
        return { kind: position.nodeRefType, title: title || "(untitled)" };
      }
      if (position.nodeRefType === "codex") {
        if (!position.codexEntryId) return null;
        const entry = codexById.get(position.codexEntryId);
        if (!entry) return null;
        return { kind: "codex", title: entry.name || "(untitled)" };
      }
      if (position.nodeRefType === "snippet") {
        if (!position.snippetId) return null;
        const title = fillSnippetTitle(position.snippetId);
        return {
          kind: "snippet",
          title: title ?? "(snippet)",
        };
      }
      if (position.nodeRefType === "ai_branch") {
        if (!position.aiBranchId) return null;
        const branch = aiBranchById.get(position.aiBranchId);
        if (!branch) return null;
        return {
          kind: "ai_branch",
          title: branch.prompt.trim().slice(0, 40) || "(AI branch)",
        };
      }
      return null;
    };

    return buildMapContextMarkdown({
      boardTitle: board.title,
      stickies,
      edges,
      frames,
      positions,
      resolveLabel,
      frameCodex: {
        entries: selection.effectiveIndexEntries,
        eligibleById: codexById,
      },
      ...(AGENT_RUN_NOTIFY_ENABLED && exposure
        ? {
            onCodexEdge: () => {
              exposure.mapHasCodex = true;
            },
          }
        : {}),
    });
  } catch {
    return undefined;
  }
}

export async function buildChronicleSnapshotTextForScene(
  projectId: string,
  sceneId: string,
  treeNodes: readonly TreeNodeData[],
  language: string,
  codexNames: Map<string, string>,
  sceneCodexIds: string[],
  mentionedCodexIds: string[],
  enabled: boolean,
  exposure?: InjectionExposureEvidence,
): Promise<string | undefined> {
  if (!enabled) return undefined;
  const events = await listEvents(projectId);
  if (
    events.length === 0 &&
    !treeNodes.some((node) => node.chronicleStartTime != null)
  )
    return undefined;

  const [participants, sceneEvents, calendarRow, relations] = await Promise.all(
    [
      listEventParticipantsForProject(projectId),
      listSceneEventsForProject(projectId),
      getProjectCalendar(projectId),
      listEventRelations(projectId),
    ],
  );
  const readingOrder = computeGlobalSceneOrder([...treeNodes]);
  const args = {
    sceneId,
    events,
    participants,
    relations,
    sceneEvents,
    calendar: calendarRow ? calendarFromRow(calendarRow) : null,
    readingOrder,
    revealSceneView: {
      nodes: treeNodes,
      currentSceneId: sceneId,
      readingOrder,
    },
    codexNames,
    sceneCodexIds,
    mentionedCodexIds,
    nodes: treeNodes,
    lang: language,
  };
  const entryIds = collectChronicleCandidateCodexIds(args);
  let hidden = new Set<string>();
  if (entryIds.length > 0) {
    try {
      hidden = await listCodexIdsHiddenFromAi({
        entryIds,
        projectId,
        sceneId,
      });
    } catch (cause) {
      debugLog.warn(
        "ChatContextPreparation",
        "Chronicle snapshot skipped because hidden Codex resolution failed",
        errorDetail(cause),
      );
      return undefined;
    }
  }
  const visible = dropHiddenCodexFromChronicleInput(args, hidden);
  if (AGENT_RUN_NOTIFY_ENABLED && exposure) {
    // 人物選定で落ちる候補も含めて、Codex が出た可能性を残す。
    exposure.chronicleHasCodex = Boolean(
      visible.sceneCodexIds?.length ||
      visible.mentionedCodexIds?.length ||
      visible.participants.length ||
      visible.events.some((event) => event.primaryCodexId),
    );
  }
  return assembleChronicleSnapshotText(visible);
}

/**
 * 場面の結びを、送る前に採る（同期）。マーカーは node の ID を残し、題は送る
 * 時に木から引く。除外のノートのマーカーは、送る時に落とす。
 */
interface PlotThreadCapture {
  unnamed: string;
  threads: Array<{
    threadName: string;
    currentPhases: string[];
    markers: Array<{ nodeId: string; phaseLabel: string }>;
  }>;
}

function capturePlotThreadMemberships(
  sceneId: string,
): PlotThreadCapture | undefined {
  const plotState = usePlotThreadStore.getState();
  const memberships = computeSceneThreadContext(plotState.links, sceneId);
  if (memberships.length === 0) return undefined;

  const threadById = new Map(
    plotState.threads.map((thread) => [thread.id, thread] as const),
  );
  const phaseLabel = (phase: PlotPhaseType) =>
    i18next.t(`plotThread.phaseType.${phase}`);
  const phaseRank = (phase: PlotPhaseType) =>
    (PLOT_PHASE_TYPES as readonly string[]).indexOf(phase);
  const unnamed = i18next.t("plotThread.unnamed", "（無名）");

  return {
    unnamed,
    threads: [...memberships]
      .sort((left, right) =>
        cmpKeys(
          threadById.get(left.threadId)?.sortOrder ?? "",
          threadById.get(right.threadId)?.sortOrder ?? "",
        ),
      )
      .map((membership) => ({
        threadName:
          threadById.get(membership.threadId)?.name?.trim() || unnamed,
        currentPhases: membership.currentPhases.map(phaseLabel),
        markers: [...membership.others]
          .sort(
            (left, right) =>
              phaseRank(left.phaseType) - phaseRank(right.phaseType),
          )
          .map((other) => ({
            nodeId: other.nodeId,
            phaseLabel: phaseLabel(other.phaseType),
          })),
      })),
  };
}

function buildPlotThreadScenes(
  capture: PlotThreadCapture | undefined,
  treeNodes: readonly TreeNodeData[],
  hiddenNoteIds: ReadonlySet<string>,
): BuildSystemPromptInput["plotThreadScenes"] {
  if (!capture) return undefined;
  const titleById = new Map(
    treeNodes.map((node) => [node.id, node.title] as const),
  );
  return capture.threads.map((thread) => ({
    threadName: thread.threadName,
    currentPhases: thread.currentPhases,
    markers: thread.markers
      .filter((marker) => !hiddenNoteIds.has(marker.nodeId))
      .slice(0, PLOT_THREAD_MAX_MARKERS)
      .map((marker) => ({
        nodeId: marker.nodeId,
        title: titleById.get(marker.nodeId) ?? capture.unnamed,
        phaseLabel: marker.phaseLabel,
      })),
  }));
}

/** 除外のノートの題が、今の場面の伏線の仕掛け先として出ないようにする。 */
function withoutHiddenSetupTitles(
  foreshadow: SceneForeshadowContext,
  hiddenTitles: ReadonlySet<string>,
): SceneForeshadowContext {
  if (hiddenTitles.size === 0) return foreshadow;
  return {
    ...foreshadow,
    payoffs: foreshadow.payoffs.map((payoff) =>
      payoff.setupSceneTitle && hiddenTitles.has(payoff.setupSceneTitle)
        ? { ...payoff, setupSceneTitle: null }
        : payoff,
    ),
  };
}

function captureTreeNodes(
  projectId: string,
  normalizeMissingProjectId: boolean,
): TreeNodeData[] {
  return useTreeStore
    .getState()
    .nodes.filter(
      (node) =>
        node.projectId === projectId ||
        (normalizeMissingProjectId && !node.projectId),
    )
    .map((node) => ({
      ...node,
      projectId,
      ...(node.nodeType === "note" ? { content: "" } : {}),
    }));
}

function createProductionSceneSourceDeps(input: {
  bodyNames: BodyNames;
  projectId: string;
  sceneId: string;
  /** 今の場面が「AI から除外」のノートなら、その ID。それ以外は null。 */
  excludedSceneId: string | null;
  /** 送る前に、除外のノートの中身を消した木。 */
  treeNodes: TreeNodeData[];
  temporalResolution: CapturedNonSceneContext["temporalResolution"];
  plotThreads: PlotThreadCapture | undefined;
  hiddenNoteIds: ReadonlySet<string>;
  /** 除外のノートの保存の題。伏線の仕掛け先と照合して、出さないために使う。 */
  hiddenNoteTitles: ReadonlySet<string>;
  unplacedBeats: UnplacedBeat[];
}): SceneContextSourceDeps {
  const plotThreadScenes =
    input.excludedSceneId === null
      ? buildPlotThreadScenes(
          input.plotThreads,
          input.treeNodes,
          input.hiddenNoteIds,
        )
      : undefined;
  return createSceneContextSourceDeps({
    listCodexEntries: listCodexEntriesForContext,
    listCodexContextMetadata,
    listCodexContextSnapshot,
    listCodexEntriesByIds: listCodexEntriesForContextByIds,
    listTreeNodes: (projectId) =>
      projectId === input.projectId ? input.treeNodes : [],
    getTemporalResolution: (projectId) => {
      if (projectId !== input.projectId) {
        throw new Error("scene context temporal project mismatch");
      }
      return input.temporalResolution;
    },
    listPhases: listPhasesByEntryIds,
    listPhaseDetailOverrides: listDetailOverridesByPhaseIds,
    listRawDetailValues: listRawDetailValuesByEntryIds,
    listContextDetails: listContextDetailsByEntryIds,
    findMentionedEntries: findMentionedEntriesAsync,
    listPinnedCodex: chatApi.listPinnedCodexEntries,
    listPinnedSnippets: chatApi.listPinnedSnippetEntries,
    listPinnedStickies: chatApi.listPinnedStickyEntries,
    getSnippet,
    getUnplacedBeats: (sceneId) =>
      sceneId === input.sceneId ? input.unplacedBeats : [],
    listSummaries: chatApi.listSummaries,
    // 除外のノートのラベルと伏線は、そのノートに付いた情報なので送らない。
    listNodeLabels: (nodeId) =>
      nodeId === input.excludedSceneId
        ? Promise.resolve([])
        : listNodeLabels(nodeId),
    getSceneForeshadow: async (sceneId) =>
      sceneId === input.excludedSceneId
        ? { setups: [], payoffs: [] }
        : withoutHiddenSetupTitles(
            await getSceneForeshadowContext(sceneId),
            input.hiddenNoteTitles,
          ),
    listOpenForeshadows: listOpenForeshadowsForContext,
    fetchSemanticRecall,
    fetchChatRecall,
    loadMentionedScenes: (projectId, ids, currentSceneId) =>
      projectId === input.projectId
        ? loadMentionedScenes(
            [...ids],
            currentSceneId,
            input.treeNodes,
            input.bodyNames,
          )
        : Promise.resolve([]),
    listCodexRelations,
    loadMapBoardMarkdown: (request, entries, visibility, exposure) =>
      loadMapBoardMarkdown(
        entries,
        {
          ...request.map,
          ...visibility,
          projectId: request.projectId,
          treeNodes: input.treeNodes,
        },
        exposure,
      ),
    buildChronicleSnapshot: ({
      request,
      language,
      codexNames,
      sceneCodexIds,
      mentionedCodexIds,
      exposure,
    }) =>
      buildChronicleSnapshotTextForScene(
        request.projectId,
        request.sceneId,
        input.treeNodes,
        language,
        codexNames,
        sceneCodexIds,
        mentionedCodexIds,
        request.settings.chronicleEnabled,
        exposure,
      ),
    buildPlotThreadScenes: (projectId, sceneId) =>
      projectId === input.projectId && sceneId === input.sceneId
        ? plotThreadScenes
        : undefined,
    markStart,
    markEnd,
  });
}

function captureNoteScope() {
  const projectRevision = getProjectRevision();
  const workspaceRevision = getWorkspaceBindingRevision();
  return () =>
    getProjectRevision() === projectRevision &&
    getWorkspaceBindingRevision() === workspaceRevision;
}

function captureSceneContext(
  input: ChatContextPreparationSnapshotInput,
): CapturedSceneContext {
  const sceneId = input.effectiveSceneId;
  if (!sceneId) throw new Error("scene context authority mismatch");
  const treeNodes = captureTreeNodes(input.projectId, false);
  const temporalResolution = cloneTemporalResolution();
  const plotThreads = capturePlotThreadMemberships(sceneId);
  const unplacedBeats = useUnplacedBeatsStore
    .getState()
    .getBeats(sceneId)
    .map((beat) => ({
      ...beat,
      content: (beat.content ?? []).map((node) => ({ ...node })),
    }));
  return {
    request: {
      map: mapSelection(input),
      activeTab: focusedContextTab(),
      settings: contextSettings(),
    },
    source: {
      projectId: input.projectId,
      noteScopeCurrent: captureNoteScope(),
      sceneId,
      treeNodes,
      temporalResolution,
      plotThreads,
      unplacedBeats,
    },
  };
}

function createProductionNonSceneSourceDeps(
  request: NonSceneTurnContextRequest,
  temporalResolution: CapturedNonSceneContext["temporalResolution"],
  bodyNames: BodyNames,
  exposure?: InjectionExposureEvidence,
): NonSceneContextSourceDeps {
  return createNonSceneContextSourceDeps({
    ...(AGENT_RUN_NOTIFY_ENABLED && exposure
      ? { injectionExposure: exposure }
      : {}),
    fetchProjectContext: fetchRequiredProjectContext,
    listCodexEntries: listCodexEntriesForContext,
    listCodexContextMetadata,
    listCodexContextSnapshot,
    listCodexEntriesByIds: listCodexEntriesForContextByIds,
    getTemporalResolution: (projectId) => {
      if (projectId !== request.projectId) {
        throw new Error("non-scene temporal project mismatch");
      }
      return temporalResolution;
    },
    listPhases: listPhasesByEntryIds,
    listPhaseDetailOverrides: listDetailOverridesByPhaseIds,
    listRawDetailValues: listRawDetailValuesByEntryIds,
    findMentionedEntries: findMentionedEntriesAsync,
    listCodexRelations,
    loadMentionedScenes: (projectId, ids) => {
      if (projectId !== request.projectId) {
        throw new Error("non-scene mentioned scene project mismatch");
      }
      return loadMentionedScenes(
        [...ids],
        null,
        request.sourceSnapshot.treeNodes,
        bodyNames,
      );
    },
    getSnippet,
    buildAggregatedScene: (input) =>
      buildAggregatedScene({
        ...input,
        projectId: request.projectId,
        bodyNames,
        ...(AGENT_RUN_NOTIFY_ENABLED && exposure ? { exposure } : {}),
      }),
    listPinnedCodex: chatApi.listPinnedCodexEntries,
    listPinnedSnippets: chatApi.listPinnedSnippetEntries,
    listSummaries: chatApi.listSummaries,
    listContextDetails: listContextDetailsByEntryIds,
    loadMapBoardMarkdown: (sourceRequest, entries, visibility) =>
      loadMapBoardMarkdown(
        entries,
        {
          ...sourceRequest.map,
          ...visibility,
          projectId: sourceRequest.projectId,
          treeNodes: sourceRequest.sourceSnapshot.treeNodes,
        },
        exposure,
      ),
  });
}

function captureNonSceneContext(
  input: ChatContextPreparationSnapshotInput,
): CapturedNonSceneContext {
  const treeNodes = captureTreeNodes(input.projectId, true);
  const plotState = usePlotThreadStore.getState();
  return {
    scope: scopeForInput(input),
    noteScopeCurrent: captureNoteScope(),
    map: mapSelection(input),
    activeTab: focusedContextTab(),
    settings: contextSettings(),
    sourceSnapshot: {
      treeNodes,
      plotThreadIds: plotState.threads.map((thread) => thread.id),
      plotThreadLinks: plotState.links.map(({ threadId, nodeId }) => ({
        threadId,
        nodeId,
      })),
    },
    temporalResolution: cloneTemporalResolution(),
  };
}

type CapturedPreparationSnapshot = { figureSourceCurrent?: () => boolean } & (
  | {
      input: ChatContextPreparationSnapshotInput;
      authority: ChatContextPreparationAuthority;
      kind: "public-web";
    }
  | {
      input: ChatContextPreparationSnapshotInput;
      authority: ChatContextPreparationAuthority;
      kind: "scene";
      captured: CapturedSceneContext;
    }
  | {
      input: ChatContextPreparationSnapshotInput;
      authority: ChatContextPreparationAuthority;
      kind: "non-scene";
      captured: CapturedNonSceneContext;
    }
);

function capturePreparationSnapshot(
  input: ChatContextPreparationSnapshotInput,
): ChatContextPreparationSnapshot {
  const authority = authoritySnapshot();
  const captured: CapturedPreparationSnapshot =
    input.privacy === "public-web"
      ? { input, authority, kind: "public-web" }
      : input.effectiveSceneId
        ? {
            input,
            authority,
            kind: "scene",
            captured: captureSceneContext(input),
          }
        : {
            input,
            authority,
            kind: "non-scene",
            captured: captureNonSceneContext(input),
          };
  if ((CHAT_FIGURES_OPEN || CHAT_PAGES_OPEN) && input.privacy === "private") {
    const revision = getProjectRevision();
    const session = getSessionMutationTail();
    captured.figureSourceCurrent = () =>
      revision === getProjectRevision() && session === getSessionMutationTail();
  }
  return { value: captured };
}

function snapshotInput(
  input: ChatContextPreparationInput,
): ChatContextPreparationSnapshotInput {
  return {
    privacy: input.privacy,
    showFigureAvailable: input.showFigureAvailable,
    showPageAvailable: input.showPageAvailable,
    projectId: input.projectId,
    effectiveSceneId: input.effectiveSceneId,
    activeSceneId: input.activeSceneId,
    activeProjectId: input.activeProjectId,
    chatScope: input.chatScope,
    scopeAnchorId: input.scopeAnchorId,
    threadFocus: input.threadFocus,
    includeMapBoard: input.includeMapBoard,
    mapBoardId: input.mapBoardId,
  };
}

function resolveCapturedSnapshot(
  input: ChatContextPreparationInput,
  snapshot?: ChatContextPreparationSnapshot,
): CapturedPreparationSnapshot {
  const resolved = (
    snapshot ?? capturePreparationSnapshot(snapshotInput(input))
  ).value as CapturedPreparationSnapshot;
  const expected = snapshotInput(input);
  if (
    resolved.input.privacy !== expected.privacy ||
    resolved.input.projectId !== expected.projectId ||
    resolved.input.effectiveSceneId !== expected.effectiveSceneId ||
    resolved.input.activeSceneId !== expected.activeSceneId ||
    resolved.input.activeProjectId !== expected.activeProjectId ||
    resolved.input.chatScope !== expected.chatScope ||
    resolved.input.scopeAnchorId !== expected.scopeAnchorId ||
    resolved.input.threadFocus?.threadId !== expected.threadFocus?.threadId ||
    resolved.input.threadFocus?.title !== expected.threadFocus?.title ||
    resolved.input.includeMapBoard !== expected.includeMapBoard ||
    resolved.input.mapBoardId !== expected.mapBoardId
  ) {
    throw new Error("chat context snapshot authority mismatch");
  }
  return resolved;
}

type TrackedInjection = {
  evidence: InjectionExposureEvidence;
  renderPrompt: typeof buildSystemPrompt;
  lastRender?: InjectionPromptRender;
};

function trackInjection(): TrackedInjection {
  const evidence: InjectionExposureEvidence = {
    basis: new Map(),
    children: new Map(),
    referenceDetails: new Set(),
    read(entries, resolved, phases) {
      for (const entry of entries) {
        const state = resolved.get(entry.id);
        evidence.basis.set(entry.id, {
          entryVersion: entry.version,
          released:
            releasedCodexResolution(entry.contextMode, state) !== undefined,
          appliedPhases: (state?.appliedPhaseIds ?? []).map((phaseId) => ({
            phaseId,
            phaseVersion: phases
              .get(entry.id)
              ?.find((phase) => phase.id === phaseId)?.version,
          })),
        });
      }
    },
  };
  const tracked: TrackedInjection = {
    evidence,
    renderPrompt(input) {
      const result = buildSystemPrompt(input);
      tracked.lastRender = { input, result };
      return result;
    },
  };
  return tracked;
}

async function prepareWithRelationPath(
  input: ChatContextPreparationInput,
  captured: Exclude<CapturedPreparationSnapshot, { kind: "public-web" }>,
) {
  const path = input.relationPath!;
  const { id, target, resend } = path;
  const block = relationPathBlock(path.shownText);
  const exclusionWatch = createEntryExclusionWatch(path.entryIds);
  const unsettled = () => exclusionWatch.unsettled();
  const pending = unsettled();
  await ensureTokenizer();
  const tokens = countTokens(block);
  const budget = {
    ...input.budget,
    inputOverheadTokens: (input.budget.inputOverheadTokens ?? 0) + tokens,
  };
  const prepared = await prepareCaptured({ ...input, budget }, captured);
  const {
    workspaceIdentity,
    projectId,
    activeSceneId,
    chatScope,
    scopeAnchorId,
    sessionId,
  } = input;
  const current = () =>
    isCurrentWorkspaceIdentity({
      path: target.workspacePath,
      openRevision: target.workspaceOpenRevision,
    });
  // 未定で始めた送信は、自分で作成した会話だけを使える。
  const { createdSessionId, preparedId, token } = input.pathSend ?? {};
  const bound =
    target.sessionId === null && createdSessionId && preparedId === id
      ? { ...target, sessionId: createdSessionId }
      : target;
  const destination = workspaceIdentity &&
    current() && {
      workspacePath: workspaceIdentity.workspaceKey,
      workspaceOpenRevision: workspaceIdentity.workspaceOpenRevision,
      projectId,
      activeSceneId,
      chatScope,
      scopeAnchorId,
      sessionId,
    };
  const selection = useRelationPathAttachmentStore.getState();
  if (!destination || !sameRelationPathTarget(bound, destination)) {
    // 会話だけが未定のまま残った道は、既存の会話へ引き継がずに外す。
    if (
      destination &&
      sessionId &&
      bound.sessionId === null &&
      sameRelationPathTarget(bound, { ...destination, sessionId: null }) &&
      token !== undefined &&
      selection.preparationToken === token &&
      selection.attachment?.id === id &&
      sameRelationPathTarget(selection.attachment.target, bound)
    ) {
      selection.reject(token, "missing");
      throw new RelationPathSendError(true);
    }
    debugLog.warn("relation-path", "target");
    throw new RelationPathSendError();
  }
  const check = await checkRelationPathForChat({
    projectId,
    anchor:
      captured.kind === "scene"
        ? { kind: "scene", sceneId: captured.captured.source.sceneId }
        : nonSceneTemporalAnchor({
            scope: captured.captured.scope,
            activeSceneId,
          }),
    temporalResolution:
      captured.kind === "scene"
        ? captured.captured.source.temporalResolution
        : captured.captured.temporalResolution,
    entryIds: path.entryIds,
    shown: path,
    phaseUnsettled: exclusionWatch.phaseUnsettled,
  });
  if (!current()) {
    debugLog.warn("relation-path", "workspace");
    throw new RelationPathSendError();
  }
  const state = useRelationPathAttachmentStore.getState();
  const stopUnconfirmed = () => {
    const notified = token !== undefined && state.rejectPendingExclusion(token);
    throw new RelationPathSendError(notified);
  };
  const exclusionStarted = exclusionWatch.changed();
  // 外した後に何も選んでいなければ、途中の入れ替えより取り消しを優先する。
  const cancelled = state.removedRetryToken === token && !state.attachment;
  const replaced =
    (!cancelled && state.replacementRetryToken === token) ||
    (state.attachment && state.attachment.id !== id);
  if (
    pending ||
    unsettled() ||
    exclusionStarted ||
    (check.kind === "unavailable" && (check.exclusionPending || replaced))
  )
    stopUnconfirmed();
  // 入れ替えでは今回の印を保つ。明示的な取り消しや読込中の除外は古い確認より優先する。
  if (
    resend &&
    (state.removedRetryToken === token || check.kind !== "unavailable") &&
    (check.kind !== "ok" || state.preparationToken !== token)
  ) {
    // 確認より前に作った文脈にも、後から除外された項目が含まれ得る。
    const rebuilt = await prepareCaptured(input, captured);
    if (!current()) {
      debugLog.warn("relation-path", "workspace");
      throw new RelationPathSendError();
    }
    if (unsettled() || exclusionWatch.changed()) stopUnconfirmed();
    if (token !== undefined) state.record(token, "resendDropped");
    return rebuilt;
  }
  if (check.kind === "ok") {
    let result;
    try {
      result = insertRelationPathBlock(prepared, block, tokens, check.lang);
    } catch {
      debugLog.warn("relation-path", "insert");
      const notified =
        token !== undefined && state.reject(token, "unavailable", resend);
      throw new RelationPathSendError(notified);
    }
    if (token !== undefined) state.record(token, "included");
    return result;
  }
  const notified =
    token !== undefined &&
    state.reject(token, check.kind === "changed" ? check : check.kind, resend);
  throw new RelationPathSendError(notified);
}

export const chatContextPreparationComposition: ChatContextPreparationPort = {
  capturePendingRelationPathBinding() {
    const previousId = useRelationPathAttachmentStore.getState().attachment?.id;
    return (sessionId, source) => {
      const state = useRelationPathAttachmentStore.getState();
      if (state.attachment?.id !== previousId)
        state.bindCreatedSession(null, sessionId, source);
    };
  },
  beginRelationPathSend(id, attempt) {
    const state = useRelationPathAttachmentStore.getState();
    const token = state.begin(id, attempt.acceptedId === id);
    if (token === undefined) return;
    // 再試行だけが前回の準備の ID を持つ。作品の確認を待つ間も取り消せる。
    if (attempt.preparedId === id) state.startRetryCheck(token);
    attempt.token = token;
    attempt.preparedId = id;
    return {
      bindCreatedSession: (sessionId, source) => {
        if (
          useRelationPathAttachmentStore.getState().preparationToken !==
            token ||
          !state.target ||
          !sameRelationPathTarget(state.target, source)
        )
          return;
        attempt.createdSessionId = sessionId;
        state.bindCreatedSession(token, sessionId, source);
      },
      accept: () => {
        const current = useRelationPathAttachmentStore.getState();
        if (current.preparationToken !== token) return;
        if (current.includedToken === token) attempt.acceptedId = id;
        else if (!attempt.acceptedId) delete attempt.preparedId;
        state.accept(token);
      },
      finish: () => state.finish(token),
    };
  },
  capture: capturePreparationSnapshot,
  prepare(input, snapshot) {
    const captured = resolveCapturedSnapshot(input, snapshot);
    if (
      (CHAT_FIGURES_OPEN || CHAT_PAGES_OPEN) &&
      input.purpose === "send" &&
      input.privacy === "private" &&
      input.mode === "agent" &&
      input.agentToolsAvailable &&
      input.sessionId &&
      (!snapshot || captured.input.figureHistory) &&
      (canShowFigure(input.route?.provider, input.route?.toolProtocol) ||
        pageAvailable(input, captured.input))
    )
      return prepareWithFigure(input, captured);
    return prepareBase(input, captured);
  },
  isAuthorityCurrent,
};

function pageAvailable(
  input: ChatContextPreparationInput,
  snapshot: ChatContextPreparationSnapshotInput,
) {
  return (
    CHAT_PAGES_OPEN &&
    snapshot.showPageAvailable === true &&
    chatToolAllowed(SHOW_PAGE, input.route?.provider, input.route?.toolProtocol)
  );
}

async function prepareWithFigure(
  input: ChatContextPreparationInput,
  captured: CapturedPreparationSnapshot,
) {
  const current = captured.figureSourceCurrent;
  if (!current?.()) return prepareBase(input, captured);
  let attachment;
  try {
    const { prepareFigureAttachment } =
      await import("@/features/chat/figure/prepareFigureAttachment");
    const figure = await prepareFigureAttachment(
      input,
      captured.input.figureHistory,
      current,
      pageAvailable(input, captured.input),
      CHAT_FIGURES_OPEN &&
        (!captured.input.showPageAvailable ||
          !!captured.input.showFigureAvailable),
    );
    if (figure) {
      const block = relationPathBlock(figure.summary);
      await ensureTokenizer();
      attachment = { ...figure, block, tokens: countTokens(block) };
    }
  } catch {
    // 図は任意の資料。確認できないときも通常の文脈を送る。
  }
  if (!attachment || !current()) return prepareBase(input, captured);
  const budget = {
    ...input.budget,
    inputOverheadTokens:
      (input.budget.inputOverheadTokens ?? 0) + attachment.tokens,
  };
  let prepared;
  try {
    prepared = await prepareBase({ ...input, budget }, captured);
  } catch (error) {
    if (!(error instanceof RequiredFocusBudgetError)) throw error;
    return prepareBase(input, captured);
  }
  try {
    if (!(await attachment.canInsert())) return prepareBase(input, captured);
    const candidate = insertRelationPathBlock(
      prepared,
      attachment.block,
      attachment.tokens,
      attachment.lang,
    );
    if (figureFits(candidate, input, !!captured.input.figureHistory))
      return candidate;
  } catch {
    // 任意の図を外し、予約で減らした資料も元の予算で選び直す。
  }
  return prepareBase(input, captured);
}

function figureFits(
  context: PreparedChatContext,
  { budget, route, messages }: ChatContextPreparationInput,
  fromPreflight: boolean,
) {
  const { contextWindow, maxOutputTokens, inputOverheadTokens = 0 } = budget;
  // 通常送信は履歴を絞った後に会話の枠を数える。再開は入力予約に含む。
  const envelope = fromPreflight
    ? (estimateContextWindowUsage({
        route,
        messages,
        tools: [],
        contextTokens: 0,
        estimated: true,
      })?.envelopeTokens ?? 0)
    : 0;
  const output =
    budget.responseReservationTokens ??
    computeResponseReservation(contextWindow, maxOutputTokens);
  // 区切りや境界リマインダーも含め、差し込み後の送信表現で測る。
  const system =
    budget.deliveryMode === "cache" && context.cacheSegments?.length
      ? context.cacheSegments.reduce(
          (sum, segment) => sum + countTokens(segment),
          countTokens(context.volatileTail ?? ""),
        )
      : countTokens(context.prompt);
  const conversation =
    context.layers.find(({ layer }) => layer === "CONVERSATION")?.used ?? 0;
  const available = contextWindow - output - inputOverheadTokens - envelope;
  return Math.max(context.totalTokens, system + conversation) <= available;
}

function prepareBase(
  input: ChatContextPreparationInput,
  captured: CapturedPreparationSnapshot,
) {
  if (input.purpose === "send" && input.relationPath) {
    const { token, preparedId } = input.pathSend ?? {};
    const state = useRelationPathAttachmentStore.getState();
    // 受付済みでも、待機中に外した道や入れ替えた道には今回の印がない。
    if (
      preparedId !== input.relationPath.id ||
      token !== state.preparationToken
    )
      return prepareCaptured(input, captured);
    const web = captured.kind === "public-web";
    if (!web && input.route?.transport !== "codex-app-server")
      return prepareWithRelationPath(input, captured);
    if (token !== undefined)
      state.record(token, web ? "webSearch" : "codexTransport");
  }
  return prepareCaptured(input, captured);
}

function prepareCaptured(
  input: ChatContextPreparationInput,
  captured: CapturedPreparationSnapshot,
): Promise<PreparedChatContext> {
  if (captured.kind === "public-web") {
    return preparePublicWebContext(input, captured.authority);
  }
  const exposure =
    AGENT_RUN_NOTIFY_ENABLED && input.purpose === "send"
      ? trackInjection()
      : undefined;
  const render = exposure?.renderPrompt ?? buildSystemPrompt;
  const figure =
    CHAT_FIGURES_OPEN &&
    captured.input.showFigureAvailable &&
    canShowFigure(input.route?.provider, input.route?.toolProtocol);
  const page = pageAvailable(input, captured.input);
  const renderPrompt: typeof buildSystemPrompt =
    (figure || page) && input.purpose === "send" && input.agentToolsAvailable
      ? (args) =>
          render({
            ...args,
            showFigureAvailable: !!figure,
            showPageAvailable: !!page,
          })
      : render;
  const prepared =
    captured.kind === "scene"
      ? prepareCapturedScene(
          input,
          captured.captured,
          captured.authority,
          renderPrompt,
          exposure,
        )
      : prepareCapturedNonScene(
          input,
          captured.captured,
          captured.authority,
          renderPrompt,
          exposure,
        );
  if (AGENT_RUN_NOTIFY_ENABLED && exposure) {
    return prepared.then(async (result) => {
      try {
        const { collectInjectionExposure } =
          await import("@/features/chat/context/agentRunInjectionExposure");
        result.injectionExposure = collectInjectionExposure(
          exposure.evidence,
          exposure.lastRender,
        );
      } catch {
        result.injectionExposure = { items: [], unrecorded: true };
      }
      return result;
    });
  }
  return prepared;
}
