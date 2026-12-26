import { cachedAiPolicyWriteFailure } from "@/features/ai-policy/policyGuard";
import i18next from "@/lib/i18n";
import { unsupportedWriteToolInput } from "./toolWriteInputError";
import type { AgentToolAuthorization, ToolResult } from "./agentTypes";
import { AGENT_TOOL_MANIFEST } from "./toolManifest";

export const PROTECTED_TOOLS: ReadonlyMap<string, string | null> = new Map(
  AGENT_TOOL_MANIFEST.filter(
    ({ effect }) => effect === "mutate" || effect === "destructive",
  ).map(({ name, requiredPolicy }) => [name, requiredPolicy]),
);

/** 本文の提案（stage）と画面の操作（ui）。作者の停止で本文も予約も無い新しい行には残さない。 */
export const PROPOSAL_AND_UI_TOOLS: ReadonlySet<string> = new Set(
  AGENT_TOOL_MANIFEST.filter(
    ({ effect }) => effect === "stage" || effect === "ui",
  ).map(({ name }) => name),
);

/** Main verifies the token and the canonical input when the writer consumes it. */
export function writeGrantFailure(
  name: string,
  toolCallId: string,
  params: Record<string, unknown>,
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
  let policyFailure =
    feature === "knowledgeWrite" ||
    feature === "structureWrite" ||
    feature === "bodyWrite"
      ? cachedAiPolicyWriteFailure(feature)
      : null;
  // The tree writer checks structure first, then body writing for a synopsis.
  if (
    !policyFailure &&
    name === "apply_ai_tree_plan" &&
    (params?.kind === "scaffold" || params?.kind === "reorganize") &&
    hasCreateSynopsis(params.ops)
  )
    policyFailure = cachedAiPolicyWriteFailure("bodyWrite");
  // Diagnostics do not affect whether a grant is accepted or a writer is called.
  const inputError = policyFailure
    ? null
    : unsupportedWriteToolInput(name, params);
  return {
    toolCallId,
    name,
    content: null,
    tokensUsed: 0,
    ...(policyFailure ?? {
      error: inputError ?? "Tool execution requires authorization.",
      summary: i18next.t(
        inputError
          ? "chat.toolInputUnsupported"
          : "chat.toolAuthorizationRequired",
      ),
    }),
  };
}

function hasCreateSynopsis(ops: unknown): boolean {
  return (
    Array.isArray(ops) &&
    ops.some(
      (op) =>
        op !== null &&
        typeof op === "object" &&
        "op" in op &&
        op.op === "create" &&
        "synopsis" in op &&
        typeof op.synopsis === "string" &&
        op.synopsis.trim() !== "",
    )
  );
}
