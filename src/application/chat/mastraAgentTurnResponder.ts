import {
  HOLD_EVENT_STICKIES,
  MASTRA_AGENT_TURN_ANSWER_TEXT_UTF16_MAX,
  RESERVE_REPLY_ROW,
  type HoldEventStickiesArgs,
  type MastraAgentTurnScreenRequestName,
  type ReserveReplyRowArgs,
  type MastraAgentTurnAnswerRequest,
  type MastraAgentTurnQuestionPayload,
  type MastraAgentTurnQuestionToolName,
  type MastraAgentTurnUiToolResult,
} from "../../../electron/shared/mastraAgentTurnWire";
import { waitForIpcMutationBarrierRelease } from "../../lib/ipcQueue";
import { isUiOperationTool } from "../../../electron/shared/mastraUiToolDefinitions";
import { PAGE_ERRORS } from "../../../electron/shared/chatPage";
import type { createAskUserToolHandler } from "./chatAgentToolHandlers";
import { runDelegatedWrite } from "../../features/chat/turn/turnCoordinator";
import {
  answerMastraAgentTurnQuestion,
  listenMastraAgentTurnQuestion,
} from "@/lib/mastraAgentTurn";

type AskUserContext = Parameters<typeof createAskUserToolHandler>[0];
type TurnAuthorityCheck = () => void;
/** 出典に使う返答の行を用意する。用意できなければ失敗の結果を返し、回が無効なら投げる。 */
export type ReserveReplyRow = (
  tool: ReserveReplyRowArgs["tool"],
  toolCallId: string,
) => Promise<{ readonly error?: string } | null>;
type DisplayScope = { projectId: string; currentSceneId: string | null };
type HandlerResult = Pick<
  MastraAgentTurnUiToolResult,
  "content" | "summary" | "tokensUsed"
> &
  Partial<
    Pick<
      MastraAgentTurnUiToolResult,
      "error" | "undoId" | "settingProposal" | "figure" | "page"
    >
  >;
type UiOperationLimit = (
  name: string,
  toolCallId: string,
) => HandlerResult | null;

const loadAppUiTools = () => import("@/features/chat/agent/appUiTools");
const loadUiOperationTools = () =>
  import("@/features/chat/agent/uiOperationTools");
const loadSettingProposalTools = () =>
  import("@/features/chat/agent/settingProposalTools");
const loadAppHelpTools = () => import("@/features/chat/agent/appHelpTools");
const loadChatAgentToolHandlers = () => import("./chatAgentToolHandlers");

function errorResult(
  question: MastraAgentTurnQuestionPayload,
  message: string,
): MastraAgentTurnUiToolResult {
  if (question.toolName === "show_page") {
    return {
      toolCallId: question.toolCallId,
      name: question.toolName,
      content: null,
      summary: PAGE_ERRORS.unavailable,
      tokensUsed: 0,
      error: PAGE_ERRORS.unavailable,
    };
  }
  return {
    toolCallId: question.toolCallId,
    name: question.toolName,
    content: { error: message },
    summary: message,
    tokensUsed: 0,
    error: message,
  };
}

/** Main から画面への依頼の返事。成功か失敗の文だけを返す。 */
function screenResult(
  question: MastraAgentTurnQuestionPayload,
  error: string | undefined,
): MastraAgentTurnUiToolResult {
  return {
    toolCallId: question.toolCallId,
    name: question.toolName,
    content: null,
    summary: "",
    tokensUsed: 0,
    ...(error ? { error: fitAnswerText(error) } : {}),
  };
}

function fitAnswerText(text: string): string {
  const max = MASTRA_AGENT_TURN_ANSWER_TEXT_UTF16_MAX;
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

async function sendAnswer(
  question: MastraAgentTurnQuestionPayload,
  result: MastraAgentTurnUiToolResult | "authority-revoked",
): Promise<void> {
  const { requestId } = question;
  let request: MastraAgentTurnAnswerRequest =
    result === "authority-revoked"
      ? { requestId, refusal: result }
      : { requestId, result };
  // 委譲だけは停止後も作品列を保持する。再送するのは同じ要求への通知だけ。
  let delay = 100;
  for (;;) {
    let invalid = false;
    try {
      const reply = await answerMastraAgentTurnQuestion(request);
      if (!question.authorization) return;
      if (reply.kind === "refused") {
        if (reply.reason === "no-pending") return;
        invalid = true;
      } else if (reply.kind !== "invalid-response") return;
    } catch {
      if (!question.authorization) return;
      const barrier = waitForIpcMutationBarrierRelease();
      if (barrier) {
        await barrier;
        continue;
      }
    }
    // 検証で拒否された結果や期限後も送れない内容は捨て、未実行の refusal にはしない。
    if ("result" in request && (invalid || Date.now() >= question.deadlineAt)) {
      request = {
        requestId,
        result: errorResult(
          question,
          request.result.error || "UI tool handler failed",
        ),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 5_000);
  }
}

function isRecordWithUndoId(value: unknown): value is { undoId: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>).undoId === "string"
  );
}

