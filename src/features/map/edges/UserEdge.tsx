import {
  memo,
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
} from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  useInternalNode,
  type EdgeProps,
  type Position,
} from "@xyflow/react";
import { useTranslation } from "react-i18next";
import { getFloatingEdgeParams } from "./floatingEdge";
import {
  bendControlPoints,
  bezierAt,
  cubicPath,
  getBackwardPlaceholderPos,
  getBezierControlPoints,
  getLabelPos,
  LABEL_HIT_AREA,
  type ControlPoints,
  type Pt,
} from "./labelGeometry";
import { pendingEdgeLabelEdits } from "../mapApi";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import {
  useLatestValueDraftController,
  type LatestValueDraftPersistContext,
} from "@/application/lifecycle/latestValueDraftController";
import type { QuiescenceParticipantFlushOptions } from "@/application/lifecycle/quiescenceParticipants";

export interface UserEdgeData {
  bend?: number;
  forwardLabel?: string | null;
  backwardLabel?: string | null;
  style?: "solid" | "dashed" | "dotted";
  color?: string;
  direction?: "none" | "forward" | "bidirectional";
  onLabelSave?: (
    field: "forwardLabel" | "backwardLabel",
    label: string | null,
    context?: LatestValueDraftPersistContext,
  ) => void | Promise<void>;
  /**
   * Set by useMapEdges from pendingEdgeLabelEdits. When InlineLabel sees its
   * own field name here, it auto-enters edit mode (used by EdgeContextMenu
   * 「ラベル編集」).
   */
  startEditField?: "forwardLabel" | "backwardLabel" | null;
  [key: string]: unknown;
}

const LABEL_PADDING = 6;

