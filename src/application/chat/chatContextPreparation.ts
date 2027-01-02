import type { ResumeAnchor } from "@/../electron/shared/agentRunResumeAnchor";
import {
  chatSourcesForSend,
  type ChatSendSources,
} from "@/features/chat/chatSendContext";
import type { ChatRelationPathAttachment } from "@/features/chat/relationPath/relationPathAttachment";
import type { AgentRunInjectionExposure } from "@/features/chat/context/agentRunInjectionExposure";
import type { CodexContextEntry } from "@/features/codex/api";
import type { ChatMessage, ChatSummary } from "@/features/chat/chatTypes";
import type { ChatScope } from "@/features/chat/chatScope";
import type {
  ContextPlanningPurpose,
  TurnContextBudget,
} from "@/features/chat/context/prepareTurn";
import type { RecalledMessageForPromotion } from "@/features/chat/context/contextPlannerDeps";
import type { NonSceneScopeAnchor } from "@/features/chat/context/sources/nonSceneContextSource";
import type { ChatContextPlan } from "@/features/chat/context/types";
import type { LayerBreakdown } from "@/features/chat/contextBuilder";
import type { ResolvedChatTurnRoute } from "@/features/chat/turn/resolveTurnRoute";

export type ChatContextPrivacy = "private" | "public-web";

export interface PathSendState {
  token?: number;
  preparedId?: string;
  createdSessionId?: string;
  acceptedId?: string;
}

export interface ChatContextThreadFocus {
  threadId: string;
  title: string;
}

/**
 * Chat-owned values captured by the calling surface. Concrete feature stores
 * are deliberately absent; the composition snapshots those synchronously.
 */
export interface ChatContextPreparationInput {
  requestId: string;
  relationPath?: ChatRelationPathAttachment;
  pathSend?: PathSendState;
  purpose: ContextPlanningPurpose;
  privacy: ChatContextPrivacy;
  projectId: string;
  /** Workspace DB generation captured before send preflight can yield. */
  workspaceIdentity?: {
    workspaceKey: string;
    workspaceOpenRevision: number;
  };
  sessionId: string | null;
  effectiveSceneId: string | null;
  figureResumeAnchor?: ResumeAnchor;
  /** 今回の送信先に渡す道具に show_figure がある。 */
  showFigureAvailable?: boolean;
  showPageAvailable?: boolean;
  activeSceneId: string;
  activeProjectId: string | null;
  chatScope: ChatScope;
  scopeAnchorId: string | null;
  threadFocus: ChatContextThreadFocus | null;
  mode: "chat" | "agent";
  agentToolsAvailable: boolean;
  route: ResolvedChatTurnRoute | null;
  budget: TurnContextBudget;
  messages: readonly ChatMessage[];
  omitUnboundedConversationContext?: boolean;
  /** 送る履歴に合わせて先に選んだ要約。無い時は、文脈を組む時に読む。 */
  conversationSummaries?: readonly ChatSummary[];
  outgoingUserMessage: string;
  commandInstruction?: string;
  mentionedSceneIds: readonly string[];
  mentionedCodexIds: readonly string[];
  inputPinnedEntryIds: readonly string[];
  excludedAutoEntryIds: readonly string[];
  sessionStableCodexIds: readonly string[];
  sessionStableContextInitialized: boolean;
  includeBodies: boolean;
  includeMapBoard: boolean;
  mapBoardId: string | null;
  trackRecallPromote: boolean;
  /**
   * Preview/copy preserve the former fallback chain:
   * composer -> latest user message -> current scene body tail.
   */
  allowSceneRecallSeedFallback: boolean;
}

export type ChatContextPreparationSnapshotInput = Pick<
  ChatContextPreparationInput,
  | "privacy"
  | "showFigureAvailable"
  | "showPageAvailable"
  | "projectId"
  | "effectiveSceneId"
  | "activeSceneId"
  | "activeProjectId"
  | "chatScope"
  | "scopeAnchorId"
  | "threadFocus"
  | "includeMapBoard"
  | "mapBoardId"
> & {
  /** 会話の要約で履歴を絞る前の、今回の会話の返答だけ。 */
  figureHistory?: ReturnType<typeof captureFigureHistory>;
};

export function captureFigureHistory(
  sessionId: string,
  messages: readonly ChatMessage[],
  pageRevision?: (message: ChatMessage) => number | undefined,
) {
  const metadata: string[] = [];
  let revise: { row: number; index: number } | undefined;
  for (const message of messages) {
    if (
      message.sessionId !== sessionId ||
      message.role !== "assistant" ||
      !message.metadata
    )
      continue;
    const index = pageRevision?.(message);
    if (index !== undefined) revise = { row: metadata.length, index };
    metadata.push(message.metadata);
  }
  return { sessionId, metadata, ...(revise && { revise }) };
}

