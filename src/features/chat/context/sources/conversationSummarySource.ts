import type { ChatMessage, ChatSummary } from "../../chatTypes";
import {
  splitStaleSummaries,
  summariesToSend,
  summaryMarkerId,
} from "../../conversationHistory";
import type { ContextDiagnostic } from "../contextPlannerDeps";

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

/** 保存済みの要約のうち、この送信で指示の側に入れる分。無ければ undefined。 */
export async function collectConversationSummary(
  request: {
    readonly sessionId: string | null;
    readonly messages: readonly Pick<ChatMessage, "id">[];
  },
  listSummaries: (sessionId: string) => Promise<ChatSummary[]>,
  diagnostics: ContextDiagnostic[],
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
  // 一覧に印の行がある要約は、履歴として送る。ここに重ねない。
  const sentRowIds = new Set(request.messages.map(({ id }) => id));
  return (
    summariesToSend(splitStaleSummaries(summaries).kept)
      .filter(({ id }) => !sentRowIds.has(summaryMarkerId(id)))
      .map(({ summary }) => summary)
      .join("\n\n") || undefined
  );
}
