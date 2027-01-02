import {
  parseMetadataRecord,
  sendableHistory,
} from "./chatAssistantRowReservation";
import {
  estimateMessageEnvelopeTokens,
  finalizeChatTurnPayload,
  TURN_PAYLOAD_SAFETY_MARGIN_TOKENS,
} from "./chatTurnPayload";
import { getChatApiVariant } from "./chatTurnRouting";
import type { ChatState } from "./chatStoreTypes";
import { readUsableSummaries } from "./chatSummaryRestore";
import * as chatApi from "@/features/chat/chatApi";
import {
  computeL5UsedTokens,
  summariesToSendBesideRows,
  summaryMarkerId,
} from "@/features/chat/conversationHistory";
import { ensureTokenizer } from "@/features/chat/contextBuilder";
import { resolveRolePathConfig } from "@/features/chat/modelRouting";
import { useAiSettingsStore } from "@/features/chat/store";
import {
  estimateSummaryTokenCount,
  fitSummarizationCandidates,
  getPreviousSummaryText,
  runSummarization,
  selectSummarizationCandidates,
  shouldSummarize,
} from "@/features/chat/summarization";
import type { ChatMessage } from "@/features/chat/chatTypes";
import { resolveChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";
import { debugLog, errorDetail } from "@/lib/debugLog";

/** 設定を読む前の、要約の役のモデルの文脈と出力。能力の表に無いモデルの既定と同じ大きさにする。 */
const UNKNOWN_ROUTE = { contextWindow: 8_000, wireOutputTokens: 4_096 };

function resolveSummarizationRoute() {
  const { settings } = useAiSettingsStore.getState();
  const role = resolveRolePathConfig(
    "summarization",
    undefined,
    settings?.provider,
  );
  const route = settings
    ? resolveChatTurnRoute({
        surface: "chat",
        activeSettings: settings,
        activeApiVariant: getChatApiVariant(settings.model),
        role: role
          ? {
              model: role.model,
              provider: role.provider,
              apiVariant: role.provider
                ? role.variant
                : getChatApiVariant(role.model),
              endpointId: role.endpointId,
            }
          : null,
        taskEffort: "low",
        thinkingDisplay: "summarized",
        thinkingEnabled: settings.thinkingEnabled,
        reasoningEffortOverride: settings.reasoningEffortOverride ?? undefined,
      })
    : null;
  return { role, route };
}

/** token の数え方はモデルで違うので、入力の枠のうち使う割合。 */
const INPUT_SHARE = 0.9;

/** 要約の役のモデルに 1 回で渡す入力の量。会話のモデルの大きさは使わない。 */
function summarizationInputTokens(): number {
  const { contextWindow, wireOutputTokens } =
    resolveSummarizationRoute().route ?? UNKNOWN_ROUTE;
  return (
    Math.floor((contextWindow - wireOutputTokens) * INPUT_SHARE) -
    TURN_PAYLOAD_SAFETY_MARGIN_TOKENS -
    estimateMessageEnvelopeTokens([{ role: "user", content: "" }])
  );
}

export async function maybeRunSummarization(
  sessionId: string,
  projectId: string,
  operationId: string,
  requestMessages: ChatMessage[],
  l5Budget: number,
  lang: string,
  set: (
    partial: Partial<ChatState> | ((state: ChatState) => Partial<ChatState>),
  ) => void,
  isAuthorized: () => boolean,
): Promise<ChatMessage[]> {
  await ensureTokenizer();
  if (!isAuthorized()) return requestMessages;
  let usable: Awaited<ReturnType<typeof readUsableSummaries>>;
  try {
    usable = await readUsableSummaries(chatApi, sessionId, requestMessages);
  } catch {
    return requestMessages;
  }
  if (!isAuthorized()) return requestMessages;

  // 元の行が削除された要約は送らず、残った行を要約前に戻す。
  const { kept: summaries, stale, restore } = usable;
  const messages = restore(requestMessages);
  if (messages !== requestMessages)
    set((state) =>
      isAuthorized() ? { messages: restore(state.messages) } : {},
    );

  // 要約の入力は送信と同じ絞り（失敗・停止した turn が残した行を除く）を通す。
  // 戻り値は絞る前の列のまま返し、呼び出し側が送信の前に同じ絞りを掛ける。
  // 一覧に足した要約の印は DB に無い行なので、次の要約の元にしない。前の要約は summaries から渡す。
  const eligibleMessages = sendableHistory(messages).filter(
    (message) => !("summary_id" in parseMetadataRecord(message.metadata)),
  );
  const summaryTexts = summariesToSendBesideRows(
    summaries,
    eligibleMessages,
  ).map((s) => s.summary);
  const l5Used = computeL5UsedTokens(eligibleMessages, summaryTexts, l5Budget);
  const maxGen =
    summaries.length > 0 ? Math.max(...summaries.map((s) => s.generation)) : 0;

  if (isAuthorized()) {
    set({
      summaryCount: summaries.length,
      maxSummaryGeneration: maxGen,
    });
  }

  // 使わない要約は、次に作品を開いた時に捨てる。世代が重なるので、それまでは新しく作らない。
  if (
    stale.length > 0 ||
    !shouldSummarize(eligibleMessages, l5Budget, l5Used)
  ) {
    return messages;
  }

  const selected = selectSummarizationCandidates(eligibleMessages, l5Budget);
  if (selected.length === 0) return messages;

  try {
    // 途中で失敗した返答のように DB に無い行は、要約の元として保存できない。要約を頼む前に外す。
    const savedIds = new Set(
      (await chatApi.listMessages(sessionId)).map((message) => message.id),
    );
    // 依頼に渡す要約の次の世代にする。間に別の窓で作られた要約は、入力に含まない。
    const generation = maxGen + 1;
    // 送る時に外す要約も入れる。別の窓で畳んだ返答は、この窓の候補に無ければ、ここからしか引き継げない。
    const previousSummary = getPreviousSummaryText(summaries);
    const candidates = await fitSummarizationCandidates(
      selected.filter((message) => savedIds.has(message.id)),
      summarizationInputTokens(),
      { lang, previousSummary, generation },
    );
    if (candidates.length === 0) {
      debugLog.warn("ChatStore", "summarization skipped: no saved reply fits");
      return messages;
    }
    if (!isAuthorized()) return messages;
    const candidateIds = candidates.map((m) => m.id);
    const lastMsgId = candidateIds[candidateIds.length - 1]!;

    const summaryText = await runSummarization(
      candidates,
      // cheap ロール: 要約は injected callback 経由で model/provider/endpoint override を渡す。
      (messages, thinkingParams) => {
        if (!isAuthorized()) {
          return Promise.reject(new Error("chat turn authority changed"));
        }
        const { role, route } = resolveSummarizationRoute();
        if (route) {
          finalizeChatTurnPayload({
            route,
            fallbackSystemPrompt: "",
            messages,
          });
        }
        return chatApi.sendChatMessageWithThinking(
          messages,
          {
            projectId,
            pathId: "summarization",
            operationId,
          },
          route?.thinking ?? thinkingParams,
          undefined,
          route?.apiVariant ?? null,
          undefined,
          route?.model ?? role?.model ?? null,
          route ? route.providerOverride : (role?.provider ?? null),
          route ? route.endpointId : (role?.endpointId ?? null),
          route?.outputBudget.requestMaxOutputTokens ?? null,
          route?.provider ?? null,
          route?.resolvedEndpointId ?? null,
          route?.resolvedOllamaEndpoint ?? null,
        );
      },
      {
        projectId,
        lang,
        previousSummary,
        generation,
        sourceMsgCount: candidates.length,
        lastMsgId,
      },
    );
    if (!isAuthorized()) return messages;
    // 返事を待つ間に前の要約が捨てられていれば、この要約の入力にも、削除した行の内容がある。
    const current = new Set(
      (await chatApi.listSummaries(sessionId)).map(({ id }) => id),
    );
    if (summaries.some(({ id }) => !current.has(id))) return messages;

    const tokenCount = estimateSummaryTokenCount(summaryText);
    if (!isAuthorized()) return messages;
    const chatSummary = await chatApi.addSummary(
      sessionId,
      summaryText,
      candidateIds,
      {
        tokenCount,
        generation,
        sourceMsgCount: candidates.length,
        lastMsgId,
      },
    );
    if (!isAuthorized()) return messages;
    await chatApi.markMessagesSummarized(candidateIds);
    if (!isAuthorized()) return messages;

    let resultMessages = messages;
    set((s) => {
      if (!isAuthorized()) return {};
      const updatedMessages = s.messages.map((m) =>
        candidateIds.includes(m.id) ? { ...m, isSummarized: 1 } : m,
      );
      const summaryMarkerMsg: ChatMessage = {
        id: summaryMarkerId(chatSummary.id),
        sessionId,
        role: "assistant",
        content: summaryText,
        metadata: JSON.stringify({ summary_id: chatSummary.id }),
        createdAt: chatSummary.createdAt,
        isSummarized: 0,
      };
      const lastCandidateIdx = updatedMessages.reduce(
        (acc, m, idx) => (candidateIds.includes(m.id) ? idx : acc),
        -1,
      );
      resultMessages = [
        ...updatedMessages.slice(0, lastCandidateIdx + 1),
        summaryMarkerMsg,
        ...updatedMessages.slice(lastCandidateIdx + 1),
      ];
      return {
        messages: resultMessages,
        summaryCount: summaries.length + 1,
        maxSummaryGeneration: generation,
      };
    });

    // 画面の一覧には、作り直しで置き換える元の返答のように、この回で送らない行も並ぶ。
    const sentIds = new Set(messages.map((message) => message.id));
    return resultMessages.filter(
      (message) =>
        sentIds.has(message.id) || message.id === `summary-${chatSummary.id}`,
    );
  } catch (e) {
    debugLog.error("ChatStore", "summarization", errorDetail(e));
    return messages;
  }
}
