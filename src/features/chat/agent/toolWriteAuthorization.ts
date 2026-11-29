import { cachedAiPolicyWriteFailure } from "@/features/ai-policy/policyGuard";
import type { AgentToolAuthorization, ToolResult } from "./agentTypes";
import { AGENT_TOOL_MANIFEST } from "./toolManifest";

export const PROTECTED_TOOLS: ReadonlyMap<string, string | null> = new Map(
  AGENT_TOOL_MANIFEST.filter(
    ({ effect }) => effect === "mutate" || effect === "destructive",
  ).map(({ name, requiredPolicy }) => [name, requiredPolicy]),
);

/** Main verifies the token and the canonical input when the writer consumes it. */
export function writeGrantFailure(
  name: string,
  toolCallId: string,
  grant: AgentToolAuthorization | undefined,
  expectedMessageId?: string,
): ToolResult | null {
  if (!PROTECTED_TOOLS.has(name)) return null;
  if (
    grant &&
    (grant.toolCallId === undefined || grant.toolCallId === toolCallId) &&
    (expectedMessageId === undefined ||
      grant.chatMessageId === expectedMessageId) &&
    [
      toolCallId,
      grant.capability,
      grant.executionId,
      grant.chatMessageId,
      grant.mainOwnedProvenanceId,
    ].every((id) => typeof id === "string" && id.length > 0 && id === id.trim())
  ) {
    return null;
  }
  const feature = PROTECTED_TOOLS.get(name);
  const error = "Tool execution requires authorization.";
  const policyFailure =
    feature === "knowledgeWrite" ||
    feature === "structureWrite" ||
    feature === "bodyWrite"
      ? cachedAiPolicyWriteFailure(feature)
      : null;
  return {
    toolCallId,
    name,
    content: null,
    tokensUsed: 0,
    ...(policyFailure ?? { error, summary: `Error: ${error}` }),
  };
}
