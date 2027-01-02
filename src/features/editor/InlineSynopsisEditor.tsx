import {
  lazy,
  Suspense,
  useState,
  useRef,
  useCallback,
  useEffect,
  forwardRef,
  useImperativeHandle,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useTreeStore } from "@/features/tree/treeStore";
import { cn } from "@/lib/utils";
import {
  cancelPendingSynopsisSave,
  discardHeldSynopsis,
  flushPendingSynopsisSave,
  flushSynopsisOnClose,
  hasOwnHeldSynopsis,
  isSynopsisHeld,
  offerHeldSynopsis,
  refreshHeldSynopses,
  resumeOwnHeldSynopsis,
  schedulePendingSynopsisSave,
  subscribePendingSynopsisSaves,
  synopsisSaveKey,
  SynopsisRowMissingError,
  type HeldSynopsis,
  type SaveSynopsis,
  unsavedSynopsisOf,
} from "./pendingSynopsisSaves";

const SynopsisDraftChoice = lazy(() => import("./SynopsisDraftChoice"));

export interface InlineSynopsisEditorHandle {
  startEditing: () => void;
}

interface InlineSynopsisEditorProps {
  nodeId: string;
  synopsis: string | null;
  /** When set, persists via this callback instead of updateSynopsis. */
  onSave?: SaveSynopsis;
  saveFailedLabel?: string;
  placeholder?: string;
  rows?: number;
  /** Called when edit state changes — host uses this to disable D&D */
  onEditingChange?: (isEditing: boolean) => void;
  /** Always shows textarea without a click-to-edit toggle (for Editor/detail pane use) */
  alwaysEditing?: boolean;
  /** Whether single click or double click triggers edit mode. Default: "click" */
  triggerOn?: "click" | "doubleClick";
  className?: string;
  textareaClassName?: string;
}

function saveKeyOf({ nodeId, onSave }: InlineSynopsisEditorProps): string {
  return synopsisSaveKey(nodeId, onSave ? "intent" : "synopsis");
}

/** 場面が替わると欄を作り直す。前の場面の入力や編集の途中を、次の場面に持ち越さない。 */
export const InlineSynopsisEditor = forwardRef<
  InlineSynopsisEditorHandle,
  InlineSynopsisEditorProps
>(function InlineSynopsisEditor(props, ref) {
  return <SynopsisField key={saveKeyOf(props)} {...props} ref={ref} />;
});

const SynopsisField = forwardRef<
  InlineSynopsisEditorHandle,
  InlineSynopsisEditorProps
