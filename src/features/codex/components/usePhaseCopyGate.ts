import {
  useLayoutEffect,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type SyntheticEvent,
} from "react";
import type { CodexEntryPhase } from "../phaseApi";
import type { PhaseDraft } from "./phaseDraftRestore";

export function isPhaseInputKey(event: KeyboardEvent) {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey)
    return false;
  return (
    event.key.length === 1 ||
    ["Enter", "Backspace", "Delete", "Process", "Dead"].includes(event.key)
  );
}

/** 読み取り専用の欄で、入力を受け付ける前に選ぶ。選択は表示中の出所だけに効く。 */
export function usePhaseCopyGate(
  phaseId: string | null,
  source: CodexEntryPhase | null | undefined,
  draft: PhaseDraft | undefined,
  readOnly: boolean,
) {
  const inherited = source && source.id !== phaseId ? source : null;
  const needsCopyChoice =
    !!phaseId && inherited?.contextModeOverride === "hidden";
  const locked = draft ? draft.copyChoice === "pending" : needsCopyChoice;
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    setOpen(false);
  }, [phaseId, source?.id, inherited?.version, readOnly, draft, locked]);
  const ask = () => setOpen(true);
  const block = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
    ask();
  };
  return {
    needsCopyChoice,
    locked,
    open,
    ask,
    close: () => setOpen(false),
    events:
      locked && !readOnly
        ? {
            onKeyDownCapture: (event: ReactKeyboardEvent) => {
              if (isPhaseInputKey(event.nativeEvent)) block(event);
            },
            onClickCapture: ask,
            onPasteCapture: block,
            onDropCapture: block,
            onBeforeInputCapture: block,
          }
        : undefined,
  };
}
