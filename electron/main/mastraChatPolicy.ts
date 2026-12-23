import { classifyAiPolicy } from "../shared/aiPolicy/classifyAiPolicy.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** NULL は会話可。壊れた値（空文字を含む）は、chat が true と読めても拒む（DR-A4-5）。 */
export function aiPolicyAllowsChat(raw: unknown): boolean {
  const policy = classifyAiPolicy(raw);
  return (
    policy.state === "missing" ||
    (policy.state === "valid" && policy.toggles.chat)
  );
}

/** Read Native's object-row result; an absent or malformed row is unreadable. */
function projectPolicyRow(rawResult: unknown) {
  if (typeof rawResult !== "string") return null;
  try {
    const result: unknown = JSON.parse(rawResult);
    if (
      !isRecord(result) ||
      !Array.isArray(result.rows) ||
      result.rows.length !== 1
    ) {
      return null;
    }
    const row: unknown = result.rows[0];
    return isRecord(row) && Object.hasOwn(row, "ai_policy") ? row : null;
  } catch {
    return null;
  }
}

export function projectAiChatPolicyAllows(rawResult: unknown): boolean {
  const row = projectPolicyRow(rawResult);
  return row !== null && aiPolicyAllowsChat(row.ai_policy);
}

export function projectAiChatPolicyDamaged(rawResult: unknown): boolean {
  const row = projectPolicyRow(rawResult);
  if (!row) return false;
  const policy = classifyAiPolicy(row.ai_policy);
  return policy.state === "invalid" && policy.toggles.chat;
}