/** Opaque composition-owned snapshot captured before a send can yield. */
export interface ChatContextPreparationSnapshot {
  readonly value: unknown;
}

/** Opaque snapshot used only to suppress stale UI publication. */
export interface ChatContextPreparationAuthority {
  readonly chronicleRevision: number;
}

export interface PreparedChatContext {
  sendSources?: ChatSendSources;
  injectionExposure?: AgentRunInjectionExposure;
  privacy: ChatContextPrivacy;
  prompt: string;
  totalTokens: number;
  layers: LayerBreakdown[];
  contextPlan: ChatContextPlan;
  cacheSegments?: string[];
  volatileTail?: string;
  detectedEntries: CodexContextEntry[];
  alwaysEntries: CodexContextEntry[];
  fullyInjectedIds: string[];
  stableContextIds: string[];
  recalledMessages: RecalledMessageForPromotion[];
  scopeAnchor: NonSceneScopeAnchor | null;
  projectOutline: string | undefined;
  chapterOutlines: Array<{ title: string; outline: string }>;
  authority: ChatContextPreparationAuthority;
}

type BindCreatedSession = (
  sessionId: string,
  source: ChatRelationPathAttachment["target"],
) => void;

export interface ChatContextPreparationPort {
  capturePendingRelationPathBinding?(): BindCreatedSession;
  beginRelationPathSend?(
    id: string,
    attempt: PathSendState,
  ):
    | {
        bindCreatedSession: BindCreatedSession;
        accept(): void;
        finish(): void;
      }
    | undefined;
  capture?(
    input: ChatContextPreparationSnapshotInput,
  ): ChatContextPreparationSnapshot;
  /**
   * Implementations must synchronously snapshot every concrete Store selector
   * before starting the first source await.
   */
  prepare(
    input: ChatContextPreparationInput,
    snapshot?: ChatContextPreparationSnapshot,
  ): Promise<PreparedChatContext>;
  isAuthorityCurrent(authority: ChatContextPreparationAuthority): boolean;
}

let registeredChatContextPreparation: ChatContextPreparationPort | null = null;

/** Install the concrete renderer composition. Returns a test-friendly restore. */
export function registerChatContextPreparation(
  port: ChatContextPreparationPort,
): () => void {
  const previous = registeredChatContextPreparation;
  registeredChatContextPreparation = port;
  return () => {
    if (registeredChatContextPreparation === port) {
      registeredChatContextPreparation = previous;
    }
  };
}

function chatContextPreparation(): ChatContextPreparationPort {
  if (!registeredChatContextPreparation) {
    throw new Error("Chat context preparation dependencies are not registered");
  }
  return registeredChatContextPreparation;
}

export function capturePendingRelationPathBinding() {
  return registeredChatContextPreparation?.capturePendingRelationPathBinding?.();
}

export function beginRelationPathSend(id: string, attempt: PathSendState) {
  return chatContextPreparation().beginRelationPathSend?.(id, attempt);
}

function immutableSnapshot<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry) => immutableSnapshot(entry))) as T;
  }
  if (value instanceof Date || value instanceof Map || value instanceof Set) {
    throw new TypeError(
      "Chat context preparation only accepts immutable JSON-like input",
    );
  }

  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = immutableSnapshot(entry);
  }
  return Object.freeze(copy) as T;
}

/**
 * The single preparation entrypoint used by every Chat surface and scope.
 * Snapshotting happens before the concrete composition can start source I/O.
 */
export function prepareChatContext(
  input: ChatContextPreparationInput,
  snapshot?: ChatContextPreparationSnapshot,
): Promise<PreparedChatContext> {
  return chatContextPreparation()
    .prepare(immutableSnapshot(input), snapshot)
    .then((prepared) => {
      const sendSources = chatSourcesForSend(prepared);
      return sendSources ? { ...prepared, sendSources } : prepared;
    });
}

export function captureChatContextPreparationSnapshot(
  input: ChatContextPreparationSnapshotInput,
): ChatContextPreparationSnapshot | undefined {
  const port = chatContextPreparation();
  return port.capture?.(immutableSnapshot(input));
}

export function isChatContextPreparationAuthorityCurrent(
  authority: ChatContextPreparationAuthority,
): boolean {
  return chatContextPreparation().isAuthorityCurrent(authority);
}
