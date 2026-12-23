import { toast } from "sonner";
import { copyInlineAiSourcesToPrompt } from "./inlineAiBodySources";
import i18next from "@/lib/i18n";
import { englishPromptsPending, loadEnglishPrompts } from "@/prompts/index";
import {
  buildSystemPrompt as buildInlineSystemPrompt,
  buildUserPrompt as buildInlineUserPrompt,
} from "@/features/editor/inlineAi/inlineAiApi";
import type {
  InlineAiCommand,
  InlineAiContext,
} from "@/features/editor/inlineAi/inlineAiTypes";
import type { AbInlineState } from "@/features/editor/EditorPaneOverlays";

/**
 * 英語の作品の指示文が読めなければ、判定や送信の前に止めて知らせる（日本語へは落とさない）。
 * 止めたら true を返す。読込は裏で続ける。
 */
export function blockEnglishAb(lang: string): boolean {
  if (!englishPromptsPending(lang)) return false;
  void loadEnglishPrompts().catch(() => undefined);
  toast.error(i18next.t("chat.englishPromptsUnavailable"));
  return true;
}

/** A/B の作業に渡す messages（system と user）を組み立てる。 */
export function buildAbMessages(
  command: InlineAiCommand,
  context: InlineAiContext,
  lang: string,
): AbInlineState["messages"] {
  const messages: AbInlineState["messages"] = [
    {
      role: "system",
      content: buildInlineSystemPrompt(command, context, lang),
    },
    {
      role: "user",
      content: buildInlineUserPrompt(command, context, lang),
    },
  ];
  copyInlineAiSourcesToPrompt(context, messages[0]);
  return messages;
}
