import {
  Position,
  type InternalNode,
  type Node,
  type XYPosition,
} from "@xyflow/react";

// 接した節点でも線ごとに右クリックできるよう、短い分けた線は両端を 24px ずつ広げる。
const SHORT_PARALLEL_EDGE_PX = 24;

function nodeCenter(node: InternalNode<Node>): XYPosition {
  const { x, y } = node.internals.positionAbsolute;
  return {
    x: x + (node.measured?.width ?? 0) / 2,
    y: y + (node.measured?.height ?? 0) / 2,
  };
}

/**
 * Returns the point where the line from `target`'s center to `intersectionNode`'s
 * center crosses the rectangle of `intersectionNode`. Used to anchor floating
 * edges at the node's border instead of at a fixed handle position.
 *
 * Adapted from React Flow's official Floating Edges example.
 */
function getNodeIntersection(
  intersectionNode: InternalNode<Node>,
  { x: x2, y: y2 }: XYPosition,
  { x: x1, y: y1 }: XYPosition,
): XYPosition {
  const w = (intersectionNode.measured?.width ?? 0) / 2;
  const h = (intersectionNode.measured?.height ?? 0) / 2;

  if (w === 0 || h === 0) return { x: x2, y: y2 };

  const xx1 = (x1 - x2) / (2 * w) - (y1 - y2) / (2 * h);
  const yy1 = (x1 - x2) / (2 * w) + (y1 - y2) / (2 * h);
  const denom = Math.abs(xx1) + Math.abs(yy1);
  if (denom === 0) return { x: x2, y: y2 };
  const a = 1 / denom;
  const xx3 = a * xx1;
  const yy3 = a * yy1;
  const x = w * (xx3 + yy3) + x2;
  const y = h * (-xx3 + yy3) + y2;
  return { x, y };
}

/** Which side of the node the intersection point falls on. */
function getEdgePosition(
  node: InternalNode<Node>,
  intersectionPoint: XYPosition,
): Position {
  const nx = Math.round(node.internals.positionAbsolute.x);
  const ny = Math.round(node.internals.positionAbsolute.y);
  const w = node.measured?.width ?? 0;
  const h = node.measured?.height ?? 0;
  const px = Math.round(intersectionPoint.x);
  const py = Math.round(intersectionPoint.y);

  if (px <= nx + 1) return Position.Left;
  if (px >= nx + w - 1) return Position.Right;
  if (py <= ny + 1) return Position.Top;
  if (py >= ny + h - 1) return Position.Bottom;
  return Position.Top;
}

/** Computes start/end points and side hints for a floating edge between two nodes. */
export function getFloatingEdgeParams(
  source: InternalNode<Node>,
  target: InternalNode<Node>,
  inParallelGroup = false,
) {
  const from = nodeCenter(source);
  const to = nodeCenter(target);
  const start = getNodeIntersection(source, from, to);
  const end = getNodeIntersection(target, to, from);
  const sourcePos = getEdgePosition(source, start);
  const targetPos = getEdgePosition(target, end);
  if (
    inParallelGroup &&
    Math.hypot(end.x - start.x, end.y - start.y) < SHORT_PARALLEL_EDGE_PX
  ) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    if (distance > 0) {
      const scale = SHORT_PARALLEL_EDGE_PX / distance;
      start.x -= dx * scale;
      start.y -= dy * scale;
      end.x += dx * scale;
      end.y += dy * scale;
    }
  }
  return {
    sx: start.x,
    sy: start.y,
    tx: end.x,
    ty: end.y,
    sourcePos,
    targetPos,
  };
}
