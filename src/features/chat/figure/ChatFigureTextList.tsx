import { useTranslation } from "react-i18next";
import type { ChatFigure } from "../../../../electron/shared/chatFigure";

interface ChatFigureTextListProps {
  figure: ChatFigure;
  registered: readonly boolean[] | null;
  nameFor(node: ChatFigure["nodes"][number]): string;
  openFor(node: ChatFigure["nodes"][number]): (() => void) | undefined;
}

export function ChatFigureTextList({
  figure,
  registered,
  nameFor,
  openFor,
}: ChatFigureTextListProps) {
  const { t } = useTranslation();

  return (
    <div>
      <ul>
        {figure.nodes.map((node) => {
          const open = openFor(node);
          return (
            <li key={node.key}>
              {open ? (
                <button type="button" onClick={open}>
                  {nameFor(node)}
                </button>
              ) : (
                <span>{nameFor(node)}</span>
              )}
            </li>
          );
        })}
      </ul>
      <ul>
        {figure.edges.map((edge, index) => (
          <li key={`${edge.from}-${edge.to}-${index}`}>
            {nameFor(figure.nodes.find((node) => node.key === edge.from)!)}
            {edge.direction === "forward" ? " → " : " — "}
            {nameFor(figure.nodes.find((node) => node.key === edge.to)!)}
            {edge.label && `: ${edge.label}`}
            {registered?.[index] !== undefined &&
              `: ${
                registered[index] === true
                  ? t("chatFigure.registered")
                  : t("chatFigure.aiRead")
              }`}
          </li>
        ))}
      </ul>
    </div>
  );
}
