import type { ChatState } from "./chatStoreTypes";
import { resolveAgentPrivacyPlan } from "@/features/chat/agent/agentPrivacy";
import { getEffortForTask } from "@/features/chat/agent/modelLimits";
import type { WebSearchConfig } from "@/features/chat/agent/agentTypes";
import { resolveSendApiVariant } from "@/features/chat/aiNovelist";
import {
  parseRoleProviders,
  resolveRoleModel,
  resolveRolePathConfig,
  roleSettingKey,
  ROLE_PROVIDERS_KEY,
} from "@/features/chat/modelRouting";
import {
  isRagCapableProvider,
  useAiSettingsStore,
} from "@/features/chat/store";
import type { AiProvider, AiSettings } from "@/features/chat/types";
import {
  resolveChatTurnRoute,
  resolvedChatTurnRouteAuthorityKey,
  type ResolvedChatTurnRoute,
} from "@/features/chat/turn/resolveTurnRoute";
import {
  buildWebSearchConfig,
  parseWebSearchControls,
} from "@/features/chat/webSearchConfig";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { debugLog, errorDetail } from "@/lib/debugLog";

// 未指定だけが返事の経路を継承する。明示した宛先が無効なら代替しない。
function resolveSessionTitleRole(): ResolvedChatTurnRoute | null | undefined {
  try {
    const role = resolveRolePathConfig("session_title");
    if (!role) return undefined;
    const { settings } = useAiSettingsStore.getState();
    if (!settings) return null;
    const route = resolveChatTurnRoute({
      surface: "chat",
      activeSettings: settings,
      activeApiVariant:
        settings.provider === "openai-compatible"
          ? null
          : settings.modelApiVariant,
      role: { ...role, apiVariant: role.variant },
      taskEffort: getEffortForTask("session_title"),
    });
    if (role.endpointId && role.endpointId !== route.resolvedEndpointId)
      return null;
    return route;
  } catch (error) {
    // 題名用の設定（出力上限など）が不正でも、返事の送信は止めない。
    debugLog.warn(
      "ChatStore",
      "resolve session title role",
      errorDetail(error),
    );
    return null;
  }
}

function snapshotTitleRoute(
  route: ResolvedChatTurnRoute | null,
  isTitleRoleCurrent?: () => boolean,
) {
  if (!route) return null;
  try {
    // 経路の freeze は浅い。返事の経路を使う場合も、接続先一覧の書換えに追従しない。
    return {
      ...route,
      effectiveSettings: structuredClone(route.effectiveSettings),
      isTitleRoleCurrent,
    };
  } catch {
    return null;
  }
}

// 明示ロールは今すぐ控え、未指定のときだけ preflight で確定した返事の経路を控える。
export function captureSessionTitleRole() {
  const route = resolveSessionTitleRole();
  if (route === undefined) return snapshotTitleRoute;
  if (!route) return () => null;
  const titleRoute = snapshotTitleRoute(route, () => {
    const now = resolveSessionTitleRole();
    return (
      !!now &&
      now.providerOverride === route.providerOverride &&
      now.provider === route.provider &&
      now.model === route.model &&
      now.apiVariant === route.apiVariant &&
      now.endpointId === route.endpointId &&
      now.resolvedEndpointId === route.resolvedEndpointId
    );
  });
  return () => titleRoute;
}

export function getChatApiVariant(model: string): string | undefined {
  const { settings, models } = useAiSettingsStore.getState();
  return resolveSendApiVariant(settings, models, model);
}

/**
 * composer のモデルピッカーで「別プロバイダ」のモデルを選んだ場合の override を返す。
 * cross-provider override は provider/model/variant を一括で決め、per-role routing より
 * 優先する(明示的かつ即時のユーザー選択で、provider と model の名前空間整合を保つため)。
 * 同一プロバイダ内の一時モデル(chatProviderOverride==null)や未選択時は null を返し、
 * 呼び出し側は従来ロジック(role routing / getChatApiVariant)に委ねる(= 回帰なし)。
 *
 * variant は選択時に resolveModelApiVariant で確定済みの値(active provider の models へ
 * 依存しない)。null は backend 既定解決を意味するため undefined に正規化して返す。
 */
