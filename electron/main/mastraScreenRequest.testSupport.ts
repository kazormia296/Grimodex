import type {
  MastraAgentTurnAnswerRequest,
  MastraAgentTurnQuestionPayload,
} from "../shared/mastraAgentTurnWire.js";

/** Main から画面への依頼（返答の行、付箋の控え）への返事。 */
export const screenAnswer = (
  { requestId, toolCallId, toolName }: MastraAgentTurnQuestionPayload,
  error?: string,
): MastraAgentTurnAnswerRequest => ({
  requestId,
  result: {
    toolCallId,
    name: toolName,
    content: null,
    summary: "",
    tokensUsed: 0,
    ...(error ? { error } : {}),
  },
});