async function loadHandler(
  name: Exclude<
    MastraAgentTurnQuestionToolName,
    | "apply_ai_tree_plan"
    | "propose_scene_body"
    | MastraAgentTurnScreenRequestName
  >,
  askUserContext: AskUserContext,
  scope?: DisplayScope,
): Promise<
  (
    toolCallId: string,
    args: Record<string, unknown>,
  ) => HandlerResult | Promise<HandlerResult>
> {
  switch (name) {
    case "ask_user": {
      const { createAskUserToolHandler } = await loadChatAgentToolHandlers();
      const handler = createAskUserToolHandler(askUserContext);
      return async (toolCallId, args) => {
        const result = await handler("ask_user", toolCallId, args);
        if (result === null) throw new Error("ask_user handler unavailable");
        return result as HandlerResult;
      };
    }
    case "run_app_command": {
      const { runAppCommandTool } = await loadAppUiTools();
      return (_toolCallId, args) => runAppCommandTool(args);
    }
    case "apply_layout_preset": {
      const { applyLayoutPresetTool } = await loadAppUiTools();
      return (_toolCallId, args) => applyLayoutPresetTool(args);
    }
    case "show_page":
    case "show_figure": {
      const tools = await import("@/features/chat/agent/chatFigureTools");
      if (!scope) throw new Error("Missing turn scope");
      const show =
        name === "show_page" ? tools.showPageTool : tools.showFigureTool;
      return (_toolCallId, args) => show(args, scope);
    }
    case "propose_setting_change": {
      const { proposeSettingChangeTool } = await loadSettingProposalTools();
      return (_toolCallId, args) => proposeSettingChangeTool(args);
    }
    case "get_ui_state": {
      const { getUiStateTool } = await loadAppHelpTools();
      return () => getUiStateTool();
    }
    case "get_app_help_index": {
      const { getAppHelpIndexTool } = await loadAppHelpTools();
      return (_toolCallId, args) => getAppHelpIndexTool(args);
    }
    case "get_app_help": {
      const { getAppHelpTool } = await loadAppHelpTools();
      return (_toolCallId, args) => getAppHelpTool(args);
    }
    default: {
      const exhaustive: never = name;
      return Promise.reject(new Error(`Unknown UI tool: ${exhaustive}`));
    }
  }
}

