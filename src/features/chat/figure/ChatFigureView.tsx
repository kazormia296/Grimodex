import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";
import { ChatFigureNode } from "./ChatFigureNode";
import { ChatFigureTextList } from "./ChatFigureTextList";
import "./chatFigureTranslations";
interface ChatFigureViewProps {
  figure: ChatFigure;
  entries: ReadonlyMap<string, { name: string; color: string }>;
  registered: readonly boolean[];
  onOpenEntry(codexId: string): void;
}

interface Position {
  id: string;
  x: number;
  y: number;
}

const LAYOUT_CACHE_LIMIT = 128;
const layoutCache = new Map<string, readonly Position[]>();
function cacheLayout(key: string, positions: readonly Position[]): void {
  layoutCache.delete(key);
  layoutCache.set(key, positions);
  if (layoutCache.size > LAYOUT_CACHE_LIMIT) {
    const oldest = layoutCache.keys().next().value;
    if (oldest !== undefined) layoutCache.delete(oldest);
  }
}

function layoutKey(figure: ChatFigure): string {
  return JSON.stringify([figure.nodes, figure.edges]);
}
export function ChatFigureView({
  figure,
  entries,
  registered,
  onOpenEntry,
}: ChatFigureViewProps) {
  const { t } = useTranslation();
  const key = layoutKey(figure);
  const [positions, setPositions] = useState<readonly Position[]>(
    () => layoutCache.get(key) ?? [],
  );
  const [textOpen, setTextOpen] = useState(false);
  const [layoutFailed, setLayoutFailed] = useState(false);

  useEffect(() => {
    const cached = layoutCache.get(key);
    if (cached) {
      setPositions(cached);
      return;
    }
    let active = true;
    setPositions([]);
    setLayoutFailed(false);
    void import("../../map/layouts/forceEngine")
      .then(({ WorkerForceLayoutEngine }) =>
        new WorkerForceLayoutEngine().run({
          nodes: figure.nodes.map((node) => ({ id: node.key })),
          links: figure.edges.map((edge) => ({
            source: edge.from,
            target: edge.to,
            strength: 0.3,
          })),
          options: { width: 900, height: 560, iterations: 180, randomSeed: 42 },
        }),
      )
      .then((result) => {
        if (!active) return;
        cacheLayout(key, result.positions);
        setPositions(result.positions);
      })
      .catch(() => {
        if (active) {
          setPositions([]);
          setLayoutFailed(true);
        }
      });
    return () => {
      active = false;
    };
  }, [figure, key]);

  const positionById = new Map(
    positions.map((position) => [position.id, position]),
  );
  const positioned =
    figure.nodes.length > 0 &&
    figure.nodes.every((node) => positionById.has(node.key));
  const nodePosition = (nodeKey: string) => positionById.get(nodeKey);
  const points = figure.nodes.map((node) => nodePosition(node.key));
  const minX = Math.min(...points.map((point) => point?.x ?? 0));
  const maxX = Math.max(...points.map((point) => point?.x ?? 0));
  const minY = Math.min(...points.map((point) => point?.y ?? 0));
  const maxY = Math.max(...points.map((point) => point?.y ?? 0));
  const scale = Math.min(
    760 / Math.max(1, maxX - minX),
    440 / Math.max(1, maxY - minY),
    1,
  );
  const nameFor = (node: ChatFigure["nodes"][number]) => {
    if (node.codexId === null)
      return `${node.name} — ${t("chatFigure.noEntry")}`;
    return (
      entries.get(node.codexId)?.name ??
      `${node.name}${t("chatFigure.missingEntry")}`
    );
  };
  const pointFor = (nodeKey: string) => {
    const point = nodePosition(nodeKey);
    return point
      ? { x: 70 + (point.x - minX) * scale, y: 60 + (point.y - minY) * scale }
      : { x: 70, y: 60 };
  };

  return (
    <section className="chat-figure" aria-label={figure.title}>
      <h3>{figure.title}</h3>
      {positioned && (
        <svg viewBox="0 0 900 560" role="img" aria-label={figure.title}>
          {figure.edges.map((edge, index) => {
            const from = pointFor(edge.from);
            const to = pointFor(edge.to);
            const isRegistered = registered[index] === true;
            return (
              <g key={`${edge.from}-${edge.to}-${index}`}>
                <line
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeDasharray={isRegistered ? undefined : "6 4"}
                  markerEnd={
                    edge.direction === "forward"
                      ? "url(#chat-figure-arrow)"
                      : undefined
                  }
                />
                {edge.label && (
                  <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2 - 5}>
                    {edge.label}
                  </text>
                )}
              </g>
            );
          })}
          <defs>
            <marker
              id="chat-figure-arrow"
              markerWidth="8"
              markerHeight="8"
              refX="7"
              refY="4"
              orient="auto"
            >
              <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
            </marker>
          </defs>
          {figure.nodes.map((node) => {
            const point = pointFor(node.key);
            return (
              <ChatFigureNode
                key={node.key}
                node={node}
                name={nameFor(node)}
                color={
                  node.codexId === null
                    ? "currentColor"
                    : (entries.get(node.codexId)?.color ?? "currentColor")
                }
                x={point.x}
                y={point.y}
                onOpenEntry={onOpenEntry}
              />
            );
          })}
        </svg>
      )}
      <button
        type="button"
        aria-expanded={textOpen}
        onClick={() => setTextOpen((open) => !open)}
      >
        {t("chatFigure.textView")}
      </button>
      {(textOpen || layoutFailed) && (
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
