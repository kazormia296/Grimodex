import i18next from "i18next";
import {
  AGENT_READ_FAILURE_MESSAGES,
  AGENT_TOOL_STOP_CODE,
  agentReadFailureCode,
  agentReadFailureLine,
  agentToolErrorKind,
  isAgentToolGuidanceError,
} from "@/../electron/shared/agentToolFailure";
import { isIpcLifecycleCancellation } from "@/lib/tauri";
import { debugLog } from "@/lib/debugLog";

// Drizzle の包みと同じく、原因の鎖は四段までを見る。
const MAX_STOP_CAUSE_DEPTH = 4;

/**
 * 停止・作品の切替えの例外か。name と code だけを見て、message は読まない。
 * AbortError（中断）、権限の変更の code、読みの取消しの IPC code を対象にする。
 */
function isStopException(error: unknown): boolean {
  try {
    let current = error;
    for (let depth = 0; depth < MAX_STOP_CAUSE_DEPTH; depth++) {
      if (typeof current !== "object" || current === null) break;
      const record = current as {
        name?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      if (
        record.name === "AbortError" ||
        record.code === AGENT_TOOL_STOP_CODE
      ) {
        return true;
      }
      current = record.cause;
    }
    return isIpcLifecycleCancellation(error);
  } catch {
    return false;
  }
}

/**
 * 読みの失敗の返答と記録。`stopping` は停止の合図（signal・shouldAbort・作品の切替えの
 * 静止）が立っている時だけ真にする。その時の停止の例外だけ記録を出さず、停止中に起きた
 * 別の失敗は記録に残す。返答と画面の文は、記録の有無にかかわらず同じ。
 */
export function readFailureReply(
  toolName: string,
  error: unknown,
  options?: { readonly stopping?: boolean },
): { readonly error: string; readonly summary: string } {
  if (isAgentToolGuidanceError(error)) {
    return { error: error.message, summary: `Error: ${error.message}` };
  }
  const code = agentReadFailureCode(error);
  const stopped = options?.stopping === true && isStopException(error);
  if (!stopped) {
    try {
      const kind = agentToolErrorKind(error);
      debugLog.error("ChatAgent", agentReadFailureLine(toolName, code, kind), {
        sensitivity: "safe",
        fields: { tool: toolName, code, kind },
      });
    } catch {
      // 記録の失敗で道具の返答を変えない。
    }
  }
  return {
    error: AGENT_READ_FAILURE_MESSAGES[code],
    summary: `Error: ${i18next.t("common.error")}`,
  };
}
