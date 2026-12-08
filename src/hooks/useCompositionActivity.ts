import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

/** Track IME activity within a DOM subtree. */
export function useCompositionActivity(
  rootRef: RefObject<HTMLElement | null>,
  acceptsTarget?: (target: Element) => boolean,
) {
  const generation = useRef(0);
  const composingTarget = useRef<Element | null>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const start = ({ target }: CompositionEvent) => {
      if (!(target instanceof Element) || acceptsTarget?.(target) === false) {
        return;
      }
      composingTarget.current = target;
    };
    const end = ({ target, data }: CompositionEvent) => {
      if (composingTarget.current === target) {
        if (data) generation.current += 1;
        composingTarget.current = null;
      }
    };
    root.addEventListener("compositionstart", start, true);
    root.addEventListener("compositionend", end, true);
    return () => {
      root.removeEventListener("compositionstart", start, true);
      root.removeEventListener("compositionend", end, true);
      composingTarget.current = null;
    };
  }, [rootRef, acceptsTarget]);

  return useCallback(
    () => ({
      generation: generation.current,
      isComposing: !!(
        composingTarget.current &&
        rootRef.current?.contains(composingTarget.current)
      ),
    }),
    [rootRef],
  );
}
