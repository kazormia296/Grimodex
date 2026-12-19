import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { useSettingsStore } from "@/features/settings/settingsStore";
import {
  englishPromptsPending,
  getAgentControlPrompts,
  loadEnglishPrompts,
} from "@/prompts/index";

/**
 * 英語の作品の指示文を、チャットの送信の処理へ渡す口。
 * 送信の処理（chatTurnStoreActions）は指示文の本体を直接 import せず、この口を依存として受け取る。
 */
export interface ChatEnglishPromptPort {
  /**
   * 英語の作品で指示文が未読込なら、読込を裏で始めて通知し、true を返す（送信を止める）。
   * 予約・書込みより前に呼ぶ。日本語へは落とさない。
   */
  guard: () => boolean;
  /** agent 制御の指示文（作品の言語の分）。 */
  agentControl: typeof getAgentControlPrompts;
}

export const chatEnglishPrompts: ChatEnglishPromptPort = {
  guard: () => {
    if (!englishPromptsPending(useSettingsStore.getState().projectLanguage)) {
      return false;
    }
    void loadEnglishPrompts().catch(() => undefined);
    toast.error(i18next.t("chat.englishPromptsUnavailable"));
    return true;
  },
  agentControl: getAgentControlPrompts,
};
