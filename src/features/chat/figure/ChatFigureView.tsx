import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";
import { ChatFigureNode } from "./ChatFigureNode";
import { ChatFigureTextList } from "./ChatFigureTextList";
import { layoutFigure, validFigure } from "./chatFigureLayout";
import "./chatFigureTranslations";

interface ChatFigureViewProps {
  figure: ChatFigure;
  entries: ReadonlyMap<string, { name: string; color: string }> | null;
  registered: readonly boolean[] | null;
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
  const layout = useMemo(() => {
    if (!validFigure(figure)) return null;
    try {
      return layoutFigure(figure);
    } catch {
      return undefined;
    }
  }, [figure]);
  const [toggle, setToggle] = useState<{ figure: ChatFigure; open: boolean }>();
  if (layout === null) return null;
  const textOpen = toggle?.figure === figure ? toggle.open : !layout;
  const openFor = ({ codexId }: ChatFigure["nodes"][number]) =>
    codexId !== null && entries?.has(codexId)
      ? () => onOpenEntry(codexId)
      : undefined;
  const nameFor = (node: ChatFigure["nodes"][number]) => {
    if (node.codexId === null)
      return `${node.name} — ${t("chatFigure.noEntry")}`;
    if (!entries) return node.name;
    const name = entries.get(node.codexId)?.name;
    return typeof name === "string"
      ? name
      : `${node.name}${t("chatFigure.missingEntry")}`;
  };

  return (
    <section className="chat-figure">
      <h3>{figure.title}</h3>
      {layout && (
        <div className="overflow-auto rounded border border-border">
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width={layout.width}
            height={layout.height}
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
            {layout.routes.map(({ index, d }) => {
              const edge = figure.edges[index];
              const matched = registered?.[index];
              return (
                <path
                  key={index}
                  d={d}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  opacity={matched === undefined ? 0.55 : undefined}
                  strokeDasharray={
                    matched === undefined ? "2 4" : matched ? undefined : "6 4"
                  }
                  markerEnd={
                    edge.direction === "forward"
                      ? `url(#${arrowId})`
                      : undefined
                  }
                />
              );
            })}
            {layout.routes.map(({ index, x, y, arrow }) => {
              const { label, direction } = figure.edges[index];
              const chars = [...label];
              const short = chars.length > 10;
              return (
                <g key={index}>
                  {short && <title>{label}</title>}
                  {arrow && direction === "forward" && (
                    <polygon
                      transform={arrow}
                      points="81,-5 91,0 81,5"
                      opacity={
                        registered?.[index] === undefined ? 0.55 : undefined
                      }
                      fill="currentColor"
                    />
                  )}
                  {label && (
                    <text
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
                      {short ? `${chars.slice(0, 9).join("")}…` : label}
                    </text>
                  )}
                </g>
              );
            })}
            {figure.nodes.map((node, index) => (
              <ChatFigureNode
                key={node.key}
                node={node}
                name={nameFor(node)}
                color={
                  node.codexId === null
                    ? "currentColor"
                    : (entries?.get(node.codexId)?.color ?? "currentColor")
                }
                {...layout.points[index]}
                onOpen={openFor(node)}
              />
            ))}
          </svg>
        </div>
      )}
      <button
        type="button"
        aria-expanded={textOpen}
        onClick={() => setToggle({ figure, open: !textOpen })}
      >
        {t("chatFigure.textView")}
      </button>
      {textOpen && (
        <ChatFigureTextList
          figure={figure}
          registered={registered}
          nameFor={nameFor}
          openFor={openFor}
        />
      )}
    </section>
  );
}