function InlineLabel({
  value,
  color,
  anchorX,
  anchorY,
  controlPoints,
  outwardHint,
  offsetPlaceholder,
  selected,
  field,
  participantId,
  startEditField,
  onSave,
  onAutoEditConsumed,
}: {
  value: string | null | undefined;
  color: string;
  anchorX: number;
  anchorY: number;
  controlPoints: ControlPoints;
  outwardHint: Pt;
  offsetPlaceholder?: boolean;
  selected: boolean;
  field: "forwardLabel" | "backwardLabel";
  participantId: string;
  startEditField?: "forwardLabel" | "backwardLabel" | null;
  onSave: (
    label: string | null,
    context?: LatestValueDraftPersistContext,
  ) => void | Promise<void>;
  onAutoEditConsumed: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const editingRef = useRef(false);
  const mountedRef = useRef(true);
  const draftController = useLatestValueDraftController(
    participantId,
    value ?? "",
    async (raw, context) => {
      const next = raw.trim() || null;
      const previous = value?.trim() || null;
      if (next !== previous) {
        if (context.preexistingDraft) {
          await onSaveRef.current(next, context);
        } else {
          await onSaveRef.current(next);
        }
      }
    },
  );

  // Measured size of the visible label box. Drives the AABB support-function
  // offset so the label clears the curve regardless of its own dimensions.
  const measureRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);

  const startEdit = useCallback(() => {
    if (editingRef.current) return;
    editingRef.current = true;
    draftController.reset(value ?? "");
    setDraft(value ?? "");
    setEditing(true);
  }, [draftController, value]);

  useEffect(() => {
    if (startEditField === field) {
      if (!editingRef.current) startEdit();
      onAutoEditConsumed();
    }
    // value/onAutoEditConsumed intentionally omitted: this should fire only
    // when the signal changes, not when value re-arrives on save.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startEditField, field]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitEdit = useCallback(
    async (options?: QuiescenceParticipantFlushOptions): Promise<void> => {
      if (!editingRef.current) return;
      await draftController.save(options);
      editingRef.current = false;
      if (mountedRef.current) setEditing(false);
    },
    [draftController],
  );

  const cancelEdit = useCallback(() => {
    editingRef.current = false;
    draftController.reset(value ?? "");
    if (mountedRef.current) {
      setDraft(value ?? "");
      setEditing(false);
    }
  }, [draftController, value]);

  useQuiescentDraftParticipant({
    id: participantId,
    scope: { kind: "map-edge-label", entityId: participantId },
    enabled: editing,
    isDirty: () => editingRef.current && draftController.dirty,
    flush: commitEdit,
    discard: cancelEdit,
    recovery: () =>
      editingRef.current
        ? {
            kind: "map-edge-label",
            participantId,
            field,
            label: draftController.latestValue,
          }
        : null,
  });

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const hasText = typeof value === "string" && value.length > 0;
  // Only text needs measuring. The placeholder hit area has a fixed size.

  useLayoutEffect(() => {
    const el = measureRef.current;
    if (!el || !hasText) {
      setSize(null);
      return;
    }
    const update = () => {
      setSize({ w: el.offsetWidth, h: el.offsetHeight });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasText, value, editing]);

  let cx = anchorX;
  let cy = anchorY;
  if (offsetPlaceholder && !hasText && !editing) {
    const pos = getBackwardPlaceholderPos(
      controlPoints,
      outwardHint,
      LABEL_PADDING,
    );
    cx = pos.x;
    cy = pos.y;
  } else if (hasText && size) {
    const { p0, p1, p2, p3 } = controlPoints;
    const pos = getLabelPos(
      p0,
      p1,
      p2,
      p3,
      size.w,
      size.h,
      outwardHint,
      LABEL_PADDING,
    );
    cx = pos.x;
    cy = pos.y;
  }

  return (
    <div
      style={{
        position: "absolute",
        transform: `translate(-50%, -50%) translate(${cx}px,${cy}px)`,
        pointerEvents: "all",
        // React Flow paints each edge <svg> with inline z-index: 0 (creates a
        // stacking context), while .react-flow__edgelabel-renderer is z-auto.
        // Without an explicit z-index here, the edge's interaction stroke wins
        // hit-testing directly over the visible curve, so hovering on the edge
        // midpoint fails to surface「＋ラベル」. Promoting the wrapper past 0
        // keeps the placeholder reachable on the curve itself.
        zIndex: 1,
      }}
      className="nodrag nopan"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        startEdit();
      }}
    >
      {editing ? (
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => {
            draftController.markDirty(e.target.value);
            setDraft(e.target.value);
          }}
          onBlur={() => void commitEdit().catch(() => {})}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") void commitEdit().catch(() => {});
            if (e.key === "Escape") cancelEdit();
            if (e.key !== "Tab") e.stopPropagation();
          }}
          style={{
            fontSize: 11,
            padding: "1px 6px",
            borderRadius: 4,
            border: `1px solid ${color}`,
            background: "var(--background)",
            color: "var(--foreground)",
            outline: "none",
            minWidth: 60,
            maxWidth: 160,
          }}
        />
      ) : value ? (
        <div
          ref={measureRef}
          style={{
            background: "var(--background)",
            border: `1px solid ${color}`,
            borderRadius: 4,
            padding: "1px 6px",
            fontSize: 11,
            color: "var(--foreground)",
            cursor: "default",
            userSelect: "none",
          }}
        >
          {value}
        </div>
      ) : (
        // Stable-size hit area (80×32) regardless of hover/selected state, so
        // the wrapper does not resize between "no button" and "button" — a
        // size swap combined with translate(-50%,-50%) re-centering caused
        // hover detection to oscillate near the hit-area boundary.
        <div
          style={{
            position: "relative",
            ...LABEL_HIT_AREA,
            cursor: "text",
          }}
        >
          {(selected || hovered) && (
            <button
              type="button"
              className="nodrag nopan"
              onClick={(e) => {
                e.stopPropagation();
                startEdit();
              }}
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                transform: "translate(-50%, -50%)",
                background: "var(--background)",
                border: `1px dashed ${color}`,
                borderRadius: 4,
                padding: "1px 6px",
                fontSize: 11,
                color: "var(--muted-foreground)",
                cursor: "pointer",
                whiteSpace: "nowrap",
                opacity: 0.9,
              }}
            >
              {t("map.edge.addLabel")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Visual separation between the two parallel strands when both labels exist.
const PARALLEL_OFFSET = 6;

export const UserEdge = memo(function UserEdge({
  id,
  source,
  target,
  data,
  selected,
}: EdgeProps) {
  const d = data as UserEdgeData;
  // Treat legacy "#000000" default and "currentColor" sentinel as theme-aware:
  // resolve to var(--foreground) so edges adapt to dark/light theme.
  const rawColor = d.color ?? "currentColor";
  const isThemed = rawColor === "currentColor" || rawColor === "#000000";
  const color = isThemed ? "var(--foreground)" : rawColor;
  const edgeStyle = d.style ?? "solid";
  const direction = d.direction ?? "none";

  // Once an InlineLabel consumes the auto-edit signal, clear the module-level
  // map so a subsequent re-render does not re-enter edit mode involuntarily.
  const onAutoEditConsumed = useCallback(() => {
    if (id.startsWith("user:")) {
      pendingEdgeLabelEdits.delete(id.slice("user:".length));
    }
  }, [id]);

  // Floating edge: anchor at the node-rectangle border closest to the other
  // node, instead of at a fixed handle position. Both nodes use a single
  // invisible handle that covers their entire bounds, so the visual
  // attachment point is computed from node geometry every render.
  const sourceNode = useInternalNode(source);
  const targetNode = useInternalNode(target);

  const params =
    sourceNode && targetNode
      ? getFloatingEdgeParams(sourceNode, targetNode)
      : null;

  const forwardHasText =
    typeof d.forwardLabel === "string" && d.forwardLabel.length > 0;
  const backwardHasText =
    typeof d.backwardLabel === "string" && d.backwardLabel.length > 0;
  // The backward「＋ラベル」affordance only appears once the forward label
  // exists, so a labelless edge surfaces a single "＋ラベル" entry point.
  // Parallel rendering kicks in only after the backward label actually has
  // text — otherwise the backward affordance shares the single curve.
  const showBackwardSlot = forwardHasText || backwardHasText;
  const parallel = backwardHasText;

  if (!params) return null;
  const { sx, sy, tx, ty, sourcePos, targetPos } = params;
  const bend = d.bend ?? 0;
  const dxv = tx - sx;
  const dyv = ty - sy;
  const len = Math.hypot(dxv, dyv);
  // Unit perpendicular to source→target. Zero-length fallback keeps degenerate
  // self-loops from producing NaN coordinates.
  const nx = len > 0 ? -dyv / len : 0;
  const ny = len > 0 ? dxv / len : 0;

  // 描画とラベルの位置・接線には同じ曲線を使う。裏の筋も元の線の法線で曲げる。
  function strand(
    sourceX: number,
    sourceY: number,
    sourcePosition: Position,
    targetX: number,
    targetY: number,
    targetPosition: Position,
  ) {
    const cp = getBezierControlPoints(
      sourceX,
      sourceY,
      sourcePosition,
      targetX,
      targetY,
      targetPosition,
    );
    if (!bend) {
      const [path, x, y] = getBezierPath({
        sourceX,
        sourceY,
        sourcePosition,
        targetX,
        targetY,
        targetPosition,
      });
      return { path, x, y, control: cp };
    }
    const control = bendControlPoints(cp, nx, ny, bend);
    const { p0, p1, p2, p3 } = control;
    const { x, y } = bezierAt(p0, p1, p2, p3, 0.5);
    return { path: cubicPath(control), x, y, control };
  }

  const single = strand(sx, sy, sourcePos, tx, ty, targetPos);

  // Parallel-strand layout: shift the endpoints perpendicular to the chord so
  // forward and backward labels each ride their own visible line.
  const offX = nx * PARALLEL_OFFSET;
  const offY = ny * PARALLEL_OFFSET;
  const forward = strand(
    sx + offX,
    sy + offY,
    sourcePos,
    tx + offX,
    ty + offY,
    targetPos,
  );
  const backward = strand(
    tx - offX,
    ty - offY,
    targetPos,
    sx - offX,
    sy - offY,
    sourcePos,
  );
  const front = parallel ? forward : single;
  const back = parallel ? backward : single;

  // Chord-normal hints used to anchor the label's side. Sign is fed into
  // getLabelPos and reconciled against the tangent normal; this preserves
  // continuity through near-linear configurations (no teleport across the
  // chord when the curve straightens).
  const chordN: Pt = { x: nx, y: ny };
  const chordNNeg: Pt = { x: -nx, y: -ny };
  // 単線は曲がりの外側、曲げない場合は従来の −N。表裏の筋は各筋の外側。
  const positiveSide = parallel || bend > 0;
  const forwardHint = positiveSide ? chordN : chordNNeg;
  const backwardHint = positiveSide ? chordNNeg : chordN;

  const strokeDasharray =
    edgeStyle === "dashed" ? "6 3" : edgeStyle === "dotted" ? "2 3" : undefined;

  const arrowEnd = `url(#arrow-${id})`;
  const arrowStart = `url(#arrow-start-${id})`;

  const baseStyle = {
    stroke: color,
    strokeWidth: selected ? 3 : 2,
    strokeDasharray,
    opacity: selected ? 1 : 0.75,
  };

  return (
    <>
      <defs>
        <marker
          id={`arrow-${id}`}
          markerWidth="8"
          markerHeight="8"
          refX="6"
          refY="3"
          orient="auto"
        >
          <path d="M0,0 L0,6 L8,3 z" style={{ fill: color }} />
        </marker>
        {direction === "bidirectional" && !parallel && (
          <marker
            id={`arrow-start-${id}`}
            markerWidth="8"
            markerHeight="8"
            refX="2"
            refY="3"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L0,6 L8,3 z" style={{ fill: color }} />
          </marker>
        )}
      </defs>

      {parallel ? (
        <>
          <BaseEdge
            id={id}
            path={forward.path}
            style={baseStyle}
            markerEnd={
              direction === "forward" || direction === "bidirectional"
                ? arrowEnd
                : undefined
            }
          />
          <BaseEdge
            id={`${id}-backward`}
            path={backward.path}
            style={baseStyle}
            markerEnd={direction === "bidirectional" ? arrowEnd : undefined}
          />
        </>
      ) : (
        <BaseEdge
          id={id}
          path={single.path}
          style={baseStyle}
          markerEnd={
            direction === "forward" || direction === "bidirectional"
              ? arrowEnd
              : undefined
          }
          markerStart={direction === "bidirectional" ? arrowStart : undefined}
        />
      )}

      <EdgeLabelRenderer>
        <InlineLabel
          value={d.forwardLabel}
          color={color}
          anchorX={front.x}
          anchorY={front.y}
          controlPoints={front.control}
          outwardHint={forwardHint}
          selected={!!selected}
          field="forwardLabel"
          participantId={`map-edge-label:${id}:forwardLabel`}
          startEditField={d.startEditField}
          onSave={(label, context) => {
            if (context) {
              return d.onLabelSave?.("forwardLabel", label, context);
            }
            return d.onLabelSave?.("forwardLabel", label);
          }}
          onAutoEditConsumed={onAutoEditConsumed}
        />
        {showBackwardSlot && (
          <InlineLabel
            value={d.backwardLabel}
            color={color}
            anchorX={back.x}
            anchorY={back.y}
            controlPoints={back.control}
            outwardHint={backwardHint}
            offsetPlaceholder={!parallel && bend !== 0}
            selected={!!selected}
            field="backwardLabel"
            participantId={`map-edge-label:${id}:backwardLabel`}
            startEditField={d.startEditField}
            onSave={(label, context) => {
              if (context) {
                return d.onLabelSave?.("backwardLabel", label, context);
              }
              return d.onLabelSave?.("backwardLabel", label);
            }}
            onAutoEditConsumed={onAutoEditConsumed}
          />
        )}
      </EdgeLabelRenderer>
    </>
  );
});
