import {
  useState,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useRef,
  useCallback,
  useMemo,
} from "react";
import { shallow } from "zustand/shallow";
import i18next from "i18next";
import { toast } from "sonner";
import {
  Trash2,
  ArrowLeft,
  Clock,
  FileText,
  Network,
  Crosshair,
  AtSign,
  Microscope,
  CalendarClock,
  LineSquiggle,
  AlertTriangle,
} from "lucide-react";
import { enqueueEntityWrite, isEditingCodexTags } from "../entityTagChanges";
import { useRevisionStore } from "@/features/revision/revisionStore";
import { createRevision, pruneRevisions } from "@/features/revision/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog, errorDetail, rootCause } from "@/lib/debugLog";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import { useAutoSave } from "@/hooks/useAutoSave";
import { useCompositionActivity } from "@/hooks/useCompositionActivity";
import { reflectCodexTagWrite, useCodexStore } from "../codexStore";
import {
  clearEntryContextModeUnsaved,
  markEntryContextModeUnsaved,
} from "../entryExclusion";
import { parseAliases } from "../codexMatcher";
import {
  deriveReading,
  parseReadingColumn,
  parseReadings,
  serializeReadings,
  reconcileReadingKeys,
  surfacesForEntry,
  needsAiReading,
  type ReadingMap,
} from "../reading";
import {
  detailAliases,
  displayAliases,
  renamedReadings,
} from "./detailAliases";
import { mergeReadings } from "./mergeReadings";
import { inferReadings, listYomiHiddenIds } from "../codexYomi";
import { isCodexContextModeHiddenFromAi } from "../context/codexVisibilityPolicy";
import { prepareRenamePropagation } from "../rename/renameEngine";
import { useRenamePropagationStore } from "../rename/renamePropagationStore";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { getSessionTitleForMessage } from "@/features/chat/chatApi";
import { captureSynopsisOwner } from "@/features/chat/synopsisContentOwner";
import { isCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  getCodexEntry,
  type CodexEntry,
  type CodexEntryType,
  type CodexSaveBase,
} from "../api";
import { usePhaseStore } from "../phaseStore";
import {
  useCenterBodyHandoff,
  type CodexCenterState,
} from "./useCenterBodyHandoff";
import type { ChildrenBudgetPreset } from "../childrenBudget";
import { listEntryTags } from "../tagApi";
import type { CodexTag } from "../tagApi";
import type { CodexContextMode } from "@/db/schema";
import { CodexEntryHeader } from "./CodexEntryHeader";
import { DetailTabs } from "./DetailTabs";
import { DetailsTab } from "./DetailsTab";
import { CodexEditLockBanner } from "../multiwindow/CodexEditLockBanner";
import { RelationsTab } from "./RelationsTab";
import { TrackingTab } from "./TrackingTab";
import { MentionsTab } from "./MentionsTab";
import { ResearchTab } from "./ResearchTab";
import { TimelineTab } from "./TimelineTab";
import { ForeshadowTab } from "./ForeshadowTab";
import { ConsistencyTab } from "./ConsistencyTab";
import { ImpactPendingTabMarker } from "./ImpactPendingTabMarker";
import { isJapaneseProjectLanguage } from "@/features/ime/language";
import { AlreadyNotifiedSaveError } from "@/features/editor/document/saveErrors";
import { saveOutcomeCause, type VersionedSaveOutcome } from "@/lib/saveOutcome";
import {
  createEditorInstanceId,
  encodeDocumentKey,
  type DetailDraftSource,
} from "@/features/editor/document/documentKey";
import type { LoadedEditorBinding } from "@/features/editor/document/types";
import {
  announcePersistedBinding,
  registerPersistedBindingHandler,
  saveDocument,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
  useExternalReloadNonce,
} from "@/features/concurrency/externalWriteStore";
import { holdConflict } from "@/features/concurrency/keepConflictHold";
import { ExternalEditConflictBanner } from "@/features/editor/ExternalEditConflictBanner";
import { useDetailDraftConflict } from "@/features/concurrency/useDetailDraftConflict";
import { keepMineInStandaloneEditor } from "@/features/editor/standaloneKeepMine";
import { watchOpenedTabs } from "@/features/editor/centerOpenSaveFailure";
import {
  isCenterBodyClaimed,
  registerDetailBodySave,
} from "@/features/editor/centerBodyClaims";
import { createCodexDraftBase, useCodexFieldDraft } from "./codexDraftRestore";
import {
  summaryDisplay,
  summaryLF,
} from "@/../electron/shared/summaryDocument";
import {
  isEditableSummaryDraft,
  summaryDraftFromStored,
  type SummaryDraft,
} from "./summaryDraft";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";
import {
  registerEntryCopySource,
  withoutMatchedKeys,
  type EntryCopySource,
  type UnsentCopyFields,
} from "../entryCopySources";
import type { QuiescenceProviderFlushOptions } from "@/lib/quiescenceProviders";
import {
  openOwnSaveCapture,
  type TimelapseDocumentRef,
} from "@/features/timelapse/documentCoverage";

/** 中央が閉じた後の読み直しで、古い行しか読めない時にやめる回数。 */
const MAX_BODY_RELOADS = 3;

function isBlankSummaryDoc(stored: CodexEntry["summary"]) {
  return Boolean(stored) && summaryDisplay(stored) === "";
}

function generatedSummaryDraft(plain: string): SummaryDraft {
  // 応答が文書の形でも text に入れ、出典は受領時の情報だけで作る。
  const attrs = { source: "ai", timestamp: new Date().toISOString() };
  const marks = [{ type: "authorship", attrs }];
  return summaryDraftFromStored(
    JSON.stringify({
      type: "doc",
      content: plain.split("\n").map((text) => ({
        type: "paragraph",
        content: text ? [{ type: "text", text, marks }] : [],
      })),
    }),
  );
}

function isDetailCompositionTarget(target: Element) {
  return (
    target.matches('[data-testid="codex-detail-name"]') ||
    target.closest('[data-testid="codex-detail-summary"]') !== null ||
    (target.closest('[data-testid="codex-content-editor"]') !== null &&
      !target.closest("[data-codex-phase-content]"))
  );
}

type VersionedWriter = (base: CodexSaveBase) => Promise<VersionedSaveOutcome>;

function getTabs() {
  return [
    {
      id: "details",
      label: i18next.t("codex.tab.details"),
      testId: "detail-tab-details",
      icon: FileText,
    },
    {
      id: "relations",
      label: i18next.t("codex.tab.relations"),
      testId: "detail-tab-relations",
      icon: Network,
    },
    {
      id: "tracking",
      label: i18next.t("codex.tab.tracking"),
      testId: "detail-tab-tracking",
      icon: Crosshair,
    },
    {
      id: "mentions",
      label: i18next.t("codex.tab.mentions"),
      testId: "detail-tab-mentions",
      icon: AtSign,
    },
    {
      id: "research",
      label: i18next.t("codex.tab.research"),
      testId: "detail-tab-research",
      icon: Microscope,
    },
    {
      id: "timeline",
      label: i18next.t("codex.tab.timeline"),
      testId: "detail-tab-timeline",
      icon: CalendarClock,
    },
    {
      id: "foreshadow",
      label: i18next.t("codex.tab.foreshadow"),
      testId: "detail-tab-foreshadow",
      icon: LineSquiggle,
    },
    {
      id: "consistency",
      label: i18next.t("codex.tab.consistency"),
      testId: "detail-tab-consistency",
      icon: AlertTriangle,
    },
  ];
}

interface CodexDetailContentProps {
  entry: CodexEntry;
  matchesDetail?: React.Ref<(row: CodexEntry) => boolean>;
  onDelete: (id: string) => void;
  onBack?: () => void;
  initialTab?: string;
  /** Controlled tab selection used when the detail panel is shared by entries. */
  activeTab?: string;
  onTabChange?: (id: string) => void;
  /** 別窓が同一 entry を編集中 → 本文を read-only にしバナーを出す（advisory lock）。 */
  readOnly?: boolean;
  /** 広い表示の中央 editor の状態。中央がある間は本文欄を隠して書かない。 */
  center?: CodexCenterState;
  /** 未保存を保存し切り、中央が DB を読んでよくなった。 */
  onCenterReady?: () => void;
}

