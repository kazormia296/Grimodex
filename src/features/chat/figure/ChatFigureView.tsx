import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";
import { ChatFigureNode } from "./ChatFigureNode";
import { ChatFigureTextList } from "./ChatFigureTextList";
import {
  border,
  cachedLayout,
  layoutKey,
  loadLayout,
  placeLabels,
} from "./chatFigureLayout";
import "./chatFigureTranslations";

interface ChatFigureViewProps {
  figure: ChatFigure;
  entries: ReadonlyMap<string, { name: string; color: string }>;
  registered: readonly boolean[];
  onOpenEntry(codexId: string): void;
}

export function ChatFigureView({
  figure,
  entries,
  registered,
  onOpenEntry,
}: ChatFigureViewProps) {
  const { t } = useTranslation();
  const arrowId = useId();
  const key = layoutKey(figure);
  const [result, setResult] = useState(() => ({
    key,
    layout: key ? cachedLayout(key) : undefined,
  }));
  const [textOpen, setTextOpen] = useState(false);

  useEffect(() => {
    if (!key) return;
    const cached = cachedLayout(key);
    if (cached) {
      setResult({ key, layout: cached });
      return;
    }
    let active = true;
    void loadLayout(key).then(
      (layout) => {
        if (active) setResult({ key, layout });
      },
      () => {
        if (active) setTextOpen(true);
      },
    );
    return () => {
      active = false;
    };
  }, [key]);

  if (!key) return null;
  const layout = result.key === key ? result.layout : undefined;
  const labels = layout && placeLabels(layout, figure.edges);
  const nameFor = (node: ChatFigure["nodes"][number]) => {
    if (node.codexId === null)
      return `${node.name} — ${t("chatFigure.noEntry")}`;
    const name = entries.get(node.codexId)?.name;
    return typeof name === "string"
      ? name
      : `${node.name}${t("chatFigure.missingEntry")}`;
  };

  return (
    <section className="chat-figure">
      <h3>{figure.title}</h3>
      {layout && labels && (
        <div className="overflow-auto">
          <svg
            viewBox={`0 0 ${labels.width} ${labels.height}`}
            width={labels.width}
            height={labels.height}
            role="group"
          >
            <defs>
              <marker
                id={arrowId}
                markerWidth="8"
                markerHeight="8"
                refX="8"
                refY="4"
                orient="auto"
              >
                <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
              </marker>
            </defs>
            {figure.edges.map((edge, index) => {
              if (edge.from === edge.to) return null;
              const from = layout.points.get(edge.from)!;
              const to = layout.points.get(edge.to)!;
              const start = border(from, to);
              const end = border(to, from);
              return (
                <line
                  key={index}
                  x1={start.x}
                  y1={start.y}
                  x2={end.x}
                  y2={end.y}
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeDasharray={
                    registered[index] === true ? undefined : "6 4"
                  }
                  markerEnd={
                    edge.direction === "forward"
                      ? `url(#${arrowId})`
                      : undefined
                  }
                />
              );
            })}
            {labels.items.map(({ x, y, label }, index) => (
              <text
                key={index}
                x={x}
                y={y}
                fontSize="14"
                textAnchor="middle"
                dominantBaseline="central"
                fill="var(--foreground, currentColor)"
                stroke="var(--background, white)"
                strokeWidth="4"
                paintOrder="stroke"
              >
                {label}
              </text>
            ))}
            {figure.nodes.map((node) => (
              <ChatFigureNode
                key={node.key}
                node={node}
                name={nameFor(node)}
                color={
                  node.codexId === null
                    ? "currentColor"
                    : (entries.get(node.codexId)?.color ?? "currentColor")
                }
                {...layout.points.get(node.key)!}
                onOpenEntry={onOpenEntry}
              />
            ))}
          </svg>
        </div>
      )}
      <button
        type="button"
        aria-expanded={textOpen}
        onClick={() => setTextOpen((open) => !open)}
      >
        {t("chatFigure.textView")}
      </button>
      {textOpen && (
        <ChatFigureTextList
          figure={figure}
          registered={registered}
          nameFor={nameFor}
          onOpenEntry={onOpenEntry}
        />
      )}
    </section>
  );
}
