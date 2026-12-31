import { memo } from "react";
import { parseChatMessageMetadata } from "../chatTypes";
import { ChatFigureTextList } from "./ChatFigureTextList";
import { parseStoredChatFigure } from "@/../electron/shared/chatFigure";

type ChatFigureTranscriptTextProps =
  | { metadata?: string | null }
  | { calls: unknown[] };

function FigureTranscript(props: ChatFigureTranscriptTextProps) {
  const calls =
    "calls" in props
      ? props.calls
      : parseChatMessageMetadata(props.metadata).tool_calls;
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

export const ChatFigureTranscriptText = memo(FigureTranscript);
