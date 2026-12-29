import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  isQuiescenceLeaseActive,
  isRendererTeardownStarted,
  subscribeQuiescenceLease,
} from "@/application/lifecycle/quiescenceLease";
import { finishBeatDraft, getBeatDraft, markBeatDraft } from "../beatDraft";

interface Props {
  anchorX: number;
  anchorY: number;
  /** Initial text pre-filled with @entryName (may be empty for header-based add) */
  initialText: string;
  field: string;
  onConfirm: (text: string) => Promise<void>;
  onClose: () => void;
}

function isInputLocked() {
  return isQuiescenceLeaseActive() || isRendererTeardownStarted();
}

function discard(field: string, onClose: () => void) {
  const draft = getBeatDraft(field);
  if (draft) void finishBeatDraft(field, draft);
  else onClose();
}

/**
 * Inline beat-text input popover. Matches Grid's inline beat-add UX.
 */
export function BeatPopover({
  anchorX,
  anchorY,
  initialText,
  field,
  onConfirm,
  onClose,
}: Props) {
  const { t } = useTranslation();
  const locked = useSyncExternalStore(subscribeQuiescenceLease, isInputLocked);
  const focusTarget = useRef<"initial" | HTMLInputElement | null>("initial");
  const composing = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLDivElement>(null);

  // 末尾に置くのは初回だけ。固定解除時は同じ input が保持した選択を使う。
  useLayoutEffect(() => {
    const input = inputRef.current!;
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }, []);

  useLayoutEffect(() => {
    const input = inputRef.current!;
    const draft = getBeatDraft(field);
    if (draft) draft.close = onClose;
    if (locked) {
      // 復帰前に再び固定されても、最初の固定で外した欄を忘れない。
      if (document.activeElement === input) focusTarget.current = input;
      input.blur();
      composing.current = false;
    } else {
      input.onbeforeinput = () => markBeatDraft(field, input.value, onClose);
      document.addEventListener("mousedown", onOutside);
      document.addEventListener("keydown", onKey);
    }

    function dismissOutside() {
      // 保存中は欄だけを閉じ、追記の取消は取外し時に行う。
      if (getBeatDraft(field)?.saving) onClose();
      else discard(field, onClose);
    }
    function onOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node))
        dismissOutside();
    }
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.target === input || composing.current || e.isComposing) return;
      if (e.key === "Escape" && e.keyCode !== 229) {
        e.preventDefault();
        if (e.repeat) return;
        dismissOutside();
      }
    }
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("keydown", onKey);
      input.onbeforeinput = null;
      const current = getBeatDraft(field);
      if (current?.close === onClose) current.close = undefined;
    };
  }, [field, onClose, locked]);

  // 保存中に離脱した時だけ、未発行の追記を取り消す。保存していない稿は離脱後も残し、
  // 保存に失敗した稿は明示的に取り消すか再試行するまで残す。
  useLayoutEffect(() => {
    return () => {
      const draft = getBeatDraft(field);
      if (draft?.saving && !draft.failed) void finishBeatDraft(field, draft);
    };
  }, [field]);

  // Radix のフォーカス制限は layout effect より後、passive effect の cleanup で解ける。
  useEffect(() => {
    const input = inputRef.current;
    if (locked || isInputLocked() || !input?.isConnected) return;
    const target = focusTarget.current;
    focusTarget.current = null;
    if (target !== "initial") {
      if (target !== input) return;
      const active = document.activeElement;
      if (
        active !== document.body &&
        !active?.closest('[role="alertdialog"][data-state="closed"]')
      )
        return;
    }
    input.focus();
  }, [locked]);

  function mark() {
    return markBeatDraft(field, inputRef.current!.value, onClose);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const imeKey = e.keyCode === 229 || e.key === "Process";
    const shortcut = e.metaKey || (e.ctrlKey && !e.altKey);
    const edit = shortcut
      ? /^[vxzy]$/i.test(e.key)
      : [...e.key].length === 1 ||
        (e.key === "Insert" && e.shiftKey && !e.altKey);
    if (imeKey || edit || e.key === "Backspace" || e.key === "Delete") mark();
    if (imeKey || composing.current || e.nativeEvent.isComposing) return;
    if (e.defaultPrevented) return;
    if (e.key === "Enter") {
      const draft = getBeatDraft(field);
      e.preventDefault();
      if (e.repeat) return;
      if (e.currentTarget.value.trim())
        void finishBeatDraft(field, draft ?? mark(), onConfirm);
      else if (!draft) onClose();
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (e.repeat) return;
      discard(field, onClose);
    }
  }

  return (
    <div
      ref={ref}
      inert={locked}
      className="fixed z-50 w-64 rounded-md border border-border bg-popover p-2 shadow-md"
      style={{ left: anchorX, top: anchorY }}
    >
      <p className="mb-1 text-[10px] text-muted-foreground">
        {t("matrix.beatPopover.hint")}
      </p>
      <input
        ref={inputRef}
        type="text"
        defaultValue={getBeatDraft(field)?.text ?? initialText}
        onChange={mark}
        onPaste={mark}
        onCut={mark}
        onDrop={mark}
        onCompositionStart={() => {
          composing.current = true;
          mark();
        }}
        onCompositionEnd={() => (composing.current = false)}
        onKeyDown={handleKeyDown}
        className="w-full rounded border border-border bg-background px-2 py-1 text-xs outline-none"
        placeholder={t("matrix.beatPopover.placeholder")}
      />
    </div>
  );
}
