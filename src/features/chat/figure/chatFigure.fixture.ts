import type { ChatFigure } from "../../../../electron/shared/chatFigure";

export function star(count: number, prefix = "star"): ChatFigure {
  const nodes = Array.from({ length: count }, (_, index) => ({
    key: `${prefix}-${index}`,
    name: `項目${index}`,
    codexId: `entry-${index}`,
  }));
  return {
    version: 1,
    kind: "relation",
    title: "Relations",
    nodes,
    edges: nodes.slice(1).map((node) => ({
      from: nodes[0].key,
      to: node.key,
      label: "",
      direction: "forward",
    })),
    note: null,
  };
}
