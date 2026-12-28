import { parseChatMessageMetadata } from "../chatTypes";
import { ChatFigureTextList } from "./ChatFigureTextList";
import { parseStoredChatFigure } from "@/../electron/shared/chatFigure";

interface ChatFigureTranscriptTextProps {
  metadata?: string | null;
}

export function ChatFigureTranscriptText({
  metadata,
}: ChatFigureTranscriptTextProps) {
  const calls = parseChatMessageMetadata(metadata).tool_calls;
  if (!Array.isArray(calls)) return null;

  return (
    <div>
      {calls.map((call, index) => {
        if (!call || typeof call !== "object" || Array.isArray(call))
          return null;
        const record = call as Record<string, unknown>;
        if (record.name !== "show_figure") return null;
        const figure = parseStoredChatFigure(record.figure);
        if (!figure) return null;
        return (
          <section key={index}>
            <h4>{figure.title}</h4>
            <ChatFigureTextList
              figure={figure}
              registered={null}
              nameFor={(node) => node.name}
              openFor={() => undefined}
            />
          </section>
        );
      })}
    </div>
  );
}
