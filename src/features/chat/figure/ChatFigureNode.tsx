import type { ChatFigure } from "../../../../electron/shared/chatFigure";
import { BOX_HEIGHT, BOX_WIDTH } from "./chatFigureLayout";

interface ChatFigureNodeProps {
  node: ChatFigure["nodes"][number];
  name: string;
  color: string;
  x: number;
  y: number;
  onOpen?: () => void;
}

export function ChatFigureNode({
  node,
  name,
  color,
  x,
  y,
  onOpen,
}: ChatFigureNodeProps) {
  const content = (
    <g transform={`translate(${x} ${y})`} style={{ color }}>
      <rect
        x={-BOX_WIDTH / 2}
        y={-BOX_HEIGHT / 2}
        width={BOX_WIDTH}
        height={BOX_HEIGHT}
        rx="8"
        fill="var(--background, white)"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={node.codexId === null ? "5 3" : undefined}
      />
      <foreignObject
        x={-BOX_WIDTH / 2 + 8}
        y={-BOX_HEIGHT / 2}
        width={BOX_WIDTH - 16}
        height={BOX_HEIGHT}
        aria-hidden={!!onOpen}
      >
        <div
          title={name}
          className="truncate text-center"
          style={{ lineHeight: `${BOX_HEIGHT}px` }}
        >
          {name}
        </div>
      </foreignObject>
    </g>
  );
  if (!onOpen) return content;

  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={name}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      style={{ cursor: "pointer" }}
    >
      {content}
    </g>
  );
}