export function getCrossProviderChatOverride(): {
  provider: AiProvider;
  model: string;
  variant: string | undefined;
  /**
   * OpenAI 互換で別エンドポイントのモデルを選んだ場合の endpoint id。
   * provider は "openai-compatible" のまま（同一プロバイダの別サーバ）でも、この値で
   * 送信先 base_url / API キーを切り替える。他プロバイダ選択時は undefined。
   */
  endpointId: string | undefined;
} | null {
  const st = useAiSettingsStore.getState();
  const provider = st.chatProviderOverride;
  const model = st.chatModelOverride;
  if (!provider || !model) return null;
  return {
    provider,
    model,
    variant: st.chatModelVariantOverride ?? undefined,
    endpointId: st.chatEndpointIdOverride ?? undefined,
  };
}

export interface AgentPreflightTarget {
  provider: AiProvider | undefined;
  model: string;
  ollamaEndpoint: string;
}

export interface AgentPreflightAuthority {
  settings: string;
  chatModelOverride: string | null;
  chatProviderOverride: AiProvider | null;
  chatModelVariantOverride: string | null;
  chatEndpointIdOverride: string | null;
  agentRoleModel: string;
  conversationRoleModel: string;
  roleProviders: string;
}

/**
 * Resolve only the provider/model identity needed by the Ollama metadata
 * preflight. It is intentionally recomputed after the await so a composer,
 * settings, or role-route change cannot send with another model's observation.
 */
export function resolveAgentPreflightTarget(): AgentPreflightTarget {
  const aiState = useAiSettingsStore.getState();
  const settings = aiState.settings;
  const crossProvider = getCrossProviderChatOverride();
  const composerModel = aiState.chatModelOverride;
  const agentRole = resolveRolePathConfig(
    "chat_agent_main",
    undefined,
    settings?.provider,
  );
  return {
    provider: composerModel
      ? (crossProvider?.provider ?? settings?.provider)
      : (agentRole?.provider ?? settings?.provider),
    model: composerModel
      ? composerModel
      : (agentRole?.model ?? settings?.model ?? ""),
    ollamaEndpoint: settings?.ollamaEndpoint?.trim() ?? "",
  };
}

/**
 * The first selected-model `/api/show` probe deliberately bypasses the cached
 * capability gate. A tag may have been replaced since a previous no-tools
 * observation, and the selected model endpoint is the authority that can make
 * the Agent role eligible again.
 */
export function resolveRawAgentPreflightTarget(): AgentPreflightTarget {
  const aiState = useAiSettingsStore.getState();
  const settings = aiState.settings;
  const crossProvider = getCrossProviderChatOverride();
  const composerModel = aiState.chatModelOverride;
  if (composerModel) {
    return {
      provider: crossProvider?.provider ?? settings?.provider,
      model: composerModel,
      ollamaEndpoint: settings?.ollamaEndpoint?.trim() ?? "",
    };
  }

  const settingsState = useSettingsStore.getState();
  const roleModel = resolveRoleModel("agent");
  const roleProvider = parseRoleProviders(
    settingsState.get(ROLE_PROVIDERS_KEY, ""),
  ).agent?.provider?.trim() as AiProvider | undefined;
  return {
    provider: roleModel
      ? (roleProvider ?? settings?.provider)
      : settings?.provider,
    model: roleModel ?? settings?.model ?? "",
    ollamaEndpoint: settings?.ollamaEndpoint?.trim() ?? "",
  };
}

