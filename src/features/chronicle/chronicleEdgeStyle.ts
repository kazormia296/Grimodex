export const CAUSAL_EDGE_DASHARRAY = "5 4";

export const TEMPORAL_EDGE_STYLE = {
  stroke: "var(--muted-foreground)",
  strokeWidth: 1.5,
} as const;

export const DATE_EDGE_STYLE = {
  normal: {
    line: { className: "stroke-muted-foreground/60", strokeWidth: 1.4 },
    arrow: "fill-muted-foreground/60",
  },
  conflict: {
    line: { className: "stroke-red-500", strokeWidth: 2 },
    arrow: "fill-red-500",
  },
} as const;
