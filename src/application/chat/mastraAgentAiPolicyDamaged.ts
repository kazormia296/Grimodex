import { getAiPolicyClassification } from "@/features/ai-policy/parse";
import { cliFailureKeys } from "@/features/chat/cliFailureText";
import { useProjectStore } from "@/features/project/projectStore";
import i18next from "@/lib/i18n";
import { MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN } from "./mastraAgentTurnProductGate";

export function summaryDeferred(projectId: string | null): boolean {
  if (!MASTRA_AGENT_TURN_PRODUCT_GATE_OPEN) return false;
  const project = useProjectStore
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  if (!project) return false;
  const policy = getAiPolicyClassification(project.aiPolicy);
  return policy.state === "invalid" && policy.toggles.chat;
}

const messages = {
  ja: "AI使用ポリシーが壊れているため、Agent の返答を止めました。設定の「AI使用ポリシー」で、チャットを使える設定を選び直すと、また使えます。",
  en: 'Agent replies were stopped because the AI usage policy is damaged. Choose a setting that allows chat under "AI usage policy" in Settings to use them again.',
};
for (const [lang, mastraAiPolicyDamaged] of Object.entries(messages)) {
  i18next.addResourceBundle(
    lang,
    "translation",
    { mastraAiPolicyDamaged },
    true,
    false,
  );
}
cliFailureKeys.set("MASTRA_AI_POLICY_DAMAGED", "mastraAiPolicyDamaged");
