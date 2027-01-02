import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useGSAP } from "@gsap/react";
import { gsap } from "gsap";
import { AnimatePresence, motion } from "motion/react";
import {
  CSS_DURATIONS,
  DURATIONS,
  EASINGS,
  useReducedMotion,
} from "@/lib/animation";
import { getDropTargetRect, type DropTargetRect } from "./layoutDnD";
import { useLayoutStore } from "./layoutStore";
import { isReducedMotion } from "@/lib/gsap";
import { HIGHLIGHT_PULSE_S } from "@/lib/animation";

const RING_COLOR = "oklch(0.55 0.22 264)";
const GLOW_COLOR = "oklch(0.55 0.22 264 / 0.45)";

/** Highlights the active drop zone while a tool window panel is being dragged. */
export function LayoutDnDHighlightOverlay() {
  const reduced = useReducedMotion();
  const draggingPanel = useLayoutStore((s) => s.draggingPanel);
  const dragOverTarget = useLayoutStore((s) => s.dragOverTarget);
  // layout はドラッグ中の measure (getDropTargetRect) にしか使わないため、
  // ドラッグ中だけ購読する。アイドル時に null へ落としておくと splitter
  // live ドラッグ等の layout 変化で再レンダーされない
  // (gate: layoutSubscriptions.rerender.test.tsx)。
  const layout = useLayoutStore((s) => (s.draggingPanel ? s.layout : null));
  const layoutLocked = useLayoutStore((s) => s.layoutLocked);
  const [rect, setRect] = useState<DropTargetRect | null>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef(dragOverTarget);

  targetRef.current = dragOverTarget;

  useLayoutEffect(() => {
    if (
      !draggingPanel ||
      layoutLocked ||
      !dragOverTarget ||
      !layout ||
      dragOverTarget.type === "stripe-reorder"
    ) {
      setRect(null);
      return;
    }

    let rafId: number | null = null;

    function measure() {
      const target = targetRef.current;
      if (!target) {
        setRect(null);
        return;
      }
      // effect 冒頭の early return が dragging 中 (= layout 非 null) を保証
      setRect(getDropTargetRect(target, layout ?? undefined));
    }

    measure();

    const shell = document.querySelector("[data-layout-shell]");
    if (!shell) return;

    const observer = new ResizeObserver(() => {
      rafId = requestAnimationFrame(measure);
    });
    observer.observe(shell);

    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [dragOverTarget, draggingPanel, layout, layoutLocked]);

  useGSAP(
    () => {
      // 退場中（フェードアウト中）の要素では pulse を始め直さない。
      if (!rect || !highlightRef.current || isReducedMotion()) return;
      gsap.fromTo(
        highlightRef.current,
        { opacity: 1 },
        {
          opacity: 0.35,
          duration: HIGHLIGHT_PULSE_S,
          ease: "sine.inOut",
          yoyo: true,
          repeat: -1,
        },
      );
    },
    { dependencies: [rect] },
  );

  const visible =
    !!draggingPanel && !layoutLocked && !!dragOverTarget && !!rect;

  // 出入りは DURATIONS.fast でフェードする（ゾーン間の移動は CSS の transition）。
  // ドロップで draggingPanel が null になると LayoutShell がこの overlay ごと外すので、
  // そこではフェードしない（着地はゴーストが担う）。
  return createPortal(
    <AnimatePresence>
      {visible && (
        <motion.div
          key="dnd-highlight"
          data-dnd-highlight
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={
            reduced
              ? { duration: 0 }
              : { duration: DURATIONS.fast, ease: EASINGS.easeOut }
          }
          style={{
            position: "fixed",
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            pointerEvents: "none",
            zIndex: 9998,
            transition: `left ${CSS_DURATIONS.fast} ease, top ${CSS_DURATIONS.fast} ease, width ${CSS_DURATIONS.fast} ease, height ${CSS_DURATIONS.fast} ease`,
          }}
        >
          <div
            ref={highlightRef}
            className="h-full w-full"
            style={{
              borderRadius: "var(--gx-panel-radius)",
              border: `2px dashed ${RING_COLOR}`,
              boxShadow: `0 0 16px 3px ${GLOW_COLOR}`,
              background: "oklch(0.55 0.22 264 / 0.08)",
            }}
          />
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
