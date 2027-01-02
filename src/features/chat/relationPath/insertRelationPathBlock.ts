import type { PreparedChatContext } from "@/application/chat/chatContextPreparation";
import { getChatSystemPrompts } from "@/prompts/index";
import { PROMPT_DATA_TAGS } from "@/prompts/shared/dataLayerRegistry";
import { wrapDataLayer } from "../context/promptLayer";
import { RelationPathSendError } from "./relationPathSendError";
import { bindChatSendSources, chatSourcesForSend } from "../chatSendContext";

export const relationPathBlock = (text: string) =>
  wrapDataLayer(text, PROMPT_DATA_TAGS.l4);

export function insertRelationPathBlock(
  context: PreparedChatContext,
  block: string,
  tokens: number,
  lang: "ja" | "en",
): PreparedChatContext {
  const reminder = getChatSystemPrompts(lang).dataBoundaryReminder;
  const { prompt, volatileTail } = context;
  if (
    volatileTail !== undefined &&
    prompt.includes(reminder) !== volatileTail.includes(reminder)
  ) {
    throw new RelationPathSendError();
  }
  const insert = (text: string) => {
    const at = text.lastIndexOf(reminder);
    return at < 0
      ? `${text ? text + "\n" : ""}${block}\n${reminder}`
      : `${text.slice(0, at)}${block}\n${text.slice(at)}`;
  };
  const sources = chatSourcesForSend(context);
  return bindChatSendSources(
    {
      ...context,
      prompt: insert(prompt),
      volatileTail: insert(volatileTail ?? ""),
      totalTokens: context.totalTokens + tokens,
      layers: context.layers.map((row) =>
        row.layer === "L4" ? { ...row, used: row.used + tokens } : row,
      ),
      ...(context.injectionExposure && {
        injectionExposure: { ...context.injectionExposure, unrecorded: true },
      }),
    },
    sources && {
      ...sources,
      without(omitted) {
        const system = sources.without(omitted);
        return {
          ...system,
          prompt: insert(system.prompt),
          volatileTail: insert(system.volatileTail ?? ""),
        };
      },
    },
  );
}
