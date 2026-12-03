import {
  parseAgentRunStartW0,
  type AgentRunStartW0,
} from "../shared/agentRunLifecycleWire.js";
import { deriveCheckpointByteCap } from "../shared/agentRunLimits.js";
import {
  isAgentRunReadRecord,
  isAgentRunReadWord,
} from "../shared/agentRunResumeWire.js";
import { canonicalJson, sha256Hex } from "./mainGrant.js";

export interface AgentRunCheckpointV1 {
  v: 1;
  route: "legacy";
  origin: {
    user: {
      id: string;
      content: string;
      createdAt: string;
      mentionedSceneIds: string[];
    };
    assistant: { id: string; createdAt: string };
  };
  turn: AgentRunStartW0["turn"];
  limits: AgentRunStartW0["limits"];
  counters: {
    totalCalls: number;
    userQuestionCalls: number;
    totalTokens: number;
    limitMessageInserted: boolean;
    limitReason: null;
    research: { callCount: number };
    uiOperations: { attempts: number };
    ir: { calls: number; chars: number };
    tokensIn: null;
    tokensOut: null;
    cost: null;
  };
  conversation: [];
  phase: "awaiting_response";
  question: null;
}

export function hasAgentRunCheckpointV1State(
  checkpoint: Record<string, unknown>,
  origin: AgentRunCheckpointV1["origin"],
): checkpoint is Record<string, unknown> & { conversation: unknown[] } {
  return (
    isAgentRunReadRecord(checkpoint.counters) &&
    Array.isArray(checkpoint.conversation) &&
    isAgentRunReadWord(
      ["awaiting_response", "question", "approval"],
      checkpoint.phase,
    ) &&
    Object.hasOwn(checkpoint, "question") &&
    parseAgentRunStartW0({
      userCreatedAt: origin.user.createdAt,
      assistantCreatedAt: origin.assistant.createdAt,
      turn: checkpoint.turn,
      limits: checkpoint.limits,
    }) !== undefined
  );
}

export function buildInitialAgentRunCheckpoint({
  userMessageId,
  userMessage,
  assistantMessageId,
  w0,
}: {
  userMessageId: string;
  userMessage: string;
  assistantMessageId: string;
  w0: AgentRunStartW0;
}): { checkpoint: AgentRunCheckpointV1; digest: string } | undefined {
  const {
    activeSceneId,
    effectiveSceneId,
    mentionedSceneIds,
    mentionedCodexIds,
    commandInstruction,
  } = w0.turn;
  const { tokenBudget, maxToolCalls, maxUserQuestions } = w0.limits;
  const checkpoint: AgentRunCheckpointV1 = {
    v: 1,
    route: "legacy",
    origin: {
      user: {
        id: userMessageId,
        content: userMessage,
        createdAt: w0.userCreatedAt,
        mentionedSceneIds: [...mentionedSceneIds],
      },
      assistant: { id: assistantMessageId, createdAt: w0.assistantCreatedAt },
    },
    turn: {
      activeSceneId,
      effectiveSceneId,
      mentionedSceneIds: [...mentionedSceneIds],
      mentionedCodexIds: [...mentionedCodexIds],
      commandInstruction,
    },
    limits: { tokenBudget, maxToolCalls, maxUserQuestions },
    counters: {
      totalCalls: 0,
      userQuestionCalls: 0,
      totalTokens: 0,
      limitMessageInserted: false,
      limitReason: null,
      research: { callCount: 0 },
      uiOperations: { attempts: 0 },
      ir: { calls: 0, chars: 0 },
      tokensIn: null,
      tokensOut: null,
      cost: null,
    },
    conversation: [],
    phase: "awaiting_response",
    question: null,
  };
  if (
    Buffer.byteLength(JSON.stringify(checkpoint), "utf8") >
    deriveCheckpointByteCap(tokenBudget)
  ) {
    return undefined;
  }
  return { checkpoint, digest: sha256Hex(canonicalJson(checkpoint)) };
}
