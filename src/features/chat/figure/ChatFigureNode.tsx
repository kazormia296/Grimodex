import type { ChatFigure } from "../../../../electron/shared/chatFigure";

interface ChatFigureNodeProps {
  node: ChatFigure["nodes"][number];
  name: string;
  color: string;
  x: number;
  y: number;
  onOpenEntry(codexId: string): void;
}

export function ChatFigureNode({
  node,
  name,
  color,
  x,
  y,
  onOpenEntry,
}: ChatFigureNodeProps) {
  const content = (
    <g transform={`translate(${x} ${y})`}>
      <rect
        x="-75"
        y="-22"
        width="150"
        height="44"
        rx="8"
        fill="var(--background, white)"
        stroke={color}
        strokeWidth="2"
        strokeDasharray={node.codexId === null ? "5 3" : undefined}
      />
      <text textAnchor="middle" dominantBaseline="central" fill={color}>
        {name}
      </text>
    </g>
  );
  if (node.codexId === null) return <g>{content}</g>;

  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={name}
      onClick={() => onOpenEntry(node.codexId!)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpenEntry(node.codexId!);
        }
      }}
      style={{ cursor: "pointer" }}
    >
      {content}
    </g>
  );
}