>(function SynopsisField(
  {
    nodeId,
    synopsis,
    onSave,
    saveFailedLabel,
    placeholder,
    rows = 2,
    onEditingChange,
    alwaysEditing = false,
    triggerOn = "click",
    className,
    textareaClassName,
  },
  ref,
) {
  const { t } = useTranslation();
  const updateSynopsis = useTreeStore((s) => s.updateSynopsis);
  /** 欄を開くたびに替える。取り消しは、今開いている間に打った分だけにする。 */
  const saveOwnerRef = useRef(Symbol("inline-synopsis"));
  const latestScheduledValueRef = useRef<string | null>(null);
  const hasQueuedSaveRef = useRef(false);
  const shownUnsavedRef = useRef<string | undefined>(undefined);
  /** 欄に文を見せた時か、この欄で書けた時に、項目にあった値。 */
  const baseRef = useRef(synopsis);
  const persist = useCallback(
    async (...args: Parameters<SaveSynopsis>) => {
      const saved = await (onSave
        ? onSave(...args)
        : updateSynopsis(nodeId, ...args));
      if (saved === false) throw new SynopsisRowMissingError();
    },
    [onSave, updateSynopsis, nodeId],
  );
  const handleSaved = useCallback((text: string) => {
    shownUnsavedRef.current = undefined;
    baseRef.current = text;
    if (latestScheduledValueRef.current === text) {
      latestScheduledValueRef.current = null;
      hasQueuedSaveRef.current = false;
    }
  }, []);
  const saveKey = saveKeyOf({ nodeId, onSave, synopsis });

  const [isEditing, setIsEditing] = useState(alwaysEditing);
  const isEditingRef = useRef(isEditing);
  isEditingRef.current = isEditing;
  /** 欄の上で選ばせる文。`order` は、選ぶ画面を文ごとに作り直すための番号。 */
  const [offer, setOffer] = useState<{
    saveKey: string;
    held: HeldSynopsis;
    order: number;
  }>();
  const choosingRef = useRef(false);
  const ignoreRepeatRef = useRef(false);
  /** 欄に見せる文。閉じた欄でまだ書けていない入力があれば、それを見せる。 */
  const textToShow = useCallback(() => {
    baseRef.current = synopsis;
    shownUnsavedRef.current = unsavedSynopsisOf(saveKey, synopsis);
    return shownUnsavedRef.current ?? synopsis ?? "";
  }, [saveKey, synopsis]);
  const [editText, setEditText] = useState(synopsis ?? "");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const synopsisRef = useRef(synopsis);
  const mountedRef = useRef(false);
  const saveKeyRef = useRef(saveKey);
  synopsisRef.current = synopsis;
  saveKeyRef.current = saveKey;

  // Sync when synopsis changes externally (also in alwaysEditing mode for AI-generated values)
  useEffect(() => {
    const shouldSyncExternalValue =
      !isEditing || (alwaysEditing && !hasQueuedSaveRef.current);
    if (shouldSyncExternalValue) {
      latestScheduledValueRef.current = null;
      hasQueuedSaveRef.current = false;
      setEditText(textToShow());
    }
  }, [textToShow, isEditing, alwaysEditing]);

  // 欄に見せる文が決まった後に、ほかに持っている文があれば選ばせる。
  useEffect(() => {
    if (!isEditing) {
      setOffer(undefined);
      return;
    }
    const update = () => {
      const held =
        shownUnsavedRef.current === undefined
          ? offerHeldSynopsis(saveKey, synopsis)
          : undefined;
      setOffer((previous) => {
        if (!held) return undefined;
        if (previous?.held === held) return previous;
        return { saveKey, held, order: (previous?.order ?? 0) + 1 };
      });
    };
    update();
    return subscribePendingSynopsisSaves(update);
  }, [isEditing, saveKey, synopsis]);

  // Notify host of editing state changes
  useEffect(() => {
    onEditingChange?.(isEditing);
  }, [isEditing, onEditingChange]);

  const reportSaveFailure = useCallback(
    (_error: unknown) => {
      toast.error(
        saveFailedLabel ??
          t("tree.synopsis.saveFailed", "Synopsis の保存に失敗しました"),
      );
      if (!mountedRef.current) return;
      // Keep the active editor focused so the draft remains recoverable.
      setTimeout(() => {
        if (mountedRef.current) textareaRef.current?.focus();
      }, 0);
    },
    [saveFailedLabel, t],
  );

  // React cleanup cannot await, but the registry starts the write
  // synchronously and exposes it to strict lifecycle quiescence.
  useEffect(() => {
    mountedRef.current = true;
    const close = () => flushSynopsisOnClose(saveKey, saveOwnerRef.current);
    return () => {
      mountedRef.current = false;
      void close().catch(() => {});
    };
  }, [saveKey]);

  // この欄が持たせた文は、欄が閉じた後に、ほかの欄で選べる。
  useEffect(() => refreshHeldSynopses, [isEditing]);

  const schedule = useCallback(
    (text: string, compare = false) => {
      latestScheduledValueRef.current = text;
      hasQueuedSaveRef.current = true;
      const owner = saveOwnerRef.current;
      schedulePendingSynopsisSave({
        key: saveKey,
        owner,
        value: text,
        persist,
        onError: reportSaveFailure,
        isOpen: () =>
          mountedRef.current &&
          isEditingRef.current &&
          saveOwnerRef.current === owner,
        base: baseRef.current,
        shown: shownUnsavedRef.current,
        compare,
        onSaved: handleSaved,
      });
    },
    [handleSaved, persist, reportSaveFailure, saveKey],
  );

  /** 欄を出る時の保存。見せている書けていない入力は、この欄で打った分として書く。 */
  const saveOnLeave = useCallback(async () => {
    const shown = shownUnsavedRef.current;
    if (
      shown !== undefined &&
      !hasQueuedSaveRef.current &&
      shown === unsavedSynopsisOf(saveKey, synopsisRef.current)
    )
      schedule(shown, true);
    await flushPendingSynopsisSave(saveKey);
  }, [saveKey, schedule]);

  const saveAndExit = useCallback(async () => {
    try {
      await saveOnLeave();
    } catch {
      // この欄で打った分が残る時は、編集を続ける。閉じた欄の分なら欄を出る。
      if (hasQueuedSaveRef.current) return;
    }
    latestScheduledValueRef.current = null;
    hasQueuedSaveRef.current = false;
    setIsEditing(false);
  }, [saveOnLeave]);

  const handleUseHeld = useCallback(
    async (held: HeldSynopsis) => {
      const owner = saveOwnerRef.current;
      // 選ぶ間に打った分（保存できずに持つ、この欄の自分の入力）を先に保存する。
      // 取り消しで、その文にできる。選んだ文で置き換えると、書かれずに消えるため。
      resumeOwnHeldSynopsis(saveKey, owner, held);
      try {
        await flushPendingSynopsisSave(saveKey);
      } catch {
        if (hasQueuedSaveRef.current) return;
      }
      // 待つ間に欄を離れたか、打った分が同じ文なら、書かない。離れた時は持ったまま。
      // 先の分が書けず、まだ持っているなら、選ばずに止める（持つ入力を消さない）。
      if (
        !mountedRef.current ||
        !isEditingRef.current ||
        saveOwnerRef.current !== owner ||
        saveKeyRef.current !== saveKey ||
        !isSynopsisHeld(held) ||
        hasOwnHeldSynopsis(saveKey, owner, held)
      )
        return;
      baseRef.current = synopsisRef.current;
      shownUnsavedRef.current = held.value;
      setEditText(held.value);
      schedule(held.value);
      await flushPendingSynopsisSave(saveKey).catch(() => {});
    },
    [saveKey, schedule],
  );

  const choose = useCallback(
    (held: HeldSynopsis, use: boolean, inside: boolean) => {
      if (choosingRef.current) return;
      if (inside) {
        ignoreRepeatRef.current = true;
        textareaRef.current?.focus();
      }
      if (!use) return discardHeldSynopsis(held);
      choosingRef.current = true;
      void handleUseHeld(held).finally(() => {
        choosingRef.current = false;
      });
    },
    [handleUseHeld],
  );

  const cancelEdit = useCallback(() => {
    cancelPendingSynopsisSave(saveKey, saveOwnerRef.current);
    latestScheduledValueRef.current = null;
    hasQueuedSaveRef.current = false;
    setEditText(synopsis ?? "");
    setIsEditing(false);
  }, [synopsis, saveKey]);

  const startEditing = useCallback(() => {
    saveOwnerRef.current = Symbol("inline-synopsis");
    setEditText(textToShow());
    setIsEditing(true);
    setTimeout(() => {
      const ta = textareaRef.current;
      if (ta) {
        ta.focus();
        ta.select();
      }
    }, 0);
  }, [textToShow]);

  useImperativeHandle(ref, () => ({ startEditing }), [startEditing]);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = e.target.value;
      setEditText(value);
      const trimmed = value.trim();
      const original = (synopsisRef.current ?? "").trim();
      if (
        trimmed === original &&
        !hasQueuedSaveRef.current &&
        shownUnsavedRef.current === undefined
      ) {
        cancelPendingSynopsisSave(saveKey, saveOwnerRef.current);
        return;
      }
      schedule(trimmed);
    },
    [saveKey, schedule],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // 選ぶボタンを押し続けた分を、焦点が移った欄に打たない。
      if (ignoreRepeatRef.current && e.repeat) {
        e.preventDefault();
        return;
      }
      ignoreRepeatRef.current = false;
      if (e.key === "Escape" && !alwaysEditing) {
        e.preventDefault();
        cancelEdit();
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !alwaysEditing) {
        if (composingRef.current) return; // suppress IME commit Enter
        e.preventDefault();
        saveAndExit();
      }
    },
    [alwaysEditing, cancelEdit, saveAndExit],
  );

  const handleBlur = useCallback(
    (e: React.FocusEvent<HTMLDivElement>) => {
      // 選ぶ画面のボタンへ移っただけなら、欄を出ていない。
      if (e.currentTarget.contains(e.relatedTarget)) return;
      if (alwaysEditing) {
        // Flush pending debounce immediately on blur (no exit)
        void saveOnLeave().catch(() => {});
        return;
      }
      void saveAndExit();
    },
    [alwaysEditing, saveAndExit, saveOnLeave],
  );

  const handleTriggerEvent = useCallback(
    (e: React.MouseEvent) => {
      if (alwaysEditing || isEditing) return;
      e.stopPropagation();
      e.preventDefault();
      startEditing();
    },
    [alwaysEditing, isEditing, startEditing],
  );

  const resolvedPlaceholder = placeholder ?? t("scenes.noSynopsis");

  const textarea = (
    <textarea
      ref={textareaRef}
      value={editText}
      onChange={handleChange}
      onKeyDown={handleKeyDown}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
      onMouseDown={(e) => e.stopPropagation()}
      rows={rows}
      placeholder={resolvedPlaceholder}
      className={
        textareaClassName ??
        "w-full resize-none rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring"
      }
    />
  );

  const choice = offer?.saveKey === saveKey && (
    <Suspense fallback={null}>
      <SynopsisDraftChoice
        key={offer.order}
        field={onSave ? "intent" : "synopsis"}
        text={offer.held.value}
        onUse={(inside) => choose(offer.held, true, inside)}
        onKeepSaved={(inside) => choose(offer.held, false, inside)}
        onEscape={() => {
          if (!alwaysEditing) cancelEdit();
        }}
      />
    </Suspense>
  );

  if (alwaysEditing) {
    return (
      <div className={className} onBlur={handleBlur}>
        {choice}
        {textarea}
      </div>
    );
  }

  if (isEditing) {
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: click stops propagation only
      <div
        // 閉じた欄の行数の上限は、選ぶ画面と打つ欄には効かせない。
        className={cn(className, "line-clamp-none")}
        onBlur={handleBlur}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {choice}
        {textarea}
      </div>
    );
  }

  if (triggerOn === "doubleClick") {
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: dblclick-to-edit pattern
      <div
        className={className}
        onDoubleClick={handleTriggerEvent}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {synopsis?.trim() ? (
          <span>{synopsis}</span>
        ) : (
          <span className="italic opacity-40">{resolvedPlaceholder}</span>
        )}
      </div>
    );
  }

  // triggerOn === "click"
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: click-to-edit pattern
    <div
      className={className}
      onClick={handleTriggerEvent}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {synopsis?.trim() ? (
        <span>{synopsis}</span>
      ) : (
        <span className="italic opacity-40">{resolvedPlaceholder}</span>
      )}
    </div>
  );
});
