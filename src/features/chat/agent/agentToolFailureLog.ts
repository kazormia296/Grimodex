import i18next from "i18next";
import {
  AGENT_READ_FAILURE_MESSAGES,
  agentReadFailureCode,
  agentReadFailureLine,
  agentToolErrorKind,
  isAgentToolGuidanceError,
} from "@/../electron/shared/agentToolFailure";
import { debugLog } from "@/lib/debugLog";

export function readFailureReply(
  toolName: string,
  error: unknown,
): { readonly error: string; readonly summary: string } {
  if (isAgentToolGuidanceError(error)) {
    return { error: error.message, summary: `Error: ${error.message}` };
  }
  const code = agentReadFailureCode(error);
  try {
    const kind = agentToolErrorKind(error);
    debugLog.error("ChatAgent", agentReadFailureLine(toolName, code, kind), {
      sensitivity: "safe",
      fields: { tool: toolName, code, kind },
    });
  } catch {
    // 記録の失敗で道具の返答を変えない。
  }
  return {
    error: AGENT_READ_FAILURE_MESSAGES[code],
    summary: `Error: ${i18next.t("common.error")}`,
  };
}