export function resolveConversationPreflightTarget(): AgentPreflightTarget {
  const aiState = useAiSettingsStore.getState();
  const settings = aiState.settings;
  const crossProvider = getCrossProviderChatOverride();
  const composerModel = aiState.chatModelOverride;
  const conversationRole = resolveRolePathConfig(
    "chat_stream_non_agent",
    undefined,
    settings?.provider,
  );
  return {
    provider: composerModel
      ? (crossProvider?.provider ?? settings?.provider)
      : (conversationRole?.provider ?? settings?.provider),
    model: composerModel
      ? composerModel
      : (conversationRole?.model ?? settings?.model ?? ""),
    ollamaEndpoint: settings?.ollamaEndpoint?.trim() ?? "",
  };
}

/**
 * 送った回で、送信時の値を引数に固定して送る設定。回の途中で変えても、その回が送る
 * 内容は変わらない（送信の受け側もこの 2 項目を設定から読まない）。
 */
type TurnPinnedAiSettings = Pick<
  AiSettings,
  "thinkingEnabled" | "reasoningEffortOverride"
>;

export function resolveCurrentPreflightRoute(
  surface: "chat" | "agent",
  pinned?: TurnPinnedAiSettings,
): ResolvedChatTurnRoute | null {
  const aiState = useAiSettingsStore.getState();
  if (!aiState.settings) return null;
  const settings = { ...aiState.settings, ...pinned };
  const crossProvider = getCrossProviderChatOverride();
  const composerModel = aiState.chatModelOverride;
  const role = resolveRolePathConfig(
    surface === "agent" ? "chat_agent_main" : "chat_stream_non_agent",
    undefined,
    settings.provider,
  );
  return resolveChatTurnRoute({
    surface,
    activeSettings: settings,
    activeApiVariant: getChatApiVariant(settings.model),
    composer: composerModel
      ? {
          model: composerModel,
          provider: crossProvider?.provider ?? null,
          apiVariant: crossProvider
            ? (crossProvider.variant ?? null)
            : (getChatApiVariant(composerModel) ?? null),
          endpointId: crossProvider?.endpointId ?? null,
        }
      : null,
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
    taskEffort: getEffortForTask(surface),
    thinkingDisplay: "summarized",
    thinkingEnabled: settings.thinkingEnabled,
    reasoningEffortOverride: settings.reasoningEffortOverride ?? undefined,
  });
}

export interface ChatTurnRoutePolicy {
  route: ResolvedChatTurnRoute | null;
  ragActive: boolean;
  agentToolsSuppressed: boolean;
  useAgentPath: boolean;
  publicWebSearchPath: boolean;
}

export function resolveChatTurnRoutePolicy(input: {
  agentMode: boolean;
  ragEnabled: boolean;
  resolveRouteForSurface: (
    surface: "chat" | "agent",
  ) => ResolvedChatTurnRoute | null;
}): ChatTurnRoutePolicy {
  let route = input.resolveRouteForSurface(input.agentMode ? "agent" : "chat");
  let ragActive =
    !input.agentMode &&
    input.ragEnabled &&
    isRagCapableProvider(route?.provider) &&
    route?.model !== "openrouter/fusion";
  if (ragActive) {
    const agentCandidate = input.resolveRouteForSurface("agent");
    if (
      isRagCapableProvider(agentCandidate?.provider) &&
      agentCandidate?.model !== "openrouter/fusion"
    ) {
      route = agentCandidate;
    } else {
      ragActive = false;
    }
  }
  let agentToolsSuppressed = false;
  if (
    (input.agentMode || ragActive) &&
    route?.capabilities.supportsTools === false
  ) {
    agentToolsSuppressed = true;
    route = input.resolveRouteForSurface("chat");
    if (input.agentMode && route?.provider === "ollama") {
      route = Object.freeze({
        ...route,
        requiresEffectiveOllamaContext: true,
      });
    }
    ragActive = false;
  }
  const isFusionModel = route?.model === "openrouter/fusion";
  const useAgentPath =
    (input.agentMode || ragActive) &&
    !agentToolsSuppressed &&
    route?.provider !== "cli" &&
    route?.capabilities.supportsTools !== false &&
    !isFusionModel;
  return {
    route,
    ragActive,
    agentToolsSuppressed,
    useAgentPath,
    publicWebSearchPath: !input.agentMode && ragActive && useAgentPath,
  };
}

