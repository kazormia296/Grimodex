export const AGENT_READ_FAILURE_CODES = [
  "read_failed",
  "read_timeout",
  "read_invalid",
] as const;
export type AgentReadFailureCode = (typeof AGENT_READ_FAILURE_CODES)[number];

export const AGENT_READ_FAILURE_MESSAGES = {
  read_failed:
    "read_failed: The read did not complete. Retry at most once; if it fails again, tell the user.",
  read_timeout:
    "read_timeout: The read did not answer in time. Retry at most once; if it fails again, tell the user.",
  read_invalid:
    "read_invalid: The read returned an unexpected result. Retry at most once; if it fails again, tell the user.",
} as const satisfies Record<AgentReadFailureCode, string>;
export const AGENT_READ_FAILURE_MESSAGE =
  AGENT_READ_FAILURE_MESSAGES.read_failed;

/** 道具の引数が object でない時に、その道具を実行せずに AI へ返す文。 */
export const TOOL_INPUT_NOT_OBJECT_MESSAGE =
  "The tool input must be an object. Send a JSON object with fields from the tool schema.";

/**
 * 利用者の停止・作品の切替えで、送信の権限が止まった時に投げる例外へ付ける code。
 * 停止かどうかは name と code だけで見る（message は読まない）。
 */
export const AGENT_TOOL_STOP_CODE = "CHAT_TURN_STOPPED" as const;

export function isAgentReadFailureMessage(text: string): boolean {
  return AGENT_READ_FAILURE_CODES.some(
    (code) => AGENT_READ_FAILURE_MESSAGES[code] === text,
  );
}

// main と agent は別々に bundle されるため、クラスの同一性に頼らない。
const guidance = Symbol.for("grimodex.agentToolGuidance");
export class AgentToolGuidanceError extends Error {
  readonly [guidance] = true;
}

export function isAgentToolGuidanceError(
  value: unknown,
): value is AgentToolGuidanceError {
  try {
    return (
      typeof value === "object" &&
      value !== null &&
      (value as AgentToolGuidanceError)[guidance] === true
    );
  } catch {
    return false;
  }
}

// Drizzle が client の例外を cause に包む。外側を含めて四段だけを見る。
const MAX_DEPTH = 4;
export function agentReadFailureCode(value: unknown): AgentReadFailureCode {
  try {
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      if (typeof value !== "object" || value === null) break;
      const error = value as {
        name?: unknown;
        code?: unknown;
        cause?: unknown;
      };
      switch (error.name) {
        case "MainReadError":
          switch (error.code) {
            case "timeout":
              return "read_timeout";
            case "result-shape":
            case "result-marker":
            case "result-key":
              return "read_invalid";
            default:
              return "read_failed";
          }
        case "IpcInvokeError":
          return error.code === "IPC_TIMEOUT" ? "read_timeout" : "read_failed";
      }
      if (depth + 1 < MAX_DEPTH) value = error.cause;
    }
  } catch {
    return "read_failed";
  }
  return "read_failed";
}

export function agentToolErrorKind(value: unknown) {
  try {
    if (!(value instanceof Error)) return "unknown";
    const seen = new Set<object>();
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      if (typeof value !== "object" || value === null) break;
      if (seen.has(value)) return "unknown";
      seen.add(value);
      if (value instanceof TypeError) return "TypeError";
      if (value instanceof RangeError) return "RangeError";
      if (value instanceof SyntaxError) return "SyntaxError";
      if (value instanceof ReferenceError) return "ReferenceError";
      if (depth + 1 < MAX_DEPTH) value = (value as Error).cause;
    }
    return "Error";
  } catch {
    return "unknown";
  }
}

export function agentReadFailureLine(
  toolName: string,
  code: AgentReadFailureCode,
  kind: string,
): string {
  return `${code} tool=${toolName} kind=${kind}`;
}
