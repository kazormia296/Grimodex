import type { ContextDecision } from "@/features/ai-context/types";
import type { ChatMessage, ChatSummary } from "../../chatTypes";
import {
  repliesMissingFromSummaries,
  splitStaleSummaries,
  summariesToSendBesideRows,
  summaryMarkerId,
} from "../../conversationHistory";
import type { ContextDiagnostic } from "../contextPlannerDeps";
import { MISSING_FROM_SUMMARY } from "../types";

interface OptionalSourceDescriptor {
  source: string;
  code: string;
  message: string;
}

interface OptionalSourceResult<T> {
  value: T;
  diagnostic?: ContextDiagnostic;
}

export async function collectOptionalSource<T>(
  descriptor: OptionalSourceDescriptor,
  load: () => Promise<T>,
  fallback: T,
): Promise<OptionalSourceResult<T>> {
  const startedAt = Date.now();
  try {
    return { value: await load() };
  } catch (cause) {
    return {
      value: fallback,
      diagnostic: {
        ...descriptor,
        severity: "warning",
        latencyMs: Date.now() - startedAt,
        cause,
      },
    };
  }
}

export function appendOptionalDiagnostic<T>(
  diagnostics: ContextDiagnostic[],
  result: OptionalSourceResult<T>,
): T {
  if (result.diagnostic) diagnostics.push(result.diagnostic);
  return result.value;
}

/**
 * 保存済みの要約のうち、この送信で指示の側に入れる分。無ければ undefined。要約で置き換えたのに、
 * 送る要約にも履歴にも入らない返答があれば、数を `decisions` に記録する。送る文には入れない。
 */
export async function collectConversationSummary(
  request: {
    readonly sessionId: string | null;
    readonly messages: readonly Pick<ChatMessage, "id" | "isSummarized">[];
  },
  listSummaries: (sessionId: string) => Promise<ChatSummary[]>,
  diagnostics: ContextDiagnostic[],
  decisions: ContextDecision[],
): Promise<string | undefined> {
  const { sessionId } = request;
  if (!sessionId) return undefined;
  const summaries = appendOptionalDiagnostic(
    diagnostics,
    await collectOptionalSource<ChatSummary[]>(
      {
        source: "conversation-summaries",
        code: "CONVERSATION_SUMMARIES_UNAVAILABLE",
        message:
          "Conversation summaries are unavailable; continuing without them.",
      },
      () => listSummaries(sessionId),
      [],
    ),
  );
  const { kept } = splitStaleSummaries(summaries);
  const sentRowIds = new Set(request.messages.map(({ id }) => id));
  const hasMarker = ({ id }: ChatSummary) =>
    sentRowIds.has(summaryMarkerId(id));
  const listed = summariesToSendBesideRows(kept, request.messages);
  // `messages` にある印の行は、送る物だけを選んだ後の列なので、全部が履歴として送られる。
  const missing = repliesMissingFromSummaries(kept, [
    ...listed,
    ...kept.filter(hasMarker),
  ]);
  for (const row of request.messages)
    if (!row.isSummarized) missing.delete(row.id);
  if (missing.size > 0)
    decisions.push({
      key: "conversation:older-replies",
      status: "excluded",
      reason: MISSING_FROM_SUMMARY,
      tokensBefore: 0,
      tokensAfter: 0,
      count: missing.size,
    });
  // 履歴として送る要約は、ここに重ねない。
  return (
    listed
      .filter((row) => !hasMarker(row))
      .map(({ summary }) => summary)
      .join("\n\n") || undefined
  );
}