export function CodexDetailContent({
  entry,
  matchesDetail,
  onDelete,
  onBack,
  initialTab = "details",
  activeTab: controlledActiveTab,
  onTabChange,
  readOnly = false,
  center = "none",
  onCenterReady,
}: CodexDetailContentProps) {
  const update = useCodexStore((s) => s.update);
  const updateText = useCodexStore((s) => s.updateText);
  const { shouldAutoRevision, recordAutoRevision } = useRevisionStore();
  const projectLanguage = useSettingsStore((s) => s.projectLanguage);

  const [internalActiveTab, setInternalActiveTab] = useState(initialTab);
  const activeTab = controlledActiveTab ?? internalActiveTab;
  const handleTabChange = useCallback(
    (tab: string) => {
      if (controlledActiveTab === undefined) {
        setInternalActiveTab(tab);
      }
      onTabChange?.(tab);
    },
    [controlledActiveTab, onTabChange],
  );
  // 同じ項目の再描画・タブ切替では、下書きの本文も持ち主も取り直さない。
  const [summaryOwner, setSummaryOwner] = useState(() =>
    captureSynopsisOwner(entry.projectId),
  );
  const readEntryForDraft = useCallback(async () => {
    const { projectId, workspace } = summaryOwner;
    const checkWorkspace = () => {
      if (workspace && !isCurrentWorkspaceIdentity(workspace))
        throw new Error();
    };
    checkWorkspace();
    const row = await getCodexEntry(projectId, entry.id);
    checkWorkspace();
    return row;
  }, [entry.id, summaryOwner]);
  const [type, setType] = useState<CodexEntryType>(
    entry.type as CodexEntryType,
  );
  const [name, setName] = useState(entry.name);
  const [summary, setSummary] = useState(() =>
    summaryDraftFromStored(entry.summary),
  );
  const [summaryFromBlankDoc, setSummaryFromBlankDoc] = useState(() =>
    isBlankSummaryDoc(entry.summary),
  );
  const [notes, setNotes] = useState(
    !entry.notes || entry.notes === "{}" ? "" : entry.notes,
  );
  const timelapseDocumentRef = useRef<TimelapseDocumentRef | undefined>(
    undefined,
  );
  const [contextMode, setContextModeState] = useState<CodexContextMode>(
    (entry.contextMode as CodexContextMode) ?? "mentioned",
  );
  // 再描画前のクリックでも、直前に選んだ除外を見落とさない。
  const draftContextModeRef = useRef(contextMode);
  const setContextMode = useCallback((mode: CodexContextMode) => {
    draftContextModeRef.current = mode;
    setContextModeState(mode);
  }, []);
  // 表示用の変換で元の列を置き換えず、編集した欄だけ JSON に書き直す。
  const [rawAliases, setRawAliases] = useState(entry.aliases);
  const [rawExcludedAliases, setRawExcludedAliases] = useState(
    entry.excludedAliases,
  );
  const { labels: aliases, values: aliasValues } = useMemo(
    () => detailAliases(rawAliases),
    [rawAliases],
  );
  const excluded = useMemo(
    () => detailAliases(rawExcludedAliases),
    [rawExcludedAliases],
  );
  const [rawReadings, setRawReadings] = useState(entry.readings);
  const readingColumn = useMemo(
    () => parseReadingColumn(rawReadings),
    [rawReadings],
  );
  const readings = readingColumn?.readings ?? {};
  const showReadings =
    isJapaneseProjectLanguage(projectLanguage) && readingColumn !== null;
  const [estimatingReadings, setEstimatingReadings] = useState(false);
  const [childrenBudget, setChildrenBudget] = useState<ChildrenBudgetPreset>(
    (entry.childrenBudget as ChildrenBudgetPreset) ?? "compact",
  );
  const [selectedTags, setSelectedTags] = useState<CodexTag[]>([]);
  const [tagsLoading, setTagsLoading] = useState(true);
  const [icon, setIcon] = useState<string | null>(
    (entry.icon as string | null) ?? null,
  );
  const [sourceSessionTitle, setSourceSessionTitle] = useState<string | null>(
    null,
  );
  const [summaryReloadToken, setSummaryReloadToken] = useState(0);
  const [contentReloadToken, setContentReloadToken] = useState(0);
  const [bodyReloadToken, setBodyReloadToken] = useState(0);
  const [draftTokens, setDraftTokens] = useState({ content: 0, notes: 0 });
  const [isReloading, setIsReloading] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const readComposition = useCompositionActivity(
    detailRef,
    isDetailCompositionTarget,
  );
  // tab を移して外れた DetailsTab の、保存が走行中の分も待つ。
  const phaseBodyFlushesRef = useRef(new Set<() => Promise<void>>());
  const bodySavedRef = useRef<() => void>(() => {});

  /** 名前欄に打って、まだ確定していない。 */
  const nameDraftRef = useRef<{ value: string } | null>(null);
  const savedNameRef = useRef(entry.name);
  const readingDraftRef = useRef<{
    input: HTMLInputElement;
    initialValue: string;
    isReplacedBy: (latest: CodexEntry, displayedName: string) => boolean;
  } | null>(null);
  const [heldReadingSurface, setHeldReadingSurface] = useState<string>();
  const summaryRef = useRef(summary);
  const summaryReadableRef = useRef<{
    draft: SummaryDraft;
    readable: boolean;
    deferred?: boolean;
  } | null>(null);
  const summaryGeneration = useRef(0);
  const pendingSummaryEdit = useRef<{
    generation: number;
    saved?: {
      listed: CodexEntry["summary"] | undefined;
      selected: CodexEntry["summary"] | undefined;
    };
  } | null>(null);
  // 親の離脱・項目の切替・読取専用への移行で、待機中の要求を失効させる。
  useLayoutEffect(() => {
    return () => {
      summaryGeneration.current += 1;
    };
  }, [entry.id, entry.projectId, readOnly]);
  const loadedVersionRef = useRef(entry.version);
  // 一覧は詳細の通知より先に更新されるので、欄が実際に読んだ版の行を残す。
  const loadedEntryRef = useRef(entry);
  const acceptStoredVersion = useCallback(
    (version: number) => {
      loadedVersionRef.current = version;
      const { selectedEntry, entries } = useCodexStore.getState();
      const row =
        selectedEntry?.id === entry.id
          ? selectedEntry
          : entries.find((item) => item.id === entry.id);
      if (row?.version !== version) return;
      loadedEntryRef.current = row;
      return row;
    },
    [entry.id],
  );
  const writeTailRef = useRef<Promise<void>>(Promise.resolve());
  const queuedWritesRef = useRef(0);
  const editGenerationRef = useRef(0);
  const reloadEditGenerationRef = useRef(0);
  const pendingStructuralPatchRef = useRef<Parameters<typeof update>[1]>({});
  const previousEntryIdRef = useRef(entry.id);
  const editorInstanceIdRef = useRef(createEditorInstanceId("codex-mini"));
  const documentKey = useMemo<DetailDraftSource>(
    () => ({ kind: "codex", id: entry.id, phaseId: null }),
    [entry.id],
  );
  const documentStateKey = externalDocumentStateKey(documentKey);
  const externalReloadNonce = useExternalReloadNonce(
    documentKey,
    editorInstanceIdRef.current,
  );
  // タグの表示も、送信中の保存が決着して項目の版を照合するまで変えない。
  const [tagReloadNonce, setTagReloadNonce] = useState(externalReloadNonce);
  const hasSharedConflict = useExternalWriteStore((state) =>
    state.conflicts.some(
      (conflict) =>
        externalDocumentStateKey(conflict.documentKey ?? conflict.sceneId) ===
        documentStateKey,
    ),
  );
  const draft = useDetailDraftConflict(documentKey);
  const hasExternalConflict = hasSharedConflict || draft.conflicted;
  const draftConflictKey =
    draft.conflicted && !hasSharedConflict ? draft.draftKey : null;
  const seenExternalReloadRef = useRef({
    stateKey: documentStateKey,
    nonce: externalReloadNonce,
    draftNonce: draft.reloadNonce,
  });
  const emptyContent = !entry.content || entry.content === "{}";
  const contentRef = useRef(emptyContent ? "" : entry.content);
  const emptyNotes = !entry.notes || entry.notes === "{}";
  const notesRef = useRef(emptyNotes ? "" : (entry.notes ?? ""));
  summaryRef.current = summary;
  notesRef.current = notes;
  const [draftBase] = useState(() => createCodexDraftBase(entry, documentKey));
  useEffect(() => {
    draftBase.retired = false;
    return () => {
      draftBase.retired = true;
    };
  }, [draftBase]);

  /** 保存先の読み（読み込んだ値か、最後に保存した値）。 */
  const readingsBaseRef = useRef(entry.readings);
  /** 構造の欄を行の値にする。`kept` にある欄は手元のまま。 */
  const showStructural = useCallback(
    (latest: CodexEntry, kept: object) => {
      savedNameRef.current = latest.name;
      readingsBaseRef.current = latest.readings;
      if (!("name" in kept)) {
        nameDraftRef.current = null;
        setName(latest.name);
      }
      if (!("type" in kept)) setType(latest.type as CodexEntryType);
      if (!("contextMode" in kept)) {
        setContextMode(
          (latest.contextMode as CodexContextMode | null) ?? "mentioned",
        );
      }
      if (!("aliases" in kept)) setRawAliases(latest.aliases);
      if (!("excludedAliases" in kept)) {
        setRawExcludedAliases(latest.excludedAliases);
      }
      if (!("readings" in kept)) setRawReadings(latest.readings);
      if (!("childrenBudget" in kept)) {
        setChildrenBudget(
          (latest.childrenBudget as ChildrenBudgetPreset | null) ?? "compact",
        );
      }
      if (!("icon" in kept)) setIcon((latest.icon as string | null) ?? null);
    },
    [setContextMode],
  );

  // 中央の題などで改名された時、名前の欄に手を付けていなければ新しい名前を入れる。
  // 古い名前が残ると、欄に触れて離れるだけで改名が戻る。
  const shownNameRef = useRef(name);
  shownNameRef.current = name;
  useEffect(() => {
    if (shownNameRef.current !== savedNameRef.current) return;
    savedNameRef.current = entry.name;
    nameDraftRef.current = null;
    setName(entry.name);
  }, [entry.name]);

  const failedWriteRef = useRef(false);
  const compareTagChange = useCallback(
    (latest: CodexEntry, editingTags = false) => {
      const base = loadedEntryRef.current;
      const { tagsCache, updatedAt, version } = latest;
      if (version < loadedVersionRef.current) return "stale";
      if (
        editingTags ||
        isEditingCodexTags(base.id) ||
        pendingStructuralPatchRef.current.tagsCache !== undefined ||
        (failedWriteRef.current &&
          (queuedWritesRef.current > 0 || hasUnsavedDraftRef.current()))
      )
        return "conflict";
      if (
        base.version !== loadedVersionRef.current ||
        !shallow({ ...base, tagsCache, updatedAt, version }, latest)
      )
        return "changed";
      loadedEntryRef.current = latest;
      loadedVersionRef.current = version;
      return "accepted";
    },
    [],
  );

  const replaceDraftFromEntry = useCallback(
    (latest: CodexEntry, preserveName = false) => {
      failedWriteRef.current = false;
      loadedEntryRef.current = latest;
      loadedVersionRef.current = latest.version;
      draftBase.load(latest);
      showStructural(latest, preserveName ? { name: true } : {});
      summaryGeneration.current += 1;
      summaryRef.current = summaryDraftFromStored(latest.summary);
      setSummary(summaryRef.current);
      setSummaryReloadToken((token) => token + 1);
      setSummaryFromBlankDoc(isBlankSummaryDoc(latest.summary));
      contentRef.current =
        !latest.content || latest.content === "{}" ? "" : latest.content;
      const latestNotes =
        !latest.notes || latest.notes === "{}" ? "" : latest.notes;
      notesRef.current = latestNotes;
      setNotes(latestNotes);
    },
    [draftBase, showStructural],
  );

  const markDirty = useCallback(() => {
    editGenerationRef.current += 1;
    useEditorSessionStore
      .getState()
      .setDocumentDirty(documentKey, true, editorInstanceIdRef.current);
  }, [documentKey]);

  const enqueueVersionedWrite = useCallback(
    (writer: VersionedWriter, patch: Parameters<typeof update>[1]) => {
      queuedWritesRef.current += 1;
      const saveGeneration = editGenerationRef.current;
      let baseVersion: number;
      class SaveBase {
        baseVersion = loadedVersionRef.current;
        async retryAfterTagChange() {
          const latest = await readEntryForDraft();
          if (
            !latest ||
            latest.version <= baseVersion ||
            loadedVersionRef.current !== baseVersion ||
            compareTagChange(latest) !== "accepted"
          )
            return;
          baseVersion = latest.version;
          return baseVersion;
        }
      }
      const run = enqueueEntityWrite("codex", entry.id, () => {
        const base = new SaveBase();
        baseVersion = base.baseVersion;
        return writer(base);
      }).then(
        (outcome) => {
          queuedWritesRef.current -= 1;
          failedWriteRef.current = !outcome.persisted;
          if (outcome.persisted) {
            // 書いた直後の再読がもう次の版なら、送った欄だけで保存時点の行を作る。
            if (
              !acceptStoredVersion(outcome.version) &&
              loadedEntryRef.current.version === baseVersion &&
              outcome.version === baseVersion + 1
            ) {
              loadedEntryRef.current = {
                ...loadedEntryRef.current,
                ...patch,
                version: outcome.version,
              };
            }
            announcePersistedBinding(
              documentKey,
              editorInstanceIdRef.current,
              {
                kind: "codex",
                id: entry.id,
                phaseId: null,
                loadedVersion: outcome.version,
              },
              undefined,
              undefined,
              patch.content !== undefined ? undefined : baseVersion,
              baseVersion,
            );
            if (
              queuedWritesRef.current === 0 &&
              editGenerationRef.current === saveGeneration &&
              Object.keys(pendingStructuralPatchRef.current).length === 0 &&
              // ほかの欄が保存待ちの間は残す。消すと、外の知らせが帯でなく
              // 自動の読み直しになって、その欄の文が消える。
              !hasUnsavedDraftRef.current()
            ) {
              useEditorSessionStore
                .getState()
                .setDocumentDirty(
                  documentKey,
                  false,
                  editorInstanceIdRef.current,
                );
            }
          }
          return outcome;
        },
        (error: unknown) => {
          queuedWritesRef.current -= 1;
          throw error;
        },
      );
      writeTailRef.current = run.then(
        () => {},
        () => {},
      );
      return run;
    },
    [
      acceptStoredVersion,
      compareTagChange,
      documentKey,
      entry.id,
      readEntryForDraft,
    ],
  );

  useEffect(() => {
    const instanceId = editorInstanceIdRef.current;
    const handlePeerSave = (
      binding: LoadedEditorBinding,
      _content?: object,
      _context?: unknown,
      bodylessFrom?: number,
      comparedVersion?: number,
    ) => {
      // 相手が照合した版が手元の版の時だけ進める。違えば手元が見ていない書込みがあり、
      // 版だけ進めると次の保存がそれを黙って上書きする。
      if (
        binding.kind === "codex" &&
        binding.id === entry.id &&
        binding.phaseId === null &&
        comparedVersion === loadedVersionRef.current
      ) {
        if (
          bodylessFrom !== undefined &&
          (queuedWritesRef.current > 0 ||
            detailRef.current?.querySelector(
              '[data-testid="codex-detail-name"]:focus',
            ))
        ) {
          return;
        }
        const latest = acceptStoredVersion(binding.loadedVersion);
        if (bodylessFrom === undefined || !latest) return;
        // 保留の読み（まだ決着していない読みの保存）は、手元の土台から変えた分だけを、行の読みの上に
        // 載せ直す（読み直しと同じ統合）。これで、次の保存に一括で足された読みが残る。
        const heldReadings = pendingStructuralPatchRef.current.readings;
        if (typeof heldReadings === "string") {
          const merged = mergeReadings(
            parseReadings(readingsBaseRef.current),
            parseReadings(heldReadings),
            parseReadings(latest.readings),
          );
          const raw = serializeReadings(merged);
          pendingStructuralPatchRef.current = {
            ...pendingStructuralPatchRef.current,
            readings: raw,
          };
          setRawReadings(raw);
        }
        // Tracking groups are keyed by surface. Keep a reading input mounted
        // while its user finishes typing, even if replay removed its surface.
        const surface = readingDraftRef.current?.input.closest<HTMLElement>(
          "[data-reading-surface]",
        )?.dataset.readingSurface;
        if (surface) setHeldReadingSurface(surface);
        showStructural(latest, {
          ...pendingStructuralPatchRef.current,
          ...(nameDraftRef.current ? { name: true } : {}),
        });
      }
    };
    registerPersistedBindingHandler(documentKey, instanceId, handlePeerSave);
    return () => {
      unregisterPersistedBindingHandler(
        documentKey,
        instanceId,
        handlePeerSave,
      );
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, instanceId);
    };
  }, [acceptStoredVersion, documentKey, entry.id, showStructural]);

  /** 読み直しの適用で取り消す自動保存。hook は下で作るので ref 経由。 */
  const cancelTextSavesRef = useRef<() => void>(() => {});
  const hasUnsavedDraftRef = useRef<() => boolean>(() => false);
  const copySourceRef = useRef<Required<EntryCopySource>>({
    read: () => ({}),
    flush: async () => {},
    summaryEdited: () => false,
    restoredDraft: () => false,
  });
  const readChangedReadingDraft = useCallback(() => {
    const readingDraft = readingDraftRef.current;
    if (
      readingDraft &&
      detailRef.current?.contains(readingDraft.input) &&
      readingDraft.input.value !== readingDraft.initialValue
    ) {
      return readingDraft;
    }
    readingDraftRef.current = null;
    return null;
  }, []);

  useEffect(() => {
    const seen = seenExternalReloadRef.current;
    const next = {
      stateKey: documentStateKey,
      nonce: externalReloadNonce,
      draftNonce: draft.reloadNonce,
    };
    seenExternalReloadRef.current = next;
    // 下書きの帯の再読み込みでは、中央と共有の衝突は片付けない。
    const shared = seen.nonce !== externalReloadNonce;
    if (
      seen.stateKey !== documentStateKey ||
      (!shared && seen.draftNonce === draft.reloadNonce)
    ) {
      setIsReloading(false);
      return;
    }

    let cancelled = false;
    const isExplicitReload =
      !shared ||
      useExternalWriteStore.getState().userReloadNonce[documentStateKey] ===
        externalReloadNonce;
    // 未編集なら保留中の行も読み直す。待つ間に届いた別の帯は外さない。
    const held =
      !isExplicitReload && hasExternalEditConflictForStateKey(documentStateKey)
        ? holdConflict(documentKey)
        : null;
    // 自動の照合は保存予約を止めない。読み直しを選んだ時だけ下書きを保留する。
    const comparingDraft =
      !isExplicitReload &&
      (queuedWritesRef.current > 0 || hasUnsavedDraftRef.current());
    const editingTags = isEditingCodexTags(entry.id);
    setIsReloading(!comparingDraft);
    if (!comparingDraft) summaryGeneration.current += 1;
    draftBase.reloading += 1;
    const initialNameDraft = nameDraftRef.current;
    const initialReadingDraft = readingDraftRef.current;
    const editGeneration = reloadEditGenerationRef.current;
    const compositionGeneration = readComposition().generation;
    const editedDuringReload = () => {
      const composition = readComposition();
      return (
        reloadEditGenerationRef.current !== editGeneration ||
        composition.generation !== compositionGeneration ||
        composition.isComposing
      );
    };
    const hasLocalInput = () =>
      hasUnsavedDraftRef.current() ||
      editedDuringReload() ||
      (nameDraftRef.current &&
        nameDraftRef.current.value !== savedNameRef.current) ||
      readChangedReadingDraft();
    const interrupted = () =>
      cancelled ||
      (!isExplicitReload &&
        hasExternalEditConflictForStateKey(documentStateKey) &&
        (queuedWritesRef.current > 0 ||
          isEditingCodexTags(entry.id) ||
          useEditorSessionStore.getState().isDocumentDirty(documentKey) ||
          hasLocalInput()));
    // 共有の帯は中央の読み直しの成功でも消える。下書きがある欄は、自分の読み直しが
    // 成功するまで自分の帯で自動保存を止める（止めないと、版だけ届いた後に下書きが
    // 外の値を上書きする）。
    const holdDraft = () => {
      useExternalWriteStore.getState().pushConflict({
        documentKey: draft.draftKey!,
        sceneId: entry.id,
        domain: "codex",
        opType: "codex.update",
        entityId: entry.id,
      });
    };
    if (isExplicitReload && hasUnsavedDraftRef.current()) holdDraft();
    // 閉じた欄や次の通知で失効した読みの応答を、後続の保存や再読に待たせない。
    let stopWaiting: (() => void) | undefined;
    const obsolete = new Promise<void>((resolve) => {
      stopWaiting = resolve;
    });
    const reload = async () => {
      try {
        if (isExplicitReload) await writeTailRef.current;
        if (interrupted()) return;
        const latest = await Promise.race([readEntryForDraft(), obsolete]);
        if (interrupted()) return;
        if (!latest) {
          throw new Error(`Codex entry '${entry.id}' no longer exists`);
        }
        const nameDraft = nameDraftRef.current;
        const preserveName =
          nameDraft !== null &&
          nameDraft.value !== savedNameRef.current &&
          (!isExplicitReload || nameDraft !== initialNameDraft);
        const readingDraft = readChangedReadingDraft();
        if (!isExplicitReload) {
          const tagsChanged =
            (latest.tagsCache ?? null) !==
            (loadedEntryRef.current.tagsCache ?? null);
          const result = compareTagChange(latest, editingTags);
          if (result === "stale") return;
          setTagReloadNonce(externalReloadNonce);
          if (
            result === "accepted" &&
            (comparingDraft || tagsChanged || hasUnsavedDraftRef.current())
          ) {
            useCodexStore.getState().setSelectedEntry(latest);
            held?.release();
            return;
          }
          if (
            result === "conflict" ||
            comparingDraft ||
            (tagsChanged && (preserveName || readingDraft))
          ) {
            holdDraft();
            return;
          }
        }
        const losesReading =
          readingDraft &&
          (!isExplicitReload || readingDraft !== initialReadingDraft) &&
          readingDraft.isReplacedBy(
            latest,
            preserveName ? nameDraft.value : latest.name,
          );
        if (
          editedDuringReload() ||
          // 利用者が選んでいない読み直しでは、保存待ちの文を捨てない。
          (!isExplicitReload && hasUnsavedDraftRef.current()) ||
          (preserveName && latest.name !== savedNameRef.current) ||
          losesReading
        ) {
          holdDraft();
          return;
        }

        // 下書きは保存先を読めてから捨てる。先に捨てると、読みに失敗した時に保存も
        // 退避もされなくなる（帯が出ている間は、自動保存は止まっている）。
        cancelTextSavesRef.current();
        pendingStructuralPatchRef.current = {};
        editGenerationRef.current += 1;
        replaceDraftFromEntry(latest, preserveName);
        useCodexStore.getState().setSelectedEntry(latest);
        setContentReloadToken((token) => token + 1);
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
        const { shiftConflict } = useExternalWriteStore.getState();
        if (shared && isExplicitReload) shiftConflict(documentKey);
        held?.release();
        shiftConflict(draft.draftKey!);
      } catch (error) {
        if (interrupted()) return;
        toast.error(i18next.t("autoSave.failed", { reason: rootCause(error) }));
        // 読んでいる間に保存が済んで下書きが無くなっていれば、帯を残さない。
        if (hasLocalInput()) holdDraft();
        else useExternalWriteStore.getState().shiftConflict(draft.draftKey!);
      } finally {
        stopWaiting = undefined;
        draftBase.reloading -= 1;
        if (!cancelled) setIsReloading(false);
      }
    };
    // 先行する保存の決着後、続く保存が版を取る前に照合する。
    if (!isExplicitReload && !editingTags) {
      void enqueueEntityWrite("codex", entry.id, reload);
    } else void reload();

    return () => {
      cancelled = true;
      // 照合中に閉じた下書きは、復元した下書きと同じく、送る前に保存先を確かめる。
      if (stopWaiting && comparingDraft && draftBase.retired) {
        for (const field of draftBase.edited) draftBase.restored.add(field);
      }
      stopWaiting?.();
    };
  }, [
    documentKey,
    documentStateKey,
    compareTagChange,
    draft.draftKey,
    draft.reloadNonce,
    draftBase,
    entry.id,
    readEntryForDraft,
    externalReloadNonce,
    readChangedReadingDraft,
    readComposition,
    replaceDraftFromEntry,
  ]);

  const persistTextPatch = useCallback(
    async (
      data: Parameters<typeof updateText>[1],
      context?: QuiescenceProviderFlushOptions,
    ) => {
      // content を捕捉した呼び手と同じ同期区間で hold を開く（EAR-12）。
      // `writeTailRef` の先行書込みを待つ間に打たれた step も hold に預かり、
      // 本文 snapshot の後に元の順で放流する。editor は read-only にならない。
      const capture =
        data.content !== undefined
          ? openOwnSaveCapture({
              projectId: entry.projectId,
              document: {
                projectId: entry.projectId,
                domain: "codex",
                entityType: "codex_entry",
                entityId: entry.id,
              },
            })
          : undefined;
      try {
        const outcome = await enqueueVersionedWrite(async (base) => {
          try {
            await draftBase.assertStillBased(data);
            // 書込み列や土台の照合を待つ間にも、概要の欄は作り直される。
            const read = summaryReadableRef.current;
            if (
              data.summary !== undefined &&
              read?.draft === data.summary &&
              !read.readable
            ) {
              read.deferred = true;
              throw new AlreadyNotifiedSaveError("Summary is not readable");
            }
            const result = await updateText(entry.id, data, {
              baseVersion: base.baseVersion,
              retryAfterTagChange: base.retryAfterTagChange,
              ...(typeof data.summary === "string" &&
              isEditableSummaryDraft(data.summary)
                ? { summaryForm: "stored" }
                : {}),
              ...(data.content !== undefined && timelapseDocumentRef.current
                ? { timelapseDocument: timelapseDocumentRef.current }
                : {}),
              ...(context?.preexistingDraft ? { preexistingDraft: true } : {}),
              ...(capture ? { ownSaveCapture: capture } : {}),
            });
            if (result.persisted) draftBase.wrote(data);
            return result;
          } finally {
            // api に届いた場合は内側で release 済み（冪等）。届かない経路
            // （store の早期 return、例外）の release の owner はここと下の finally。
            capture?.release();
          }
        }, data);
        if (!outcome.persisted) {
          throw new AlreadyNotifiedSaveError(
            `codex text save not persisted: ${entry.id}`,
            { cause: saveOutcomeCause(outcome) },
          );
        }
        return outcome;
      } finally {
        capture?.release();
      }
    },
    [draftBase, enqueueVersionedWrite, entry.id, entry.projectId, updateText],
  );

  const shownReadingsRef = useRef(readings);
  shownReadingsRef.current = readings;
  // DB の行と同じになった欄は、保存待ちと未保存の印から外す。
  const dropMatchedPending = useCallback(() => {
    if (queuedWritesRef.current > 0) return;
    const state = useCodexStore.getState();
    const row =
      state.selectedEntry?.id === entry.id
        ? state.selectedEntry
        : state.entries.find((item) => item.id === entry.id);
    if (!row) return;
    const next = withoutMatchedKeys(pendingStructuralPatchRef.current, row, {
      name: shownNameRef.current,
      readingsMatch:
        serializeReadings(shownReadingsRef.current) ===
        serializeReadings(parseReadings(row.readings)),
    });
    if (next === pendingStructuralPatchRef.current) return;
    pendingStructuralPatchRef.current = next;
    if (Object.keys(next).length === 0 && !hasUnsavedDraftRef.current()) {
      failedWriteRef.current = false;
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
    }
  }, [documentKey, entry.id]);

  const persistStructuralPatch = useCallback(
    (data: Parameters<typeof update>[1]) => {
      const patch = { ...data };
      pendingStructuralPatchRef.current = {
        ...pendingStructuralPatchRef.current,
        ...patch,
      };
      // 読み直しの間の構造の確定は、打鍵と同じに数える（当てずに帯を出す）。読み直しの行は、
      // この保存より前に読まれているので、まだ決着していないこの保存の値を含まない。
      if (draftBase.reloading > 0) {
        reloadEditGenerationRef.current += 1;
      }
      markDirty();
      // 本文を運ぶ保存だけが、保存前の版を渡さない。名前の保存も本文を運ばないので渡し、
      // その版を持つ未保存の中央は版だけを引き継ぐ。引き継がないと、名前の確定の直後から
      // 中央の保存が拒まれ続ける。改名の波及の前に、詳細欄の未保存（要約・メモ・本文）を
      // 先に保存し切る（handleNameBlur）ので、詳細欄の本文が中央の保存より後に版を進めて、
      // 波及が詳細欄の未保存の本文を上書きする、という並びは成り立たない。
      const write = enqueueVersionedWrite(async (base) => {
        const outcome = await update(entry.id, patch, base);
        // AI への指定が保存されなかった項目は、写しの元にしない（画面は新しい指定、DB は前の値）。
        if (patch.contextMode !== undefined) {
          if (outcome.persisted) clearEntryContextModeUnsaved(entry.id);
          else markEntryContextModeUnsaved(entry.id);
        }
        if (outcome.persisted) {
          if (typeof patch.name === "string") savedNameRef.current = patch.name;
          if (typeof patch.readings === "string") {
            readingsBaseRef.current = patch.readings;
          }
          draftBase.wrote(patch);
          const pending = { ...pendingStructuralPatchRef.current };
          for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
            if (Object.is(pending[key], patch[key])) {
              delete pending[key];
            }
          }
          pendingStructuralPatchRef.current = pending;
        }
        return outcome;
      }, patch);
      void write.then(dropMatchedPending, dropMatchedPending);
      return trackPendingEditorWrite(write);
    },
    [
      draftBase,
      dropMatchedPending,
      enqueueVersionedWrite,
      entry.id,
      markDirty,
      update,
    ],
  );

  useEffect(
    () => dropMatchedPending(),
    [
      dropMatchedPending,
      entry.name,
      entry.type,
      entry.aliases,
      entry.excludedAliases,
      entry.childrenBudget,
      entry.readings,
    ],
  );

  // A store refresh for the same id is commonly caused by one field finishing
  // its save. Replacing every draft from that refreshed row would discard
  // unsaved edits in the other fields, so only a document identity transition
  // initializes the draft. Explicit reload is handled separately above.
  useEffect(() => {
    if (previousEntryIdRef.current === entry.id) return;
    previousEntryIdRef.current = entry.id;
    setHeldReadingSurface(undefined);
    if (controlledActiveTab === undefined) {
      setInternalActiveTab(initialTab);
    }
    pendingStructuralPatchRef.current = {};
    editGenerationRef.current = 0;
    setSummaryOwner(captureSynopsisOwner(entry.projectId));
    replaceDraftFromEntry(entry);
  }, [controlledActiveTab, entry.id, entry, initialTab, replaceDraftFromEntry]);

  // AI への出し方は他の場所の変更に追従する。DB が hidden なのに別の値を見せない。
  useEffect(() => {
    if (pendingStructuralPatchRef.current.contextMode === undefined) {
      setContextMode((entry.contextMode as CodexContextMode) ?? "mentioned");
    }
  }, [entry.contextMode, setContextMode]);

  useEffect(() => {
    let cancelled = false;
    setTagsLoading(true);
    listEntryTags(entry.id)
      .then((tags) => {
        if (!cancelled) setSelectedTags(tags);
      })
      .catch(() => {
        if (!cancelled) toast.error(i18next.t("codex.store.loadFailed"));
      })
      .finally(() => {
        if (!cancelled) setTagsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entry.id, tagReloadNonce, hasSharedConflict]);

  useEffect(() => {
    if (!entry.sourceChatMessageId) {
      setSourceSessionTitle(null);
      return;
    }
    getSessionTitleForMessage(entry.sourceChatMessageId)
      .then(setSourceSessionTitle)
      .catch(() => setSourceSessionTitle(null));
  }, [entry.sourceChatMessageId]);

  // Auto-save: summary (1 second debounce)
  const summaryAutoSave = useAutoSave(
    useCallback(
      async (context?: QuiescenceProviderFlushOptions) => {
        const edit = pendingSummaryEdit.current;
        const summary = summaryRef.current;
        await persistTextPatch({ summary }, context);
        if (edit?.generation !== summaryGeneration.current) return;
        pendingSummaryEdit.current = null;
        // 保存後の行には別の書込みも混ざり得るので、この欄が送った値だけを使う。
        const { saved } = edit;
        if (!saved) return;
        if (saved.listed !== undefined) saved.listed = summary;
        if (saved.selected !== undefined) saved.selected = summary;
      },
      [persistTextPatch],
    ),
    1000,
  );
  const {
    schedule: scheduleSummarySave,
    cancel: cancelSummarySave,
    pause: pauseSummarySave,
    resume: resumeSummary,
    flush: flushSummarySave,
  } = summaryAutoSave;
  const resumeSummarySave = useCallback(() => {
    if (summaryReadableRef.current?.readable !== false) resumeSummary();
  }, [resumeSummary]);

  // Auto-save: content (2 second debounce)
  const contentAutoSave = useAutoSave(
    useCallback(
      async (context?: QuiescenceProviderFlushOptions) => {
        const content = contentRef.current;
        // The entry's project and the workspace of this save (DR-DA2B-R3).
        const revisionScope = captureWorkspaceWriteScope(entry.projectId);
        await persistTextPatch({ content }, context);
        bodySavedRef.current();
        try {
          const intervalMs =
            useSettingsStore.getState().getNumber("revision.autoInterval", 5) *
            60 *
            1000;
          if (shouldAutoRevision(entry.id, intervalMs)) {
            const rev = await createRevision({
              scope: revisionScope,
              entityType: "codex_entry",
              entityId: entry.id,
              content,
              snapshotType: "auto",
            });
            if (rev) {
              recordAutoRevision(entry.id);
              const keepCount = useSettingsStore
                .getState()
                .getNumber("revision.keepCount", 50);
              pruneRevisions(
                revisionScope,
                "codex_entry",
                entry.id,
                keepCount,
              ).catch(console.error);
            }
          }
        } catch (e) {
          debugLog.warn(
            "AutoSave",
            "revision failed (content saved)",
            errorDetail(e),
          );
        }
      },
      [
        entry.id,
        entry.projectId,
        persistTextPatch,
        shouldAutoRevision,
        recordAutoRevision,
      ],
    ),
    2000,
    { detachedOwner: () => `codex:${entry.id}` },
  );
  const {
    schedule: scheduleContentSave,
    cancel: cancelContentSave,
    pause: pauseContentSave,
    resume: resumeContentSave,
    flush: flushContentSave,
  } = contentAutoSave;

  // Auto-save: notes (2 second debounce)
  const notesAutoSave = useAutoSave(
    useCallback(
      async (context?: QuiescenceProviderFlushOptions) => {
        await persistTextPatch({ notes: notesRef.current }, context);
      },
      [persistTextPatch],
    ),
    2000,
  );
  const {
    schedule: scheduleNotesSave,
    cancel: cancelNotesSave,
    pause: pauseNotesSave,
    resume: resumeNotesSave,
    flush: flushNotesSave,
  } = notesAutoSave;

  useLayoutEffect(() => {
    if (hasExternalConflict || isReloading) {
      pauseSummarySave();
      pauseContentSave();
      pauseNotesSave();
    } else {
      resumeSummarySave();
      resumeContentSave();
      resumeNotesSave();
    }
    if (isReloading && !hasExternalConflict) {
      return () => {
        resumeSummarySave();
        resumeContentSave();
        resumeNotesSave();
      };
    }
  }, [
    documentKey,
    hasExternalConflict,
    isReloading,
    pauseContentSave,
    pauseNotesSave,
    pauseSummarySave,
    resumeContentSave,
    resumeNotesSave,
    resumeSummarySave,
  ]);

  // 中央が DB を読む前の保存（広い表示の中央と、タブの中央）。
  const flushOwnDrafts = async () => {
    // 外れた直後の DetailsTab の分は決着で集合から抜けるので、先に控える。
    const earlier = [...phaseBodyFlushesRef.current];
    // 要約とメモは失敗しても中央の本文を上書きしないので、待つだけ。
    await Promise.allSettled([flushSummarySave(), flushNotesSave()]);
    await flushContentSave();
    for (const flushPhase of new Set([
      ...earlier,
      ...phaseBodyFlushesRef.current,
    ])) {
      await flushPhase();
    }
    await writeTailRef.current;
  };
  const flushOwnDraftsRef = useRef(flushOwnDrafts);
  flushOwnDraftsRef.current = flushOwnDrafts;
  // タブの中央が読む前に待つ口。欄が外れた後の保存も、決着まで残る。
  useEffect(() => {
    // この保存に失敗した中央が戻り方を決めるので、タブを開く操作を記録する。
    watchOpenedTabs();
    return registerDetailBodySave("codex", entry.id, () =>
      flushOwnDraftsRef.current(),
    );
  }, [entry.id]);

  const {
    bodyHidden,
    bodyReadOnly,
    openInCentralTab,
    bodyWriteBlocked,
    bodyWriteBlockedRef,
    notifyBodySaved,
  } = useCenterBodyHandoff({
    entryId: entry.id,
    center,
    reloadToken: contentReloadToken,
    flushOwnDrafts,
    loadBodyAfterCenter: async () => {
      summaryGeneration.current += 1;
      // 遅れて保存する欄を書き切ってから読む。未保存の印は、ほかの項目の保存が
      // 着地すると消えるので当てにしない。
      const generation = editGenerationRef.current;
      const flushed = await Promise.allSettled([
        flushSummarySave(),
        flushNotesSave(),
      ]);
      // 手元の版より古い行は、本文にも欄にも当てずに読み直す。
      let latest: Awaited<ReturnType<typeof getCodexEntry>>;
      for (let attempt = 1; ; attempt += 1) {
        await writeTailRef.current;
        latest = await readEntryForDraft();
        await usePhaseStore.getState().loadPhasesForEntry(entry.id);
        if (!latest || latest.version >= loadedVersionRef.current) break;
        if (attempt === MAX_BODY_RELOADS) {
          throw new Error("codex entry stayed behind the editor version");
        }
      }
      return () => {
        if (!latest) return;
        // 詳細欄自身の印だけを見る（同じ本文を開くほかの editor は数えない）。
        const dirty =
          useEditorSessionStore.getState().dirtyEditorInstances[
            encodeDocumentKey(documentKey)
          ];
        // 書けなかった下書き、読む間に打った分、確定前の名前は DB に無い。
        const unsaved =
          nameDraftRef.current ||
          flushed.some((result) => result.status === "rejected") ||
          generation !== editGenerationRef.current;
        if (unsaved || dirty?.has(editorInstanceIdRef.current)) {
          // 欄を残して本文だけ替える。版は進めない（版は保存の通知で進む）。
          contentRef.current =
            !latest.content || latest.content === "{}" ? "" : latest.content;
          draftBase.load(latest, ["content"]);
        } else {
          // 版だけ進めて、ほかの欄の古い下書きで上書きしない。
          replaceDraftFromEntry(latest);
        }
        setBodyReloadToken((token) => token + 1);
      };
    },
    onCenterReady,
  });
  bodySavedRef.current = notifyBodySaved;

  // 保存できなかった下書きを、開き直した欄へ戻す（問 90）。
  const draftField = { entryId: entry.id, base: draftBase };
  useCodexFieldDraft({
    ...draftField,
    field: "summary",
    autoSave: summaryAutoSave,
    value: summaryRef,
    canRestore: () => !readOnly,
    show: (value) => {
      summaryGeneration.current += 1;
      setSummary(value);
      setSummaryFromBlankDoc(false);
      markDirty();
    },
  });
  useCodexFieldDraft({
    ...draftField,
    field: "content",
    autoSave: contentAutoSave,
    value: contentRef,
    // 中央が本文を持つ間は戻さない。
    canRestore: () =>
      !readOnly &&
      !bodyWriteBlockedRef.current &&
      !isCenterBodyClaimed("codex", entry.id),
    show: () => {
      setDraftTokens((tokens) => ({ ...tokens, content: tokens.content + 1 }));
      markDirty();
    },
  });
  useCodexFieldDraft({
    ...draftField,
    field: "notes",
    autoSave: notesAutoSave,
    value: notesRef,
    canRestore: () => !readOnly,
    show: (value) => {
      setNotes(value);
      setDraftTokens((tokens) => ({ ...tokens, notes: tokens.notes + 1 }));
      markDirty();
    },
  });

  const handleKeepMine = useCallback(async () => {
    const held = holdConflict(documentKey);
    const latest = await getCodexEntry(getCurrentProjectId(), entry.id);
    if (!latest) {
      throw new Error(`Codex entry '${entry.id}' no longer exists`);
    }
    await held.confirmRead();
    failedWriteRef.current = false;
    loadedEntryRef.current = latest;
    loadedVersionRef.current = latest.version;
    // 打った（戻した下書きの）欄で土台と違うものだけが手元の変更。ほかの本文の欄は
    // 書かず、後で書く時に保存先と照合する。
    const texts = {
      summary: summaryRef.current,
      content: contentRef.current,
      notes: notesRef.current,
    };
    const local = new Set<keyof typeof texts>();
    for (const field of ["summary", "content", "notes"] as const) {
      if (field === "content" && bodyWriteBlockedRef.current) continue;
      // `restored` は照合の印で、打った文の判定には使わない。
      if (draftBase.edited.has(field) && !draftBase.same(field, texts[field])) {
        local.add(field);
        draftBase.restored.delete(field);
      } else {
        draftBase.restored.add(field);
      }
    }
    if (!local.has("summary")) cancelSummarySave();
    // 中央が本文を持つ間の予約には触らない。
    if (!local.has("content") && !bodyWriteBlockedRef.current) {
      cancelContentSave();
    }
    if (!local.has("notes")) cancelNotesSave();

    // 一覧と選択中の行も読んだ行にする。別名の保存は、その名前を基準に読みを整理する。
    useCodexStore.setState((state) => ({
      entries: state.entries.map((row) =>
        row.id === latest.id ? latest : row,
      ),
      // 詳細欄は選択中の行を受ける。絞り込みで一覧に無い時は、これが基準になる。
      selectedEntry:
        state.selectedEntry?.id === latest.id ? latest : state.selectedEntry,
    }));
    // 未保存でない構造の欄は、読んだ行の値にする。以後の保存が古い一覧を送らない。
    const unsent = { ...pendingStructuralPatchRef.current };
    if (typeof unsent.readings === "string") {
      const merged = mergeReadings(
        parseReadings(readingsBaseRef.current),
        parseReadings(unsent.readings),
        parseReadings(latest.readings),
      );
      unsent.readings = serializeReadings(merged);
      pendingStructuralPatchRef.current = unsent;
      setRawReadings(unsent.readings);
    }
    const typedName = nameDraftRef.current?.value;
    const typing =
      typedName !== undefined && typedName !== savedNameRef.current;
    showStructural(latest, typing ? { ...unsent, name: typedName } : unsent);

    const pendingStructuralPatch = pendingStructuralPatchRef.current;
    if (Object.keys(pendingStructuralPatch).length > 0) {
      const outcome = await persistStructuralPatch(pendingStructuralPatch);
      if (!outcome.persisted) {
        throw new AlreadyNotifiedSaveError(
          `codex structural save not persisted: ${entry.id}`,
          { cause: saveOutcomeCause(outcome) },
        );
      }
    }

    // 構造の保存が共有の未保存の印を消すので、書く欄があれば付け直す。
    if (local.size > 0) {
      markDirty();
    } else if (
      !hasUnsavedDraftRef.current() &&
      Object.keys(pendingStructuralPatchRef.current).length === 0
    ) {
      useEditorSessionStore
        .getState()
        .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
    }
    if (bodyWriteBlockedRef.current) {
      // 本文は中央が持つ。中央が版を取り直す前に要約とメモを書き切る。後から
      // 書くと版が進み、中央の保存が拒まれる。
      const summary = summaryRef.current;
      const notes = notesRef.current;
      const saveSummary =
        local.has("summary") && summaryReadableRef.current?.readable !== false;
      const texted = {
        ...(saveSummary && { summary }),
        ...(local.has("notes") && { notes }),
      };
      if (Object.keys(texted).length > 0) await persistTextPatch(texted);
      // 書けた分の予約だけを捨てる（失敗した時と、待つ間の入力は予約に残る）。
      if (saveSummary && summaryRef.current === summary) {
        cancelSummarySave();
      }
      if (local.has("notes") && notesRef.current === notes) cancelNotesSave();
      // 待つ間に打った欄が未保存なら、書いた欄の保存が消した印を付け直す。予約が
      // 残っていなければ消す（直接の保存は、取り消す前の予約があるので消さない）。
      if (hasUnsavedDraftRef.current()) markDirty();
      else if (Object.keys(pendingStructuralPatchRef.current).length === 0) {
        useEditorSessionStore
          .getState()
          .setDocumentDirty(documentKey, false, editorInstanceIdRef.current);
      }
      // 要約とメモの保存を待つ間に、帯の出ない書込みが通り過ぎた可能性がある。
      await held.confirmRead();
      await keepMineInStandaloneEditor(documentKey);
      return;
    }
    if (local.has("summary")) scheduleSummarySave();
    if (local.has("content")) scheduleContentSave();
    if (local.has("notes")) scheduleNotesSave();
  }, [
    cancelContentSave,
    bodyWriteBlockedRef,
    cancelNotesSave,
    cancelSummarySave,
    documentKey,
    draftBase,
    persistTextPatch,
    entry.id,
    markDirty,
    persistStructuralPatch,
    scheduleContentSave,
    scheduleNotesSave,
    scheduleSummarySave,
    showStructural,
  ]);

  cancelTextSavesRef.current = () => {
    cancelSummarySave();
    cancelContentSave();
    cancelNotesSave();
  };
  copySourceRef.current = {
    read: () => {
      const pending = pendingStructuralPatchRef.current;
      const unsent: Record<string, unknown> = {};
      for (const key of [
        "type",
        "name",
        "aliases",
        "excludedAliases",
        "childrenBudget",
      ] as const) {
        if (pending[key] !== undefined) unsent[key] = pending[key];
      }
      const typed = nameDraftRef.current?.value.trim();
      if (typed && typed !== savedNameRef.current) unsent.name = typed;
      if (
        summaryAutoSave.status() !== "clean" &&
        !draftBase.same("summary", summaryRef.current)
      ) {
        unsent.summary = summaryDisplay(summaryRef.current);
      }
      return unsent as UnsentCopyFields;
    },
    flush: () => flushSummarySave({ editorStaysOpen: true }),
    summaryEdited: () => draftBase.edited.has("summary"),
    restoredDraft: () => draftBase.restored.has("summary"),
  };
  useEffect(
    () =>
      registerEntryCopySource(entry.id, {
        read: () => copySourceRef.current.read(),
        flush: () => copySourceRef.current.flush(),
        summaryEdited: () => copySourceRef.current.summaryEdited(),
        restoredDraft: () => copySourceRef.current.restoredDraft(),
      }),
    [entry.id],
  );

  hasUnsavedDraftRef.current = () =>
    (
      [
        ["summary", summaryAutoSave, summaryRef],
        ["content", contentAutoSave, contentRef],
        ["notes", notesAutoSave, notesRef],
      ] as const
    ).some(([field, autoSave, value]) => {
      const status = autoSave.status();
      // 「保存中」は書いた後の版づくりの間も続くので、保存した値と違う時だけ数える。
      return (
        status === "unsaved" ||
        (status === "saving" && !draftBase.same(field, value.current))
      );
    }) || Object.keys(pendingStructuralPatchRef.current).length > 0;

  const handleTypeChange = async (newType: CodexEntryType) => {
    setType(newType);
    await persistStructuralPatch({ type: newType });
  };

  /**
   * 改名の波及の前に、保存し切るもの。1 つでも失敗したら reject する。
   * - 詳細欄の要約・メモ・本文の下書き。本文は、中央が書く間（bodyWriteBlocked）は詳細欄が
   *   書かない。`flushOwnDrafts`（中央への受け渡し）は要約とメモの失敗を捨て、
   *   `writeTailRef` は失敗を飲むので、どちらも使わず、各 flush の結果を見る。
   * - 自項目の中央（EditorPane）の未保存。登録が無ければ何もしない。失敗は reject する。
   *   canSave を渡す形（AutoSave の flush を通る形）で呼ぶ：渡さない形は保存の後も debounce
   *   の timer を残し、波及の適用の後の再読込でその timer が古い版の保存を撃って拒否される。
   *   波及の準備（prepareRenamePropagation）自身の flush は、場面など他の面の失敗を捨てる。
   */
  const saveDraftsBeforeRenamePropagation = async () => {
    const drafts = await Promise.allSettled([
      flushSummarySave(),
      flushNotesSave(),
      bodyWriteBlockedRef.current ? Promise.resolve() : flushContentSave(),
    ]);
    for (const draft of drafts) {
      if (draft.status === "rejected") throw draft.reason;
    }
    await saveDocument(documentKey, () => true);
  };

  const handleNameBlur = async () => {
    nameDraftRef.current = null;
    const trimmed = name.trim();
    // Read the live current name from the store, not the `entry` prop: the prop
    // can lag a prior rename, which would make oldName the name from two edits
    // ago. `update` keeps the store entry current, so this is always the value
    // the user is editing away from.
    const currentName =
      useCodexStore.getState().entries.find((e) => e.id === entry.id)?.name ??
      entry.name;
    if (trimmed && trimmed !== currentName) {
      // 読み直しの間の確定は打鍵と同じに数える（当てずに帯を出す）。数えないと、古い版で
      // 拒まれた名前が読んだ値に置き換わって消える。
      if (draftBase.reloading > 0) reloadEditGenerationRef.current += 1;
      const oldName = currentName;
      // Warn if another entry already uses the new name (as name or alias):
      // both entries then match the same string, so future codex matching — and
      // any prose rewritten to this name — becomes ambiguous.
      const collision = useCodexStore
        .getState()
        .entries.find(
          (e) =>
            e.id !== entry.id &&
            (e.name === trimmed || parseAliases(e.aliases).includes(trimmed)),
        );
      if (collision) {
        toast.warning(
          i18next.t("codex.detail.duplicateName", { name: trimmed }),
        );
      }
      // 読みは表記をキーにするマップなので、改名で name キーを追随させる
      // (docs/Grimodex_IME連携設計書.md §3.1)。name 更新と同一パッチにして
      // undo が name/readings を lockstep で巻き戻すようにする。
      const renamed = renamedReadings(
        readingColumn,
        oldName,
        trimmed,
        aliasValues === null ? null : aliases,
      );
      let named: VersionedSaveOutcome;
      try {
        named = await persistStructuralPatch({
          name: trimmed,
          ...(renamed !== undefined ? { readings: renamed } : {}),
        });
      } catch (e) {
        console.error("[codexRename] name save failed", e);
        return;
      }
      // 名前が保存されていない（版の拒否など。通知は update が出している）。旧名のままの
      // 項目を、新名の波及の対象にしない。`pendingStructuralPatchRef` の name・readings は
      // 残す：別の保存は自分の欄だけを送るので、名前が黙って通るのは Keep Mine の再送
      // （作者が選ぶ）だけで、外すと画面の新名が保存される道を失う。
      if (!named.persisted) return;
      if (renamed !== undefined) setRawReadings(renamed);
      // 波及の前に、詳細欄と自項目の中央の未保存を保存し切る。DB が今の画面の本文に
      // 追いついていないと、旧名の出現を取りこぼし、適用が打った文を置き換えて消す。
      try {
        await saveDraftsBeforeRenamePropagation();
      } catch (e) {
        console.error("[codexRename] draft save failed", e);
        // 保存の失敗の通知は保存した側が出している。名前は変わっているので、波及だけ
        // 行わないことを 1 回伝える。
        toast.warning(i18next.t("codex.rename.draftSaveFailed"));
        return;
      }
      // Offer to propagate the rename to plain-text occurrences (Item C).
      // id-keyed references (@mentions, relations, pins, AI context) already
      // follow automatically; this covers prose / free-text the matcher finds.
      try {
        const result = await prepareRenamePropagation({
          projectId: getCurrentProjectId(),
          entryId: entry.id,
          oldName,
          newName: trimmed,
        });
        if (result.occurrences.length > 0) {
          useRenamePropagationStore.getState().open({
            entryId: entry.id,
            oldName,
            newName: trimmed,
            result,
          });
        }
      } catch (e) {
        console.error("[codexRename] prepare failed", e);
      }
    } else {
      dropMatchedPending();
    }
  };

  const handleContextModeChange = async (mode: CodexContextMode) => {
    setContextMode(mode);
    await persistStructuralPatch({ contextMode: mode });
  };

  const handleAliasesChange = async (newAliases: unknown[]) => {
    // 別名の追加/削除/変更に readings のキーを追随させる (孤児剪定・単一リネーム移送)。
    // name 成分は readings のキーである **確定済み** name を使う (ローカルの未コミット
    // rename を混ぜると旧 name の読みが孤児剪定で消える。改名は handleNameBlur が担当)。
    const committedName =
      useCodexStore.getState().entries.find((e) => e.id === entry.id)?.name ??
      entry.name;
    const oldSurfaces = surfacesForEntry(committedName, aliases);
    const newSurfaces = surfacesForEntry(
      committedName,
      displayAliases(newAliases),
    );
    const reconciled = serializeReadings(
      reconcileReadingKeys(readings, oldSurfaces, newSurfaces),
    );
    // 別名の列が読めない時は、古い表記を判定できないので読みを動かさない。
    const readingsChanged =
      aliasValues !== null &&
      readingColumn &&
      reconciled !== serializeReadings(readings);
    // 作者が編集した列は、画面に出ている文字の列として保存する（数値・真偽値も文字に直す）。
    const raw = JSON.stringify(displayAliases(newAliases));
    setRawAliases(raw);
    if (readingsChanged) setRawReadings(reconciled);
    await persistStructuralPatch({
      aliases: raw,
      ...(readingsChanged ? { readings: reconciled } : {}),
    });
  };

  const handleReadingsChange = async (next: ReadingMap) => {
    if (!readingColumn) return;
    const raw = serializeReadings(next);
    setRawReadings(raw);
    await persistStructuralPatch({ readings: raw });
  };

  const handlePrimaryReadingCommit = async (rawReading: string) => {
    const surface = name.trim();
    if (!surface) return;

    const primary = rawReading.trim();
    const current = readings[surface] ?? [];
    const alternates = current
      .slice(1)
      .map((reading) => reading.trim())
      .filter(
        (reading, index, all) =>
          reading.length > 0 &&
          reading !== primary &&
          all.indexOf(reading) === index,
      );
    const nextForSurface = primary ? [primary, ...alternates] : alternates;
    const next = { ...readings };
    if (nextForSurface.length > 0) {
      next[surface] = nextForSurface;
    } else {
      delete next[surface];
    }

    if (serializeReadings(next) === serializeReadings(readings)) return;
    await handleReadingsChange(next);
  };

  const rememberReadingDraft = (target: EventTarget) => {
    if (!(target instanceof HTMLInputElement)) return;
    if (target.matches('[data-testid="codex-hero-reading-input"]')) {
      const representative =
        readings[name]?.find((value) => value.trim())?.trim() ??
        deriveReading(name);
      readingDraftRef.current = {
        input: target,
        initialValue: representative ?? "",
        isReplacedBy: (latest, displayedName) =>
          displayedName !== name ||
          (parseReadings(latest.readings)[name]?.[0] ?? deriveReading(name)) !==
            representative,
      };
      return;
    }
    const surface = target.closest<HTMLElement>("[data-reading-surface]")
      ?.dataset.readingSurface;
    if (surface !== undefined) {
      readingDraftRef.current = {
        input: target,
        initialValue: "",
        isReplacedBy: (latest, displayedName) =>
          !surfacesForEntry(
            displayedName,
            detailAliases(latest.aliases).labels,
          ).includes(surface),
      };
    }
  };

  const finishReadingDraft = (target: EventTarget) => {
    if (readingDraftRef.current?.input !== target) return;
    readingDraftRef.current = null;
    setHeldReadingSurface(undefined);
  };

  // entry.type (slug) を表示用カテゴリラベルへ。AI 読み推定の曖昧性解消ヒント。
  const resolveCategoryLabel = useCallback((): string => {
    const ct = useCodexStore
      .getState()
      .types.find((t) => t.slug === entry.type);
    return ct?.label ?? entry.type;
  }, [entry.type]);

  const estimateBlockedHidden = isCodexContextModeHiddenFromAi(contextMode);

  // 指定表記のうち漢字を含み読み未設定のものを AI 推定し、readings へ即マージ保存する。
  // 既存の読みは上書きしない (ユーザー編集を尊重)。fire-and-forget で UI を止めない。
  const estimateReadingsFor = useCallback(
    async (targetSurfaces: string[], base: ReadingMap) => {
      if (!showReadings) return;
      // hidden（AI に秘匿）の項目の名前・別名は AI へ送らない。読みは作者が手で入れる。
      if (estimateBlockedHidden) return;
      const need = targetSurfaces.filter(
        (s) => needsAiReading(s) && !(base[s]?.length ?? 0),
      );
      if (need.length === 0) return;
      setEstimatingReadings(true);
      let m: Awaited<ReturnType<typeof inferReadings>>;
      try {
        // base は公開でも、Phase が hidden にする項目は `inferReadings` が送信前に落とす
        // （DR-MP4-41）。落ちた空の結果を「モデル設定の不具合」と誤って伝えないよう、AI を
        // 呼ぶ前に同じ判定で確かめ、hidden なら秘匿の案内を出して終える。
        const hiddenIds = await listYomiHiddenIds([entry.id], entry.projectId);
        if (hiddenIds.has(entry.id)) {
          toast.info(i18next.t("codex.readings.estimateHidden"));
          return;
        }
        m = await inferReadings([
          { id: entry.id, category: resolveCategoryLabel(), surfaces: need },
        ]);
      } catch (error) {
        toast.error(i18next.t("codex.readings.estimateFailed"), {
          description: rootCause(error),
        });
        debugLog.error("CodexReading", "estimate failed", errorDetail(error));
        return;
      } finally {
        setEstimatingReadings(false);
      }
      const results = m.get(entry.id);
      if (!results?.length) {
        // 空の結果は黙って終わらせない（hidden の再判定による空も区別できないため同じ文言）。
        toast.warning(i18next.t("codex.readings.estimateNoResult"));
        return;
      }
      // 最新の永続 readings (store が真実源) へ非破壊マージする。AI 応答待ちの間に
      // 入った編集を保つため base ではなく store の現値を起点にする。
      const storeEntry = useCodexStore
        .getState()
        .entries.find((e) => e.id === entry.id);
      const latest = parseReadingColumn(storeEntry?.readings)?.readings;
      if (!latest) return;
      // AI 応答が遅れて到達する間に改名/別名削除/undo で表記が消えている場合、
      // もはやエントリの表記でない読みを書くと孤児キー＋不要な履歴 push になる。
      // 現行表記の集合に含まれる surface だけ採用する。
      const currentSurfaces = new Set(
        surfacesForEntry(
          storeEntry?.name,
          detailAliases(storeEntry?.aliases).labels,
        ),
      );
      const next = { ...latest };
      let changed = false;
      for (const { surface, yomi } of results) {
        if (!currentSurfaces.has(surface)) continue;
        if (!(next[surface]?.length ?? 0)) {
          next[surface] = [yomi];
          changed = true;
        }
      }
      if (!changed) return;
      const raw = serializeReadings(next);
      setRawReadings(raw);
      await persistStructuralPatch({ readings: raw });
    },
    [
      entry.id,
      entry.projectId,
      estimateBlockedHidden,
      persistStructuralPatch,
      resolveCategoryLabel,
      showReadings,
    ],
  );

  const handleEstimateReadings = () => {
    void estimateReadingsFor(surfacesForEntry(name, aliases), readings);
  };

  const handleExcludedAliasesChange = async (newExcluded: unknown[]) => {
    const raw = JSON.stringify(displayAliases(newExcluded));
    setRawExcludedAliases(raw);
    await persistStructuralPatch({ excludedAliases: raw });
  };

  const handleSummaryReadState = (draft: SummaryDraft, readable: boolean) => {
    const previous = summaryReadableRef.current;
    if (previous?.draft === draft && previous.readable === readable) return;
    summaryReadableRef.current = { draft, readable };
    if (!readable) {
      pauseSummarySave();
    } else if (previous?.readable === false) {
      // 照合後に送らず止めた分にはタイマーが残っていない。
      if (
        previous.deferred &&
        previous.draft === draft &&
        summaryAutoSave.status() === "unsaved"
      )
        scheduleSummarySave();
      if (!hasExternalConflict && !isReloading) resumeSummarySave();
    }
  };

  const handleSummaryChange = (value: SummaryDraft) => {
    summaryGeneration.current += 1;
    pendingSummaryEdit.current = { generation: summaryGeneration.current };
    handleSummaryReadState(value, true);
    reloadEditGenerationRef.current += 1;
    setSummary(value);
    setSummaryFromBlankDoc(false);
    summaryRef.current = value;
    draftBase.edited.add("summary");
    markDirty();
    scheduleSummarySave();
  };

  const prepareSummaryGeneration = (canUseEntry: () => boolean) => {
    const generation = summaryGeneration.current;
    // 他欄の保存でも版は進むため、一覧と選択行の概要だけを照合する。
    const savedSummaries = () => {
      const { entries, selectedEntry } = useCodexStore.getState();
      const matches = (row: CodexEntry) =>
        row.id === entry.id && row.projectId === entry.projectId;
      return {
        listed: entries.find(matches)?.summary,
        selected:
          selectedEntry && matches(selectedEntry)
            ? selectedEntry.summary
            : undefined,
      };
    };
    const saved = savedSummaries();
    const canSend = () => {
      const current = savedSummaries();
      const read = summaryReadableRef.current;
      return (
        generation === summaryGeneration.current &&
        draftBase.reloading === 0 &&
        current.listed === saved.listed &&
        current.selected === saved.selected &&
        !readOnly &&
        useCodexStore.getState().previewPhaseByEntry[entry.id] == null &&
        read?.readable === true &&
        read.draft === summaryRef.current &&
        isEditableSummaryDraft(read.draft) &&
        !readComposition().isComposing &&
        canUseEntry()
      );
    };
    if (!canSend()) return null;
    const edit = pendingSummaryEdit.current;
    if (edit?.generation === generation) edit.saved = saved;
    return {
      canSend,
      receive(generated: string) {
        if (!canSend()) return;
        const plain = summaryLF(generated);
        if (summaryDisplay(summaryRef.current) === plain) return;
        handleSummaryChange(generatedSummaryDraft(plain));
      },
    };
  };

  const handleContentChange = (
    content: string,
    timelapseDocument?: TimelapseDocumentRef,
  ) => {
    reloadEditGenerationRef.current += 1;
    contentRef.current = content;
    timelapseDocumentRef.current = timelapseDocument;
    draftBase.edited.add("content");
    markDirty();
    scheduleContentSave();
  };

  const handleNotesChange = (notes: string) => {
    reloadEditGenerationRef.current += 1;
    setNotes(notes);
    notesRef.current = notes;
    draftBase.edited.add("notes");
    markDirty();
    scheduleNotesSave();
  };

  const handleChildrenBudgetChange = (preset: ChildrenBudgetPreset) => {
    setChildrenBudget(preset);
    void persistStructuralPatch({ childrenBudget: preset });
  };

  const draftEntry: CodexEntry = {
    ...entry,
    type,
    name,
    content: contentRef.current,
    notes,
    contextMode,
    aliases: rawAliases,
    excludedAliases: rawExcludedAliases,
    readings: rawReadings ?? "{}",
    childrenBudget,
    icon,
  };

  // 選び直す時点の欄の値を、一覧の行と同じ形にして照合する（概要は出典の印まで比べる）。
  useImperativeHandle(
    matchesDetail,
    () => (row: CodexEntry) =>
      !bodyWriteBlocked &&
      !isReloading &&
      !hasExternalConflict &&
      !readChangedReadingDraft() &&
      shallow(
        {
          ...draftEntry,
          summary: summaryRef.current,
          content: contentRef.current,
          notes: notesRef.current,
        },
        {
          ...row,
          summary: summaryDraftFromStored(row.summary),
          content: row.content === "{}" ? "" : row.content,
          notes: row.notes === "{}" ? "" : (row.notes ?? ""),
          readings: row.readings ?? "{}",
        },
      ),
  );

  const leadingAction = onBack ? (
    <button
      type="button"
      data-testid="codex-back-button"
      onClick={onBack}
      className="rounded p-1.5 text-muted-foreground hover:bg-accent"
      title={i18next.t("codex.detail.back")}
    >
      <ArrowLeft className="h-3.5 w-3.5" />
    </button>
  ) : null;

  const topActions = (
    <>
      <button
        type="button"
        data-testid="codex-detail-history"
        onClick={() =>
          useRevisionStore
            .getState()
            .openHistory("codex_entry", entry.id, contentRef.current)
        }
        className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
        title={i18next.t("editor.status.revisionHistory", "Revision History")}
      >
        <Clock className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        data-testid="codex-detail-delete"
        onClick={() => onDelete(entry.id)}
        className="rounded p-1.5 text-destructive hover:bg-destructive/10"
        title={i18next.t("common.delete")}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </>
  );

  return (
    <div
      ref={detailRef}
      data-testid="codex-detail-content"
      className="flex h-full flex-col"
      onChangeCapture={({ target }) => rememberReadingDraft(target)}
      onCompositionStartCapture={({ target }) => rememberReadingDraft(target)}
      onBlurCapture={({ target }) => finishReadingDraft(target)}
      onKeyDownCapture={({ target, key, nativeEvent }) => {
        if (!nativeEvent.isComposing && (key === "Enter" || key === "Escape")) {
          finishReadingDraft(target);
        }
      }}
    >
      <ExternalEditConflictBanner
        nodeId={entry.id}
        documentKey={draftConflictKey ?? documentKey}
        editorInstanceId={editorInstanceIdRef.current}
        // 共有の帯で保持を選んだ時も、下書きの衝突を残さない。
        onKeepMine={async () => {
          const savedName = savedNameRef.current;
          const draftName = nameDraftRef.current?.value ?? savedName;
          if (
            draftConflictKey &&
            !hasUnsavedDraftRef.current() &&
            draftName === savedName &&
            !readChangedReadingDraft()
          ) {
            const { bumpReloadNonce } = useExternalWriteStore.getState();
            setIsReloading(true);
            return bumpReloadNonce(draftConflictKey);
          }
          await handleKeepMine();
          draft.drop();
        }}
      />
      {readOnly && <CodexEditLockBanner />}
      <CodexEntryHeader
        entry={draftEntry}
        name={name}
        type={type}
        icon={icon}
        aliases={aliases}
        aliasValues={aliasValues}
        readings={readings}
        showReading={showReadings}
        selectedTags={selectedTags}
        tagsLoading={tagsLoading}
        onNameChange={(value) => {
          nameDraftRef.current = { value };
          setName(value);
        }}
        onNameCommit={() => void handleNameBlur()}
        onPrimaryReadingCommit={(reading) =>
          void handlePrimaryReadingCommit(reading)
        }
        onTypeChange={(newType) => void handleTypeChange(newType)}
        onIconChange={(newIcon) => {
          setIcon(newIcon);
          void persistStructuralPatch({ icon: newIcon as never });
        }}
        onAliasesChange={(a) => void handleAliasesChange(a)}
        onOpenReadings={() => handleTabChange("tracking")}
        onTagsChange={(tags, meta) => {
          if (meta?.version !== undefined) {
            reflectCodexTagWrite(
              entry.id,
              meta.version,
              meta.saved ? tags : null,
            );
            // タグだけの確定は、名前の入力中や詳細の保存待ちでも版だけ引き継げる。
            if (
              previousEntryIdRef.current === entry.id &&
              loadedVersionRef.current + 1 === meta.version
            ) {
              acceptStoredVersion(meta.version);
            }
            if (!meta.saved) return;
          }
          if (previousEntryIdRef.current === entry.id) {
            setSelectedTags(
              [...tags].sort((a, b) => a.name.localeCompare(b.name)),
            );
          }
        }}
        leadingAction={leadingAction}
        topActions={topActions}
      />

      {/* Tab bar */}
      <div className="mt-[22px] px-7">
        <DetailTabs
          tabs={getTabs().map((tab) =>
            tab.id === "consistency"
              ? {
                  ...tab,
                  marker: (
                    <ImpactPendingTabMarker
                      entryId={entry.id}
                      refreshKey={`${activeTab}:${entry.updatedAt}`}
                    />
                  ),
                }
              : tab,
          )}
          activeTab={activeTab}
          onTabChange={handleTabChange}
        />
      </div>

      {/* Tab content */}
      <div className="flex-1 overflow-y-auto px-3 py-3 gx-corner-scroll">
        {activeTab === "details" && (
          <DetailsTab
            entry={draftEntry}
            summaryOwner={summaryOwner}
            draftContextModeRef={draftContextModeRef}
            summary={summary}
            summaryReloadToken={summaryReloadToken}
            summaryFromBlankDoc={summaryFromBlankDoc}
            onSummaryChange={handleSummaryChange}
            onSummaryReadState={handleSummaryReadState}
            prepareSummaryGeneration={prepareSummaryGeneration}
            onContentChange={handleContentChange}
            onExternalSync={(content) => {
              contentRef.current = content;
            }}
            contentReloadToken={contentReloadToken + draftTokens.content}
            readOnly={readOnly}
            onOpenTimeline={() => handleTabChange("timeline")}
            bodyHidden={bodyHidden}
            bodyWriteBlocked={bodyWriteBlocked}
            bodyReadOnly={bodyReadOnly}
            openInCentralTab={openInCentralTab}
            bodyReloadToken={bodyReloadToken}
            phaseBodyFlushes={phaseBodyFlushesRef.current}
            onBodySaved={notifyBodySaved}
          />
        )}
        {activeTab === "relations" && (
          <RelationsTab
            entry={entry}
            childrenBudget={childrenBudget}
            onChildrenBudgetChange={handleChildrenBudgetChange}
          />
        )}
        {activeTab === "tracking" && (
          <TrackingTab
            contextMode={contextMode}
            excludedAliases={excluded.labels}
            excludedAliasValues={excluded.values}
            surfaces={surfacesForEntry(
              name,
              heldReadingSurface ? [...aliases, heldReadingSurface] : aliases,
            )}
            readings={readings}
            onContextModeChange={(mode) => void handleContextModeChange(mode)}
            onExcludedAliasesChange={(e) => void handleExcludedAliasesChange(e)}
            onReadingsChange={(next) => void handleReadingsChange(next)}
            onEstimateReadings={handleEstimateReadings}
            estimatingReadings={estimatingReadings}
            estimateBlockedHidden={estimateBlockedHidden}
            showReadings={showReadings}
            projectId={entry.projectId}
            entryId={entry.id}
          />
        )}
        {activeTab === "mentions" && (
          <MentionsTab
            entry={draftEntry}
            sourceSessionTitle={sourceSessionTitle}
          />
        )}
        {activeTab === "research" && (
          <ResearchTab
            notes={notes}
            onNotesChange={handleNotesChange}
            reloadToken={contentReloadToken + draftTokens.notes}
            readOnly={readOnly}
          />
        )}
        {activeTab === "timeline" && (
          <TimelineTab
            entry={draftEntry}
            baseSummary={summaryDisplay(summary)}
          />
        )}
        {activeTab === "foreshadow" && (
          <ForeshadowTab codexEntryId={entry.id} />
        )}
        {activeTab === "consistency" && (
          <ConsistencyTab
            codexEntryId={entry.id}
            impactRefreshKey={entry.updatedAt}
          />
        )}
      </div>
    </div>
  );
}