/** Mirror sendMessage's route policy for ContextBar and prompt previews. */
export function resolveCurrentChatTurnPolicy(input: {
  agentMode: boolean;
  ragEnabled: boolean;
}): ChatTurnRoutePolicy {
  return resolveChatTurnRoutePolicy({
    ...input,
    resolveRouteForSurface: resolveCurrentPreflightRoute,
  });
}

export function resolveCurrentTurnWebSearchConfig(input: {
  agentMode: boolean;
  ragActive: boolean;
}): WebSearchConfig | null {
  const settingsState = useSettingsStore.getState();
  const controls = parseWebSearchControls({
    domainMode: settingsState.get("ai.webSearch.domainMode", "off"),
    domainsJson: settingsState.get("ai.webSearch.domains", "[]"),
    maxContentTokensRaw: settingsState.get("ai.webSearch.maxContentTokens", ""),
  });
  return resolveAgentPrivacyPlan({
    ...input,
    webSearchConfig: buildWebSearchConfig(
      input.ragActive,
      input.agentMode,
      controls,
    ),
  }).webSearchConfig;
}

export function resolveCurrentChatDisplayRoute(input: {
  agentMode: boolean;
  ragEnabled: boolean;
}): ResolvedChatTurnRoute | null {
  return resolveCurrentChatTurnPolicy(input).route;
}

/** Whether enabling RAG would actually select the public Web-search path. */
export function canUseCurrentChatPublicRag(): boolean {
  return resolveCurrentChatTurnPolicy({
    agentMode: false,
    ragEnabled: true,
  }).publicWebSearchPath;
}

export function captureAgentPreflightAuthority(): AgentPreflightAuthority {
  const aiState = useAiSettingsStore.getState();
  const settingsState = useSettingsStore.getState();
  return {
    // Includes the active OpenAI-compatible endpoint id and every endpoint
    // definition (base URL, variant and custom limits). A same-name model on a
    // different server is a different send authority.
    settings: JSON.stringify(aiState.settings) ?? "null",
    chatModelOverride: aiState.chatModelOverride,
    chatProviderOverride: aiState.chatProviderOverride,
    chatModelVariantOverride: aiState.chatModelVariantOverride,
    chatEndpointIdOverride: aiState.chatEndpointIdOverride,
    agentRoleModel: settingsState.get(roleSettingKey("agent"), ""),
    conversationRoleModel: settingsState.get(
      roleSettingKey("conversation"),
      "",
    ),
    roleProviders: settingsState.get(ROLE_PROVIDERS_KEY, ""),
  };
}

export function isSameAgentPreflightAuthority(
  left: AgentPreflightAuthority,
  right: AgentPreflightAuthority,
): boolean {
  return (
    left.settings === right.settings &&
    left.chatModelOverride === right.chatModelOverride &&
    left.chatProviderOverride === right.chatProviderOverride &&
    left.chatModelVariantOverride === right.chatModelVariantOverride &&
    left.chatEndpointIdOverride === right.chatEndpointIdOverride &&
    left.agentRoleModel === right.agentRoleModel &&
    left.conversationRoleModel === right.conversationRoleModel &&
    left.roleProviders === right.roleProviders
  );
}

/** キーの順に依らない比較用の文字列。 */
const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : nested,
  ) ?? "null";

/**
 * 送った回の途中で、送信時の条件（AI の設定と経路）が保たれているか。
 *
 * agent の回で送信を始めた後は、Thinking と推論の強さを送信時の値に置き換えて比べる
 * （各回はこの 2 項目を送信時の値で引数に固定して送る）。置き換えるのはこの 2 項目
 * だけで、ほかの項目の変化は（後で足す項目も含めて）不一致になる。送信を始める前と
 * agent でない回は、そのまま比べる（要約などが今の値を読むため）。
 */
