import { AGENT_APPROVAL_FIXED_TEXT_LOCALES } from "./agentRunFixedTextLocales.js";

/** Mastra の回で承認を取る道具。 */
export const MASTRA_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  "delete_event",
  "remove_event_relation",
  "apply_ai_tree_plan",
]);

/** 大きさで断った呼び出しの引数の代わりに残す印。 */
export type MastraRefusedApprovalArgs = {
  reason: "request_too_large";
  digest: string;
};

/** 印の道具と鍵の形。失敗の状態は読む側で合わせて見る。 */
export function isMastraRefusedApprovalArgs(
  toolName: unknown,
  args: unknown,
): args is MastraRefusedApprovalArgs {
  if (
    typeof toolName !== "string" ||
    !MASTRA_APPROVAL_TOOLS.has(toolName) ||
    args === null ||
    typeof args !== "object" ||
    Array.isArray(args)
  )
    return false;
  const { reason, digest } = args as Record<string, unknown>;
  return (
    Object.keys(args).length === 2 &&
    reason === "request_too_large" &&
    typeof digest === "string" &&
    /^[a-f0-9]{64}$/.test(digest)
  );
}

/** 会話の道具の記録には状態の欄が無いので、失敗は断りの固定文で見る。 */
export function isMastraRefusedApprovalRecord(record: unknown): boolean {
  if (record === null || typeof record !== "object") return false;
  const { name, params, resultSummary } = record as Record<string, unknown>;
  return (
    isMastraRefusedApprovalArgs(name, params) &&
    Object.values(AGENT_APPROVAL_FIXED_TEXT_LOCALES).some(
      ({ tooLarge }) => resultSummary === tooLarge,
    )
  );
}
