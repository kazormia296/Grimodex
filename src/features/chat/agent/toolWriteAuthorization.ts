import type { AgentToolAuthorization, ToolResult } from "./agentTypes";
import { AGENT_TOOL_MANIFEST } from "./toolManifest";

export const PROTECTED_TOOL_NAMES: ReadonlySet<string> = new Set(
  AGENT_TOOL_MANIFEST.filter(
    ({ effect }) => effect === "mutate" || effect === "destructive",
  ).map(({ name }) => name),
);

/** Main verifies the token and the canonical input when the writer consumes it. */
export function writeGrantFailure(
  name: string,
  toolCallId: string,
  grant: AgentToolAuthorization | undefined,
  expectedMessageId?: string,
): ToolResult | null {
  if (!PROTECTED_TOOL_NAMES.has(name)) return null;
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
  const error = "Tool execution requires authorization.";
  return {
    toolCallId,
    name,
    content: null,
    tokensUsed: 0,
    error,
    summary: `Error: ${error}`,
  };
}
