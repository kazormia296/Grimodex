import { useTranslation } from "react-i18next";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";

interface ChatFigureTextListProps {
  figure: ChatFigure;
  registered: readonly boolean[];
  nameFor(node: ChatFigure["nodes"][number]): string;
  onOpenEntry(codexId: string): void;
}

export function ChatFigureTextList({
  figure,
  registered,
  nameFor,
  onOpenEntry,
}: ChatFigureTextListProps) {
  const { t } = useTranslation();

  return (
    <div>
      <ul>
        {figure.nodes.map((node) => (
          <li key={node.key}>
            {node.codexId === null ? (
              <span>{nameFor(node)}</span>
            ) : (
              <button type="button" onClick={() => onOpenEntry(node.codexId!)}>
                {nameFor(node)}
              </button>
            )}
          </li>
        ))}
      </ul>
      <ul>
        {figure.edges.map((edge, index) => (
          <li key={`${edge.from}-${edge.to}-${index}`}>
            {nameFor(figure.nodes.find((node) => node.key === edge.from)!)}
            {edge.direction === "forward" ? " → " : " — "}
            {nameFor(figure.nodes.find((node) => node.key === edge.to)!)}
            {edge.label && `: ${edge.label}`}:{" "}
            {registered[index] === true
              ? t("chatFigure.registered")
              : t("chatFigure.aiRead")}
          </li>
        ))}
      </ul>
    </div>
  );
}
