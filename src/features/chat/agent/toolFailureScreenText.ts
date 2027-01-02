import { fieldAuthorityRefusalText } from "@/../electron/shared/agentFieldAuthorityRefusalText";
import i18next from "@/lib/i18n";
import { aiPolicyStopText } from "@/features/ai-policy/policyGuard";
import { AiPolicyWriteBlockedError } from "@/features/ai-policy/writeBlockedError";

/**
 * 方針の停止と項目の権限の断りは画面の行だけを替え、モデルに返す `error` は変えない。
 */
export function toolFailureScreenText(e: unknown, message: string): string {
  return (
    (e instanceof AiPolicyWriteBlockedError && aiPolicyStopText(e.feature)) ||
    fieldAuthorityRefusalText(message, i18next.language) ||
    message
  );
}
