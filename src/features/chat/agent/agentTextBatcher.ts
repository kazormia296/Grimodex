export type ScheduleAgentTextFrame = (callback: () => void) => number;
export type CancelAgentTextFrame = (handle: number) => void;

function scheduleFrame(callback: () => void): () => void {
  // 非表示では描画が止まるため、本文をタイマーで反映する。
  if (
    !globalThis.document?.hidden &&
    typeof requestAnimationFrame === "function"
  ) {
    const handle = requestAnimationFrame(callback);
    return () => globalThis.cancelAnimationFrame?.(handle);
  }
  const handle = setTimeout(callback, 0);
  return () => clearTimeout(handle);
}

/** Coalesce agent-loop responses so the message list is published once/frame. */
export function createAgentTextBatcher(
  publish: (text: string) => void,
  schedule?: ScheduleAgentTextFrame,
  cancel?: CancelAgentTextFrame,
): {
  push: (text: string) => void;
  flush: () => void;
  dispose: () => void;
} {
  let pending = "";
  let cancelPending: (() => void) | null = null;
  let disposed = false;
  let hasPublished = false;

  const flush = () => {
    cancelPending?.();
    cancelPending = null;
    if (!pending || disposed) {
      pending = "";
      return;
    }
    const text = pending;
    pending = "";
    publish(text);
    hasPublished = true;
  };

  const push = (text: string) => {
    if (disposed || !text) return;
    pending += pending || hasPublished ? `\n\n${text}` : text;
    if (cancelPending === null) {
      if (schedule) {
        const handle = schedule(flush);
        cancelPending = () => cancel?.(handle);
      } else {
        cancelPending = scheduleFrame(flush);
      }
    }
  };

  const dispose = () => {
    cancelPending?.();
    cancelPending = null;
    pending = "";
    disposed = true;
  };

  return { push, flush, dispose };
}
