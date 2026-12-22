import {
  AGENT_RUN_FIXED_TEXT_KEYS,
  type AgentRunFixedTexts,
} from "@/../electron/shared/agentRunResumeWire";
import { ensureAgentApprovalTranslations } from "@/features/chat/components/agentApproval/agentApprovalTranslations";
import i18next from "@/lib/i18n";

/**
 * 再開の claim に載せる固定の結果の文（表示中の言語）。main は同梱の正本と照合する。
 * 1 つでも欠ければ載せない。載せない要求は main が claim の前に断る。
 */
export function readResumeFixedTexts(): AgentRunFixedTexts | undefined {
  ensureAgentApprovalTranslations();
  const texts: Partial<AgentRunFixedTexts> = {};
  for (const key of AGENT_RUN_FIXED_TEXT_KEYS) {
    const path = `chat.agentApproval.gate.${key}` as const;
    if (!i18next.exists(path)) return;
    texts[key] = i18next.t(path);
  }
  return texts as AgentRunFixedTexts;
}
