// 空の理由だけでは終端とみなさない。別に完了の合図があれば各経路で end_turn を渡す。
export function hasStreamStopReason(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value !== "null";
}

/** 未知の理由も本文は使えるが、再生成前の返答を消せるのは正常終了だけ。 */
export function classifyStreamEnd(
  reason: string | null | undefined,
): "normal" | "abnormal" | "unknown" {
  if (!hasStreamStopReason(reason)) return "abnormal";
  switch (reason) {
    case "end_turn":
    case "completed":
    case "stop":
    case "stop_sequence":
      return "normal";
    case "stopped":
    case "interrupted":
    case "cancelled":
    case "canceled":
    case "error":
    case "failed":
    case "missing_terminal":
    case "incomplete":
    case "length":
    case "max_tokens":
    case "model_context_window_exceeded":
    case "content_filter":
    case "content-filter":
    case "schema_enforcement_failed":
    case "pause_turn":
    case "refusal":
      return "abnormal";
    default:
      return "unknown";
  }
}
