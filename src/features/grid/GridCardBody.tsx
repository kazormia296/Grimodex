import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ChevronDown, ChevronUp, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { parseBeatPreview } from "./parseBeatPreview";
import { InlineSynopsisEditor } from "@/features/editor/InlineSynopsisEditor";
import {
  editUnplacedBeatFromGrid,
  loadBeatTextById,
} from "@/features/editor/beat/editUnplacedBeatFromGrid";
import { withGridBeatWriteNotice } from "@/features/editor/beat/gridBeatWriteNotice";
import type { UnplacedBeat } from "@/features/editor/beat/unplacedBeatsStore";
import { getConfirmedGridBeat } from "@/features/editor/beat/unplacedBeatBasis";
import { useGridStore } from "./gridStore";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import { useLatestValueDraftController } from "@/application/lifecycle/latestValueDraftController";
import {
  useGridBeatConflicts,
  useGridBeatDraft,
} from "@/features/editor/beat/gridBeatMutationQueue";
import {
  blockGridBeatEditing,
  gridBeatScope,
} from "@/features/editor/inlineAi/inlineAiPeerGuard";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { useProjectStore } from "@/features/project/projectStore";
import { subscribeCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { QuiescenceParticipantFlushOptions } from "@/application/lifecycle/quiescenceParticipants";
import { toast } from "sonner";

type Tab = "beat" | "synopsis";

const BEAT_VISIBLE_LIMIT = 3;
/** Heuristic threshold for "long" synopsis. Card width ~260px × 11px font →
 *  roughly 30 chars/line; 4 lines ≈ 120 chars. We add a small margin so we
 *  don't toggle for content that just barely fills the clamp. */
const SYNOPSIS_LONG_THRESHOLD = 140;
const SYNOPSIS_CLAMP_CLASS = "line-clamp-4";

interface Props {
  nodeId: string;
  synopsis: string | null;
  unplacedBeatPreview: string | null;
  unplacedBeatIds?: string[];
  placedBeatPreview?: string | null;
  showSynopsis: boolean;
  showBeats: boolean;
  compact?: boolean;
  onEditingChange?: (editing: boolean) => void;
  beatEditingDisabled?: boolean;
  /** Called when the empty Beat tab's "+ Beat を追加" prompt is clicked. */
  onRequestAddBeat?: () => void;
}

interface DisplayBeat {
  key: string;
  kind: "placed" | "unplaced";
  text: string;
  unplacedIndex?: number;
  beatId?: string;
}

export function GridCardBody({
  nodeId,
  synopsis,
  unplacedBeatPreview,
  unplacedBeatIds,
  placedBeatPreview = null,
  showSynopsis,
  showBeats,
  compact,
  onEditingChange,
  onRequestAddBeat,
  beatEditingDisabled = false,
}: Props) {
  const { t } = useTranslation();

  const placedBeats = parseBeatPreview(placedBeatPreview) ?? [];
  const unplacedBeats = parseBeatPreview(unplacedBeatPreview) ?? [];
  const displayBeats: DisplayBeat[] = [
    ...placedBeats.map((text, i) => ({
      key: `p-${i}`,
      kind: "placed" as const,
      text,
    })),
    ...unplacedBeats.map((text, i) => ({
      key: `u-${i}`,
      kind: "unplaced" as const,
      text,
      unplacedIndex: i,
      beatId: unplacedBeatIds?.[i],
    })),
  ];
  const hasBeats = displayBeats.length > 0;
  const hasSynopsis = !!synopsis?.trim();

  const beatTabVisible = showBeats;
  const synopsisTabVisible = showSynopsis;
  const tabCount = (beatTabVisible ? 1 : 0) + (synopsisTabVisible ? 1 : 0);

  const cardTabMode = useGridStore((s) => s.cardTabMode);
  const setCardTabMode = useGridStore((s) => s.setCardTabMode);
  const synopsisExpanded = useGridStore((s) =>
    s.expandedSynopsisIds.has(nodeId),
  );
  const toggleSynopsisExpanded = useGridStore((s) => s.toggleSynopsisExpanded);

  const [beatsExpanded, setBeatsExpanded] = useState(false);
  const editingSourceCountRef = useRef(0);
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;
  const handleChildEditingChange = useCallback((editing: boolean) => {
    const previousCount = editingSourceCountRef.current;
    const nextCount = editing
      ? previousCount + 1
      : Math.max(0, previousCount - 1);
    editingSourceCountRef.current = nextCount;
    if (previousCount === 0 && nextCount > 0) {
      onEditingChangeRef.current?.(true);
    } else if (previousCount > 0 && nextCount === 0) {
      onEditingChangeRef.current?.(false);
    }
  }, []);
  const endAllChildEditing = useCallback(() => {
    if (editingSourceCountRef.current === 0) return;
    editingSourceCountRef.current = 0;
    onEditingChangeRef.current?.(false);
  }, []);

  useEffect(() => () => endAllChildEditing(), [endAllChildEditing]);

  // Per-card default (used when global mode === "auto").
  const localDefault: Tab | null =
    beatTabVisible && hasBeats
      ? "beat"
      : synopsisTabVisible
        ? "synopsis"
        : beatTabVisible
          ? "beat"
          : null;

  const [localTab, setLocalTab] = useState<Tab | null>(localDefault);

  // If toggles change such that current local tab disappears, snap to a valid one.
  useEffect(() => {
    if (localTab === "beat" && !beatTabVisible) {
      setLocalTab(synopsisTabVisible ? "synopsis" : null);
    } else if (localTab === "synopsis" && !synopsisTabVisible) {
      setLocalTab(beatTabVisible ? "beat" : null);
    } else if (localTab === null && (beatTabVisible || synopsisTabVisible)) {
      setLocalTab(localDefault);
    }
  }, [localTab, beatTabVisible, synopsisTabVisible, localDefault]);

  // Effective tab: respects global override; falls back if hidden by display toggles.
  function resolveForced(forced: Tab): Tab | null {
    if (forced === "beat") {
      if (beatTabVisible) return "beat";
      return synopsisTabVisible ? "synopsis" : null;
    }
    if (synopsisTabVisible) return "synopsis";
    return beatTabVisible ? "beat" : null;
  }

  const tab: Tab | null =
    cardTabMode === "auto" ? localTab : resolveForced(cardTabMode);
  const previousTabRef = useRef(tab);
  useEffect(() => {
    if (previousTabRef.current !== tab) {
      // Inline editors report state transitions but do not own the card body
      // lifetime. A tab/display switch is an explicit teardown boundary.
      endAllChildEditing();
      previousTabRef.current = tab;
    }
  }, [endAllChildEditing, tab]);

  function handleTabClick(next: Tab) {
    if (cardTabMode === "auto") {
      setLocalTab(next);
    } else {
      // Sync mode: tab click broadcasts to every card via the store.
      setCardTabMode(next);
    }
  }

  // Both toggles off → empty placeholder
  if (!beatTabVisible && !synopsisTabVisible) {
    return (
      <div className="px-3 pb-2 pt-1">
        <p className="text-[10px] italic text-muted-foreground/50">
          {t("grid.card.empty", "空のシーン")}
        </p>
      </div>
    );
  }

  function renderBeatBody() {
    if (hasBeats) {
      const overflow = displayBeats.length > BEAT_VISIBLE_LIMIT;
      const visible =
        overflow && !beatsExpanded
          ? displayBeats.slice(0, BEAT_VISIBLE_LIMIT)
          : displayBeats;
      const hidden = displayBeats.length - visible.length;
      return (
        <div className="flex flex-col gap-1">
          <ol className="m-0 flex list-none flex-col gap-1 p-0">
            {visible.map((b) => (
              <BeatListItem
                key={b.key}
                sceneId={nodeId}
                kind={b.kind}
                unplacedIndex={b.unplacedIndex}
                beatId={b.beatId}
                previewText={b.text}
                compact={compact}
                clamp={!beatsExpanded}
                disabled={beatEditingDisabled}
                onEditingChange={handleChildEditingChange}
              />
            ))}
          </ol>
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={beatEditingDisabled}
              aria-label={t("grid.card.addBeatPrompt", "＋ Beat を追加")}
              title={t("grid.card.addBeatPrompt", "＋ Beat を追加")}
              className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/50 hover:text-muted-foreground transition-colors disabled:pointer-events-none disabled:opacity-40"
              onClick={(e) => {
                e.stopPropagation();
                onRequestAddBeat?.();
              }}
            >
              <Plus className="h-3 w-3" />
              <span>Beat</span>
            </button>
            {overflow && (
              <button
                type="button"
                className="inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/50 hover:text-muted-foreground transition-colors"
                onClick={(e) => {
                  e.stopPropagation();
                  setBeatsExpanded((v) => !v);
                }}
              >
                {beatsExpanded ? (
                  <>
                    <ChevronUp className="h-3 w-3" />
                    <span>{t("grid.card.collapseBeats", "折りたたむ")}</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="h-3 w-3" />
                    <span>
                      {t("grid.card.moreBeats", "他 {{n}} 件", { n: hidden })}
                    </span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      );
    }
    return (
      <button
        type="button"
        disabled={beatEditingDisabled}
        className="text-[10px] text-muted-foreground/60 hover:text-muted-foreground transition-colors disabled:pointer-events-none disabled:opacity-40"
        onClick={(e) => {
          e.stopPropagation();
          onRequestAddBeat?.();
        }}
      >
        {t("grid.card.addBeatPrompt", "＋ Beat を追加")}
      </button>
    );
  }

  function renderSynopsisBody() {
    if (hasSynopsis) {
      const isLong = (synopsis?.length ?? 0) > SYNOPSIS_LONG_THRESHOLD;
      const clamped = isLong && !synopsisExpanded;
      return (
        <div className="flex flex-col gap-1">
          <InlineSynopsisEditor
            nodeId={nodeId}
            synopsis={synopsis}
            className={cn(
              "cursor-text rounded text-[11px] text-muted-foreground hover:bg-accent/30",
              clamped && SYNOPSIS_CLAMP_CLASS,
            )}
            placeholder={t(
              "grid.card.synopsisPlaceholder",
              "シノプシスを追加…",
            )}
            triggerOn="doubleClick"
            onEditingChange={handleChildEditingChange}
          />
          {isLong && (
            <button
              type="button"
              className="self-start inline-flex items-center gap-0.5 text-[10px] text-muted-foreground/50 hover:text-muted-foreground transition-colors"
              onClick={(e) => {
                e.stopPropagation();
                toggleSynopsisExpanded(nodeId);
              }}
            >
              {synopsisExpanded ? (
                <>
                  <ChevronUp className="h-3 w-3" />
                  <span>{t("grid.card.collapseSynopsis", "折りたたむ")}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="h-3 w-3" />
                  <span>{t("grid.card.expandSynopsis", "もっと見る")}</span>
                </>
              )}
            </button>
          )}
        </div>
      );
    }
    return (
      <InlineSynopsisEditor
        nodeId={nodeId}
        synopsis={synopsis}
        className="cursor-text rounded text-[10px] text-muted-foreground/60 hover:bg-accent/30"
        placeholder={t("grid.card.addSynopsisPrompt", "＋ シノプシスを追加")}
        triggerOn="doubleClick"
        onEditingChange={handleChildEditingChange}
      />
    );
  }

  return (
    <div className="flex flex-col">
      {tabCount > 1 && (
        <div
          role="tablist"
          aria-label={t("grid.card.tabs", "シーン情報タブ")}
          className="flex gap-3 border-b px-3"
        >
          {beatTabVisible && (
            <TabButton
              active={tab === "beat"}
              onClick={() => handleTabClick("beat")}
              label={`Beat${hasBeats ? ` · ${displayBeats.length}` : ""}`}
              dim={!hasBeats}
            />
          )}
          {synopsisTabVisible && (
            <TabButton
              active={tab === "synopsis"}
              onClick={() => handleTabClick("synopsis")}
              label="Synopsis"
              dim={!hasSynopsis}
            />
          )}
        </div>
      )}

      <div className="px-3 pb-2 pt-2 min-h-[3.5rem]">
        {tab === "beat" && renderBeatBody()}
        {tab === "synopsis" && renderSynopsisBody()}
      </div>
    </div>
  );
}

interface TabButtonProps {
  active: boolean;
  onClick: () => void;
  label: string;
  dim?: boolean;
}

interface BeatListItemProps {
  sceneId: string;
  kind: "placed" | "unplaced";
  /** Position in the preview, for the visible row number only. */
  unplacedIndex?: number;
  beatId?: string;
  previewText: string;
  compact?: boolean;
  /** When true, line-clamp the text to 1 (compact) or 2 lines. */
  clamp: boolean;
  disabled?: boolean;
  onEditingChange?: (editing: boolean) => void;
}

/** 欄の 1 回分の保存の状態。保存が失敗すると、その欄の参加者に失敗の印（failure）が付く。 */
interface GridBeatEditSession {
  failure: { error: unknown } | null;
}

// 読込中に一度でも所有・対象が替わったら、解除後もその読込では開かない。
export function useGridBeatRead(sceneId: string) {
  const pending = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => pending.current?.(), [sceneId]);
  return (onCancel?: () => void) => {
    if (pending.current || blockGridBeatEditing(sceneId)) return;
    const scope = gridBeatScope();
    function finish() {
      if (pending.current !== cancel) return false;
      pending.current = null;
      stopAi();
      stopWorkspace();
      stopProject();
      return true;
    }
    function cancel() {
      if (finish()) onCancel?.();
    }
    const current = () =>
      pending.current === cancel &&
      scope === gridBeatScope() &&
      !blockGridBeatEditing(sceneId);
    const check = () => {
      if (!current()) cancel();
    };
    const stopAi = useInlineAiStore.subscribe(check);
    const stopWorkspace = subscribeCurrentWorkspaceIdentity(check);
    const stopProject = useProjectStore.subscribe(check);
    pending.current = cancel;
    return { current, finish };
  };
}

function BeatListItem({
  sceneId,
  kind,
  unplacedIndex,
  beatId,
  previewText,
  compact,
  clamp,
  disabled = false,
  onEditingChange,
}: BeatListItemProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [savedDraft, setSavedDraft] = useState<string | null>(null);
  const [draftBeatId, setDraftBeatId] = useState<string | null>(null);
  // 開いた時の行。保存は、DB の行がこれと同じ時だけ書く（別の窓の変更を消さない）。
  const draftBeforeRef = useRef<UnplacedBeat | null>(null);
  // 欄の 1 回分。開くたびに新しい印から始め、閉じた欄の印は次の欄へ渡さない。
  const editSessionRef = useRef<GridBeatEditSession | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const editingRef = useRef(false);
  const mountedRef = useRef(true);
  const onEditingChangeRef = useRef(onEditingChange);
  onEditingChangeRef.current = onEditingChange;

  const editable = !disabled && kind === "unplaced" && !!beatId;
  const draftController = useLatestValueDraftController(
    `grid-beat:${sceneId}:${draftBeatId ?? ""}`,
    savedDraft ?? previewText,
    async (next) => {
      const before = draftBeforeRef.current;
      if (!draftBeatId || !before) {
        throw new Error(`Grid Beat edit target is unavailable: ${sceneId}`);
      }
      await withGridBeatWriteNotice(sceneId, () =>
        editUnplacedBeatFromGrid(sceneId, draftBeatId, next, before),
      );
      // この編集が保存した行を、次の保存の基点にする。開いた時の行は、保存の後には古い（取消の保存が拒まれる）。
      // 基点は欄の間で共有されるので、保存の間に別の番号を開いていたら、その番号の基点を上書きしない。
      const confirmed = getConfirmedGridBeat(sceneId, draftBeatId);
      if (confirmed && draftBeforeRef.current?.id === draftBeatId) {
        draftBeforeRef.current = confirmed;
      }
    },
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!editingRef.current) return;
      onEditingChangeRef.current?.(false);
    };
  }, []);

  function endEditingSession(): void {
    if (!editingRef.current) return;
    editingRef.current = false;
    if (mountedRef.current) onEditingChangeRef.current?.(false);
  }

  const beginRead = useGridBeatRead(sceneId);
  async function startEdit() {
    if (editingRef.current || !editable || !beatId) return;
    const read = beginRead(endEditingSession);
    if (!read) return;
    editingRef.current = true;
    onEditingChangeRef.current?.(true);
    let opened = false;
    try {
      const loaded = await loadBeatTextById(sceneId, beatId);
      if (!mountedRef.current || !read.current() || !loaded) return;
      if (loaded.hasRuby) {
        toast.info(
          t(
            "grid.card.beatHasRuby",
            "ルビを含む Beat は、本文の画面で直してください",
          ),
        );
        return;
      }
      // 別の番号なら新しい controller ができる。前の番号の取消保存には触れない。
      if (draftBeatId === loaded.id) draftController.reset(loaded.text);
      draftBeforeRef.current = loaded.before;
      setDraftBeatId(loaded.id);
      setDraft(loaded.text);
      setSavedDraft(loaded.text);
      editSessionRef.current = { failure: null };
      setEditing(true);
      opened = true;
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    } catch {
      if (mountedRef.current && read.current()) {
        toast.error(
          t("grid.card.beatLoadFailed", "Beat を読み込めませんでした"),
        );
      }
    } finally {
      if (read.finish() && !opened) endEditingSession();
    }
  }

  const field = useGridBeatDraft(sceneId, draftController, editing);
  async function commit(
    options?: QuiescenceParticipantFlushOptions,
  ): Promise<void> {
    if (!editingRef.current) return;
    // この保存を出した欄の印。拒まれた時も、例外で失敗した時も、その欄の参加者に付く。
    const session = editSessionRef.current;
    const cancelled = field.mark.cancelled;
    field.update();
    try {
      await draftController.save(options).finally(field.settled);
    } catch (error) {
      if (session) session.failure = { error };
      throw error;
    }
    // 保存に成功したら、その欄の印を外す。閉じた後の別の欄の印には触れない。
    if (session) session.failure = null;
    if (field.mark.cancelled !== cancelled) return;
    endEditingSession();
    if (mountedRef.current) setEditing(false);
  }

  // 参加者からの flush（静止点・アンマウント時の背景の書込み）。欄がアンマウントされた後に、
  // 保存に失敗した下書きは書かずに拒む。拒まれた下書きは参加者を外さず、回収の対象にする。
  // 欄が開いたままなら、印があっても今のとおり再試行する。
  function flushDraft(
    options?: QuiescenceParticipantFlushOptions,
  ): Promise<void> {
    const failure = editSessionRef.current?.failure;
    if (failure && !mountedRef.current) return Promise.reject(failure.error);
    return commit(options);
  }

  function cancel() {
    if (!editingRef.current) return;
    draftController.reset(savedDraft ?? previewText);
    field.cancel();
    endEditingSession();
    if (mountedRef.current) setEditing(false);
  }

  useQuiescentDraftParticipant({
    id: draftController.identity,
    scope: { kind: "tree-node", entityId: sceneId },
    enabled: editing,
    isDirty: () => editingRef.current && draftController.dirty,
    generation: () => draftController.generation,
    flush: flushDraft,
    discard: cancel,
    recovery: () => {
      if (!editingRef.current) return null;
      const text = draftController.latestValue;
      return {
        kind: "grid-beat",
        sceneId,
        beatId: draftBeatId,
        text,
        // 文が空（trim 後が空）の下書きは、書き出しで削除の印を付ける。編集の経路と同じ判定。
        ...(text.trim() === "" ? { deletion: true } : {}),
      };
    },
  });

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void commit().catch(() => {});
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  }

  // Auto-resize textarea to fit content (preserves visible newlines).
  useLayoutEffect(() => {
    if (!editing) return;
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, draft]);

  const prefix =
    kind === "placed" ? "┃" : String((unplacedIndex ?? 0) + 1).padStart(2, "0");
  const prefixTitle =
    kind === "placed"
      ? t("grid.card.placedBeatHint", "本文に配置済みの Beat")
      : t("grid.card.unplacedBeatHint", "未配置の Beat");

  return (
    <li className="flex items-start gap-1.5 text-[11px] leading-snug text-foreground/80">
      <span
        className="mt-px shrink-0 font-mono text-[9px] tabular-nums text-muted-foreground/60"
        title={prefixTitle}
      >
        {prefix}
      </span>
      {editing ? (
        <textarea
          ref={inputRef}
          rows={1}
          className="flex-1 min-w-0 resize-none overflow-hidden rounded bg-accent px-1 py-0.5 text-[11px] leading-snug outline-none focus:ring-1 focus:ring-ring"
          value={draft}
          onCompositionStart={(e) => {
            if (blockGridBeatEditing(sceneId)) e.preventDefault();
            else field.composition.onCompositionStart();
          }}
          onCompositionEnd={field.composition.onCompositionEnd}
          onChange={(e) => {
            if (blockGridBeatEditing(sceneId)) return;
            draftController.markDirty(e.target.value);
            field.update();
            setDraft(e.target.value);
          }}
          onBlur={() => {
            // 解決欄が出ている稿は blur で保存しない。再試行は解決欄・Enter・静止点だけ。
            if (useGridBeatConflicts.getState().has(draftController)) return;
            void commit().catch(() => {});
          }}
          onKeyDown={handleKeyDown}
          onClick={(e) => e.stopPropagation()}
          title={t(
            "grid.card.beatEditHint",
            "Enter で確定、Shift+Enter で改行、Esc で取消",
          )}
        />
      ) : (
        <span
          className={cn(
            "flex-1 rounded",
            editable && "cursor-text hover:bg-accent/30",
            !editable && "text-foreground/70",
            clamp && (compact ? "line-clamp-1" : "line-clamp-2"),
          )}
          onDoubleClick={
            editable
              ? (e) => {
                  e.stopPropagation();
                  void startEdit();
                }
              : undefined
          }
        >
          {previewText}
        </span>
      )}
    </li>
  );
}

function TabButton({ active, onClick, label, dim }: TabButtonProps) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn(
        "relative font-mono text-[9.5px] uppercase tracking-wider py-1.5 transition-colors",
        "-mb-px border-b border-transparent",
        active
          ? "text-foreground border-primary"
          : dim
            ? "text-muted-foreground/40 hover:text-muted-foreground/70"
            : "text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
}