export function isTurnSendConditionUnchanged(
  input: {
    preflightAuthority: AgentPreflightAuthority;
    turnRouteAuthorityKey: string | null;
    agentModeForThisSend: boolean;
    capturedRagEnabled: boolean;
    useAgentPath: boolean;
  },
  transportStarted: boolean,
): boolean {
  const current = captureAgentPreflightAuthority();
  const sent = JSON.parse(
    input.preflightAuthority.settings,
  ) as AiSettings | null;
  if (!(input.useAgentPath && transportStarted && sent)) {
    return (
      isSameAgentPreflightAuthority(input.preflightAuthority, current) &&
      resolvedChatTurnRouteAuthorityKey(
        resolveCurrentChatTurnPolicy({
          agentMode: input.agentModeForThisSend,
          ragEnabled: input.capturedRagEnabled,
        }).route,
      ) === input.turnRouteAuthorityKey
    );
  }
  const pinned: TurnPinnedAiSettings = {
    thinkingEnabled: sent.thinkingEnabled,
    reasoningEffortOverride: sent.reasoningEffortOverride,
  };
  const now = JSON.parse(current.settings) as AiSettings | null;
  const sameSettings = isSameAgentPreflightAuthority(
    { ...input.preflightAuthority, settings: canonicalJson(sent) },
    { ...current, settings: canonicalJson(now && { ...now, ...pinned }) },
  );
  if (!sameSettings) return false;
  const routeKey = (key: string | null): string =>
    canonicalJson(key === null ? null : JSON.parse(key));
  const { route } = resolveChatTurnRoutePolicy({
    agentMode: input.agentModeForThisSend,
    ragEnabled: input.capturedRagEnabled,
    resolveRouteForSurface: (surface) =>
      resolveCurrentPreflightRoute(surface, pinned),
  });
  return (
    routeKey(resolvedChatTurnRouteAuthorityKey(route)) ===
    routeKey(input.turnRouteAuthorityKey)
  );
}

type TurnConversationState = Pick<
  ChatState,
  | "activeProjectId"
  | "activeSessionId"
  | "chatScope"
  | "scopeAnchorId"
  | "threadFocusOverride"
  | "activeSceneId"
>;

/** 送信開始時の会話（作品・会話・範囲・時点）。 */
export interface CapturedTurnConversation {
  turnProjectId: string;
  turnSessionId: string | null;
  sentAgent?: boolean;
  chatScope: ChatState["chatScope"];
  scopeAnchorId: ChatState["scopeAnchorId"];
  threadFocusOverride: ChatState["threadFocusOverride"];
  effectiveSceneId: string | null;
  activeSceneId: ChatState["activeSceneId"];
}

/** この回の会話のままか。 */
export function isTurnConversationCurrent(
  current: TurnConversationState,
  fallbackProjectId: () => string | null,
  captured: CapturedTurnConversation,
): boolean {
  const currentProjectId = current.activeProjectId ?? fallbackProjectId();
  // 送信済みの Agent は開始時の focus を使い、場面以外の会話では場面移動も許す。
  const { sentAgent, chatScope, turnSessionId } = captured;
  const sameThreadFocus =
    sentAgent ||
    current.threadFocusOverride?.threadId ===
      captured.threadFocusOverride?.threadId;
  const sameTemporalAnchor =
    (sentAgent && chatScope !== "scene") ||
    current.activeSceneId === captured.activeSceneId ||
    (captured.effectiveSceneId !== null && turnSessionId !== null);
  return (
    currentProjectId === captured.turnProjectId &&
    current.activeSessionId === turnSessionId &&
    current.chatScope === chatScope &&
    current.scopeAnchorId === captured.scopeAnchorId &&
    sameThreadFocus &&
    sameTemporalAnchor
  );
}