export async function registerMastraAgentTurnResponder(
  turnId: string,
  assertTurnAuthority: TurnAuthorityCheck,
  askUserContext: AskUserContext,
  scope?: DisplayScope,
  isSessionVisible: () => boolean = () => true,
  reserveReplyRow?: ReserveReplyRow,
): Promise<() => void> {
  let active = true;
  let uiOperationLimit: UiOperationLimit | null = null;
  const activeQuestions = new Map<string, string | null>();

  const answerQuestion = async (
    question: MastraAgentTurnQuestionPayload,
  ): Promise<void> => {
    const expired = () =>
      sendAnswer(
        question,
        errorResult(question, "UI tool request expired before execution"),
      );
    if (Date.now() >= question.deadlineAt) return expired();

    try {
      assertTurnAuthority();
    } catch {
      return sendAnswer(question, "authority-revoked");
    }

    if (question.toolName === RESERVE_REPLY_ROW) {
      if (!reserveReplyRow)
        return sendAnswer(question, screenResult(question, "unavailable"));
      let failed: Awaited<ReturnType<ReserveReplyRow>>;
      try {
        failed = await reserveReplyRow(
          (question.args as unknown as ReserveReplyRowArgs).tool,
          question.toolCallId,
        );
      } catch {
        return sendAnswer(question, "authority-revoked");
      }
      return sendAnswer(question, screenResult(question, failed?.error));
    }

    if (question.toolName === HOLD_EVENT_STICKIES) {
      const { eventId } = question.args as unknown as HoldEventStickiesArgs;
      let error: string | undefined;
      try {
        if (!scope) throw new Error("Missing turn scope");
        const { holdEventStickies } = await import("./mastraWriteCompletion");
        await holdEventStickies(turnId, scope.projectId, eventId);
      } catch {
        error = "the sticky notes of the event could not be kept for undo";
      }
      return sendAnswer(question, screenResult(question, error));
    }

    const uiOperation = isUiOperationTool(question.toolName);
    // authority-revoked は回全体を止めるので、非表示は未提示の道具と同じ失敗で返す。
    const unavailable = () =>
      sendAnswer(
        question,
        errorResult(
          question,
          `Tool not available this turn: ${question.toolName}`,
        ),
      );
    if (uiOperation && !isSessionVisible()) {
      await unavailable();
      return;
    }
    let handler: Awaited<ReturnType<typeof loadHandler>> | null = null;
    if (
      question.toolName !== "apply_ai_tree_plan" &&
      question.toolName !== "propose_scene_body"
    ) {
      try {
        handler = await loadHandler(question.toolName, askUserContext, scope);
      } catch {
        return sendAnswer(
          question,
          errorResult(question, "UI tool handler failed to load"),
        );
      }
    }
    if (!active) return;
    if (Date.now() >= question.deadlineAt) return expired();

    if (uiOperation) {
      try {
        assertTurnAuthority();
      } catch {
        return sendAnswer(question, "authority-revoked");
      }
      if (uiOperationLimit === null) {
        const [
          { createUiOperationLimitHandler },
          { MAX_UI_OPERATIONS_PER_TURN },
        ] = await Promise.all([
          loadChatAgentToolHandlers(),
          loadUiOperationTools(),
        ]);
        if (!active) return;
        uiOperationLimit = createUiOperationLimitHandler(
          MAX_UI_OPERATIONS_PER_TURN,
        ) as UiOperationLimit;
      }
      if (!isSessionVisible()) {
        await unavailable();
        return;
      }
      const limited = uiOperationLimit(question.toolName, question.toolCallId);
      if (limited) {
        return sendAnswer(question, {
          ...limited,
          toolCallId: question.toolCallId,
          name: question.toolName,
        });
      }
    }

    if (Date.now() >= question.deadlineAt) return expired();

    try {
      assertTurnAuthority();
    } catch {
      return sendAnswer(question, "authority-revoked");
    }

    let result: MastraAgentTurnUiToolResult;
    if (question.toolName === "ask_user") {
      activeQuestions.set(question.toolCallId, askUserContext.getSessionId());
    }
    try {
      if (
        question.toolName === "apply_ai_tree_plan" ||
        question.toolName === "propose_scene_body"
      ) {
        const { executeTool } =
          await import("@/features/chat/agent/toolExecutors");
        if (!active) return sendAnswer(question, "authority-revoked");
        try {
          assertTurnAuthority();
        } catch {
          return sendAnswer(question, "authority-revoked");
        }
        const executed = await runDelegatedWrite(() =>
          executeTool(
            question.toolName,
            question.toolCallId,
            { ...question.args },
            question.authorization,
          ),
        );
        result = {
          toolCallId: question.toolCallId,
          name: question.toolName,
          content: executed.content,
          summary: fitAnswerText(executed.summary),
          tokensUsed: executed.tokensUsed,
          ...(executed.error ? { error: fitAnswerText(executed.error) } : {}),
          ...(question.toolName === "apply_ai_tree_plan" &&
          isRecordWithUndoId(executed.content)
            ? { undoId: executed.content.undoId }
            : {}),
        };
      } else {
        result = {
          ...(await handler!(question.toolCallId, { ...question.args })),
          toolCallId: question.toolCallId,
          name: question.toolName,
        };
      }
    } catch {
      result = errorResult(question, "UI tool handler failed");
    } finally {
      activeQuestions.delete(question.toolCallId);
    }
    // 解除済みでも、委譲の終了は Main の作品列に知らせる。
    if (!active && !question.authorization) return;
    await sendAnswer(question, result);
  };

  const unlisten = await listenMastraAgentTurnQuestion((question) => {
    if (!active || question.turnId !== turnId) return;
    void answerQuestion(question).catch(() => undefined);
  });

  return () => {
    if (!active) return;
    active = false;
    unlisten();
    for (const [toolCallId, sessionId] of activeQuestions) {
      askUserContext.runtime.cancel(sessionId, toolCallId);
    }
    activeQuestions.clear();
  };
}
