import {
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
import {
  cancelPendingSynopsisSave,
  flushPendingSynopsisSave,
  flushSynopsisOnClose,
  schedulePendingSynopsisSave,
  synopsisSaveKey,
  type SaveSynopsis,
  unsavedSynopsisOf,
} from "./pendingSynopsisSaves";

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
  const saveOwnerRef = useRef(Symbol(`inline-synopsis:${nodeId}`));
  const latestScheduledValueRef = useRef<string | null>(null);
  const hasQueuedSaveRef = useRef(false);
  const shownUnsavedRef = useRef<string | undefined>(undefined);
  const persist = useCallback(
    async (...args: Parameters<SaveSynopsis>) => {
      const [text] = args;
      const saved = await (onSave
        ? onSave(...args)
        : updateSynopsis(nodeId, ...args));
      if (saved === false) throw new Error("There is no row to save");
      shownUnsavedRef.current = undefined;
      if (latestScheduledValueRef.current === text) {
        latestScheduledValueRef.current = null;
        hasQueuedSaveRef.current = false;
      }
    },
    [onSave, updateSynopsis, nodeId],
  );
  const saveKey = saveKeyOf({ nodeId, onSave, synopsis });

  const [isEditing, setIsEditing] = useState(alwaysEditing);
  /** 欄に見せる文。閉じた欄でまだ書けていない入力があれば、それを見せる。 */
  const textToShow = useCallback(() => {
    shownUnsavedRef.current = unsavedSynopsisOf(saveKey, synopsis);
    return shownUnsavedRef.current ?? synopsis ?? "";
  }, [saveKey, synopsis]);
  const [editText, setEditText] = useState(synopsis ?? "");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const synopsisRef = useRef(synopsis);
  const mountedRef = useRef(false);
  synopsisRef.current = synopsis;

  // Sync when synopsis changes externally (also in alwaysEditing mode for AI-generated values)
  useEffect(() => {
    const shouldSyncExternalValue =
      !isEditing || (alwaysEditing && !hasQueuedSaveRef.current);
    if (shouldSyncExternalValue) {
      cancelPendingSynopsisSave(saveKey, saveOwnerRef.current);
      latestScheduledValueRef.current = null;
      hasQueuedSaveRef.current = false;
      setEditText(textToShow());
    }
  }, [textToShow, isEditing, alwaysEditing, saveKey]);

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
    const owner = saveOwnerRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void flushSynopsisOnClose(saveKey, owner).catch(() => {});
    };
  }, [saveKey]);

  const schedule = useCallback(
    (text: string) => {
      latestScheduledValueRef.current = text;
      hasQueuedSaveRef.current = true;
      schedulePendingSynopsisSave({
        key: saveKey,
        owner: saveOwnerRef.current,
        value: text,
        persist,
        onError: reportSaveFailure,
        isOpen: () => mountedRef.current,
        base: synopsisRef.current,
        shown: shownUnsavedRef.current,
      });
    },
    [persist, reportSaveFailure, saveKey],
  );

  /** 欄を出る時の保存。見せている書けていない入力は、この欄で打った分として書く。 */
  const saveOnLeave = useCallback(async () => {
    const shown = shownUnsavedRef.current;
    if (
      shown !== undefined &&
      !hasQueuedSaveRef.current &&
      shown === unsavedSynopsisOf(saveKey, synopsisRef.current)
    )
      schedule(shown);
    await flushPendingSynopsisSave(saveKey);
  }, [saveKey, schedule]);

  const saveAndExit = useCallback(async () => {
    try {
      await saveOnLeave();
    } catch {
      return; // stay in editing mode
    }
    latestScheduledValueRef.current = null;
    hasQueuedSaveRef.current = false;
    setIsEditing(false);
  }, [saveOnLeave]);

  const cancelEdit = useCallback(() => {
    cancelPendingSynopsisSave(saveKey, saveOwnerRef.current);
    latestScheduledValueRef.current = null;
    hasQueuedSaveRef.current = false;
    setEditText(synopsis ?? "");
    setIsEditing(false);
  }, [synopsis, saveKey]);

  const startEditing = useCallback(() => {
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

  const handleBlur = useCallback(() => {
    if (alwaysEditing) {
      // Flush pending debounce immediately on blur (no exit)
      void saveOnLeave().catch(() => {});
      return;
    }
    void saveAndExit();
  }, [alwaysEditing, saveAndExit, saveOnLeave]);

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
      onBlur={handleBlur}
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

  if (alwaysEditing) {
    return <div className={className}>{textarea}</div>;
  }

  if (isEditing) {
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: click stops propagation only
      <div
        className={className}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
      >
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
        {synopsis ? (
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
      {synopsis ? (
        <span>{synopsis}</span>
      ) : (
        <span className="italic opacity-40">{resolvedPlaceholder}</span>
      )}
    </div>
  );
});
