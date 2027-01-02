import {
  getWindowOverflowTokens,
  shortenLargestReadResult,
} from "../../../../electron/shared/agentWindowOverflow";
import {
  chatToolRecordParams,
  createFigureTurn,
  createPageTurn,
} from "../../../../electron/shared/chatDisplayTurn";
import { TOOL_INPUT_NOT_OBJECT_MESSAGE } from "../../../../electron/shared/agentToolFailure";
import { SHOW_FIGURE } from "../../../../electron/shared/chatFigureTool";
import { SHOW_PAGE } from "../../../../electron/shared/chatPageTool";
import { classifyStreamEnd } from "../../../../electron/shared/chatStreamEnd";
import type {
  AgentLLMResponse,
  AgentMessagePayload,
  AgentToolDefinition,
  ToolCallRecord,
  ToolResult,
  AgentLoopProgress,
  ResponseBlock,
  ThinkingBlock,
  ToolUseBlock,
  Citation,
  AgentToolAuthorization,
} from "./agentTypes";
import { isTruncatedStopReason } from "./agentTypes";
import { ensureTokenizer, countTokens } from "../contextBuilder";
import {
  beginAgentToolTurn,
  bindAgentToolLoop,
  createAgentToolLoop,
} from "./toolTurnCache";
import { DEFAULT_MAX_USER_QUESTIONS } from "./agentLoopDefaults";
import {
  ASK_USER_TOOL,
  agentLoopAssistantMessage,
  agentLoopLimitMessage,
  agentLoopToolResultMessage,
  formatAgentLoopToolResult,
  getAgentLoopLimitReason,
  type AgentLoopCut,
  type AgentLoopResume,
} from "./agentLoopResume";
export { DEFAULT_MAX_USER_QUESTIONS } from "./agentLoopDefaults";
export type { AgentLoopCut, AgentLoopResume } from "./agentLoopResume";

/**
 * データ取得ツール呼び出しの既定上限。呼び出し元が maxToolCalls を渡さない
 * 場合のフォールバック（Context Creator・テスト等）。メインチャットは
 * model-aware な getAgentToolCallBudget(model) を渡して上書きする。
 */
const DEFAULT_MAX_TOOL_CALLS = 10;

export interface AgentLoopOptions {
  messages: AgentMessagePayload[];
  tools: AgentToolDefinition[];
  tokenBudget: number;
  sendToLLM: (
    msgs: AgentMessagePayload[],
    tools: AgentToolDefinition[],
  ) => Promise<AgentLLMResponse>;
  executeTool: (
    name: string,
    toolCallId: string,
    params: Record<string, unknown>,
    authorization?: AgentToolAuthorization,
  ) => Promise<ToolResult>;
  onProgress: (progress: AgentLoopProgress) => void;
  /** keepsAfterStop を使う回では、成功時だけ停止の前（false）か後（true）かを渡す。 */
  onToolComplete?: (
    record: ToolCallRecord,
    succeededAfterStop?: boolean,
  ) => void;
  keepsAfterStop?: (toolName: string) => boolean;
  onCheckpoint?: (cut: AgentLoopCut) => void;
  resume?: AgentLoopResume;
  onTextChunk: (text: string) => void;
  /**
   * 中断要求。ツール実行直後とループ先頭で参照し、true なら tool_result を
   * 送らずに即 return する。Stop / セッション切替で立てる。stop が agent path
   * (非ストリーミング invoke) を止められない問題への正攻法。
   */
  shouldAbort?: () => boolean;
  /** 言語別制御メッセージ（getPromptCatalog(lang).agentControl から渡す） */
  callLimitMessage: string;
  tokenBudgetMessage: string;
  /**
   * ユーザーへの質問回数上限に達したときの制御メッセージ。ask_user を公開しない
   * 呼び出し元（Context Creator 等）では省略可。未指定時は callLimitMessage に倒す。
   */
  userQuestionLimitMessage?: string;
  /**
   * データ取得ツール呼び出しの上限。未指定なら DEFAULT_MAX_TOOL_CALLS(10)。
   * メインチャットは getAgentToolCallBudget(model) を渡して model-aware に
   * スケールさせる。サブエージェントは親予算を分割した小さい値を渡す。
   */
  maxToolCalls?: number;
  /** ask_user 呼び出しの上限。未指定なら DEFAULT_MAX_USER_QUESTIONS(8)。 */
  maxUserQuestions?: number;
}

/** ループ終了理由。続行アフォーダンスの出し分けに使う。 */
export type AgentStoppedReason =
  | "completed"
  | "limit_calls"
  | "limit_tokens"
  | "limit_questions"
  | "aborted";

export interface AgentLoopResult {
  finalText: string;
  toolCallRecords: ToolCallRecord[];
  /** 最終レスポンスの thinking ブロック（UI 表示・metadata 保存用） */
  finalThinkingBlocks: ThinkingBlock[];
  /** 全レスポンスにまたがる Web 検索引用（URL 重複は畳む）。 */
  citations: Citation[];
  /** 全レスポンスのコスト合計（OpenRouter のみ実値、なければ null）。 */
  cost: number | null;
  /** 全ターンの入力トークン合計（N4。取得不可なら null）。 */
  tokensIn: number | null;
  /** 全ターンの出力トークン合計（N4。取得不可なら null）。 */
  tokensOut: number | null;
  /** 最後の provider 応答が出力上限で切られた。 */
  outputTruncated: boolean;
  /**
   * 最後の応答が普通の終わりでない時だけ true（断り・内容の制限・途中の中断・出力の上限、
   * 上限の知らせの後も道具を呼ぶ応答）。作り直しの元の返答を残すかの判定に使う。
   */
  endedEarly?: boolean;
  /**
   * ループがなぜ止まったか。"limit_*" のとき UI は「続行」ボタンを出し、
   * ユーザーが新しい予算でターンを再開できるようにする。
   */
  stoppedReason: AgentStoppedReason;
}

function extractText(blocks: ResponseBlock[]): string {
  return blocks
    .filter((b): b is { type: "text"; content: string } => b.type === "text")
    .map((b) => b.content)
    .join("\n");
}

function extractThinkingBlocks(blocks: ResponseBlock[]): ThinkingBlock[] {
  return blocks
    .filter(
      (b): b is { type: "thinking"; content: string; signature: string } =>
        b.type === "thinking" &&
        typeof b.signature === "string" &&
        b.signature.length > 0,
    )
    .map((b) => ({ thinking: b.content, signature: b.signature }));
}

function extractToolUses(blocks: ResponseBlock[]) {
  return blocks.filter((b) => b.type === "tool_use");
}

export async function runAgentLoop(
  options: AgentLoopOptions,
): Promise<AgentLoopResult> {
  const {
    tools,
    tokenBudget,
    sendToLLM,
    executeTool,
    onProgress,
    onCheckpoint,
    onTextChunk,
    resume,
  } = options;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const maxUserQuestions =
    options.maxUserQuestions ?? DEFAULT_MAX_USER_QUESTIONS;
  const limits = { tokenBudget, maxToolCalls, maxUserQuestions };

  await ensureTokenizer();

  const toolLoop = createAgentToolLoop();
  const conversation: AgentMessagePayload[] = [...options.messages];
  const toolCallRecords = [...(resume?.toolCallRecords ?? [])];
  const runFigure = createFigureTurn(toolCallRecords);
  const runPage = createPageTurn(toolCallRecords);
  let {
    totalCalls = 0,
    userQuestionCalls = 0,
    totalTokens = 0,
    limitMessageInserted = false,
    limitReason = null,
    cost = null,
    tokensIn = null,
    tokensOut = null,
    batch: pendingBatch,
  } = resume ?? {};
  // 終了理由。abort 経路で true、limit 到達で具体的な理由をセットする。
  let aborted = false;

  // このターンで宣言した tool_use だけを dispatch する（security review F-2）。
  // 書き込みの Capability は、個々の呼び出しについて executeTool が別途検査する。
  const declaredToolNames = new Set(tools.map((t) => t.name));

  // Web 検索 (RAG) の引用・コスト・トークンを全レスポンスにまたがって蓄積する。
  const citations = [...(resume?.citations ?? [])];
  // N4: ツールループの全ターンの input/output トークンを合算する。
  const accumulate = (resp: AgentLLMResponse) => {
    if (resp.citations) {
      for (const c of resp.citations) {
        if (!citations.some((x) => x.url === c.url)) citations.push(c);
      }
    }
    if (resp.cost != null) cost = (cost ?? 0) + resp.cost;
    if (resp.inputTokens != null) tokensIn = (tokensIn ?? 0) + resp.inputTokens;
    if (resp.outputTokens != null) {
      tokensOut = (tokensOut ?? 0) + resp.outputTokens;
    }
  };
  const onToolComplete = (
    record: ToolCallRecord,
    succeeded: boolean,
    afterStop = false,
  ) => {
    if (succeeded && options.keepsAfterStop)
      options.onToolComplete?.(record, afterStop);
    else options.onToolComplete?.(record);
  };
  const checkpoint = (cut: AgentLoopCut) => {
    try {
      onCheckpoint?.(cut);
    } catch {
      // 途中経過の通知で生成を止めない。
    }
  };
  const result = (
    finalText: string,
    finalThinkingBlocks: ThinkingBlock[],
    outputTruncated = false,
    endedEarly = false,
  ): AgentLoopResult => ({
    finalText,
    toolCallRecords,
    finalThinkingBlocks,
    citations,
    cost,
    tokensIn,
    tokensOut,
    // 停止を求められた turn の途中で切れた応答は、打ち切りとして扱わない。
    outputTruncated: outputTruncated && !aborted && !options.shouldAbort?.(),
    ...(endedEarly ? { endedEarly } : {}),
    stoppedReason: aborted ? "aborted" : (limitReason ?? "completed"),
  });

  /** 窓を超えたら、集めた結果を入る分まで短くし、道具を閉じて答えさせる。 */
  const send = async (): Promise<AgentLLMResponse> => {
    while (true) {
      try {
        return await sendToLLM(conversation, tools);
      } catch (error) {
        const overflow = getWindowOverflowTokens(error);
        const shortened =
          overflow > 0 &&
          shortenLargestReadResult(conversation, overflow, countTokens);
        if (!shortened) throw error;
        conversation.splice(0, conversation.length, ...shortened);
        if (!limitMessageInserted) {
          limitReason = "limit_tokens";
          limitMessageInserted = true;
          conversation.push(agentLoopLimitMessage(limitReason, options));
        }
      }
    }
  };

  while (true) {
    // 次の LLM 呼び出し前に中断確認（Stop 後に新ターンを発火させない）。
    if (options.shouldAbort?.()) {
      aborted = true;
      return result("", []);
    }

    const batch = pendingBatch;
    pendingBatch = undefined;
    const response = batch?.response ?? (await send());
    accumulate(response);

    // Collect any text blocks from this response
    const textContent = extractText(response.blocks);
    if (textContent && !batch) onTextChunk(textContent);

    const currentThinkingBlocks = extractThinkingBlocks(response.blocks);

    const truncated = isTruncatedStopReason(response.stopReason);
    const finish = () =>
      result(
        textContent,
        currentThinkingBlocks,
        truncated,
        classifyStreamEnd(response.stopReason) !== "normal",
      );
    if (response.stopReason !== "tool_use") return finish();

    // Process tool_use blocks
    const toolUses = extractToolUses(response.blocks);
    if (toolUses.length === 0) return finish();

    // If limit was already inserted and LLM still wants tools, stop
    if (limitMessageInserted) return finish();

    // Append assistant message with tool_uses (and thinking blocks) to conversation
    const assistantToolUses: ToolUseBlock[] = toolUses.map((tu) => ({
      id: tu.id,
      name: tu.name,
      input: tu.input,
    }));
    conversation.push(
      agentLoopAssistantMessage(
        textContent,
        assistantToolUses,
        currentThinkingBlocks,
      ),
    );

    // Execute each tool. ターン内共有キャッシュ（toolTurnCache）はバッチ開始時に
    // 破棄し、同一バッチのツール間でのみデータロードを共有する（stale 防止）。
    beginAgentToolTurn();
    toolLoop.beginBatch();
    const toolResults: AgentMessagePayload[] = [];
    const formatResult = (result: ToolResult) =>
      formatAgentLoopToolResult(result, tokenBudget, countTokens);
    const addToolResult = (cut: ReturnType<typeof formatResult>) => {
      toolLoop.deliver(cut.content);
      toolResults.push(agentLoopToolResultMessage(cut.toolUseId, cut));
      checkpoint(cut);
    };
    for (const tu of toolUses) {
      const saved = batch?.done.get(tu.id);
      if (saved) {
        toolResults.push(agentLoopToolResultMessage(tu.id, saved));
        continue;
      }
      // ask_user はデータ取得予算 (maxToolCalls) を消費せず別枠でカウント。
      // 適応的な多段質問が data fetch 予算を食い潰さないようにするため。
      if (tu.name === ASK_USER_TOOL) {
        userQuestionCalls++;
      } else {
        totalCalls++;
      }

      // 宣言ゲート: このターンで宣言していないツールは実行しない。skip すると
      // tool_use に対応する tool_result が欠落し次ターンの API が壊れるため、
      // error tool_result を返してペアリングを保つ（security review F-2）。
      // 引数を読めなかった呼び出しも、空の引数では実行せずに同じ形で断る。
      const declared = declaredToolNames.has(tu.name);
      if (!declared || tu.inputUnreadable) {
        const msg = declared
          ? TOOL_INPUT_NOT_OBJECT_MESSAGE
          : `Tool not available this turn: ${tu.name}`;
        const rejected: ToolResult = {
          toolCallId: tu.id,
          name: tu.name,
          content: null,
          summary: msg,
          tokensUsed: 0,
          error: msg,
        };
        const record: ToolCallRecord = {
          name: tu.name,
          params: chatToolRecordParams(tu.name, tu.input),
          resultSummary: msg,
          tokensUsed: 0,
        };
        toolCallRecords.push(record);
        onToolComplete(record, false);
        addToolResult(formatResult(rejected));
        continue;
      }

      onProgress({
        totalCalls,
        maxCalls: maxToolCalls,
        tokensUsed: totalTokens,
        tokenBudget,
        currentToolName: tu.name,
      });

      // helper `result()` と衝突しないよう ToolResult は toolRes 名で受ける。
      const capability = batch
        ? undefined
        : response.agentAuthorityCapabilities?.[tu.id];
      const authorization = capability ? { ...capability } : undefined;
      const unbind = bindAgentToolLoop(tu.input, toolLoop);
      let toolRes: ToolResult;
      try {
        toolRes =
          tu.name === SHOW_FIGURE || tu.name === SHOW_PAGE
            ? await (tu.name === SHOW_PAGE ? runPage : runFigure)(tu.id, () =>
                executeTool(tu.name, tu.id, tu.input),
              )
            : authorization
              ? await executeTool(tu.name, tu.id, tu.input, authorization)
              : await executeTool(tu.name, tu.id, tu.input);
      } finally {
        unbind();
      }

      const recordTool = ({ tokensUsed }: Pick<ToolResult, "tokensUsed">) => {
        totalTokens += tokensUsed;
        const record: ToolCallRecord = {
          name: toolRes.name,
          params: chatToolRecordParams(tu.name, tu.input),
          ...(tu.name === SHOW_PAGE && toolRes.page && !toolRes.error
            ? { page: toolRes.page }
            : {}),
          ...(tu.name === SHOW_FIGURE && toolRes.figure && !toolRes.error
            ? { figure: toolRes.figure }
            : {}),
          resultSummary: toolRes.summary,
          tokensUsed,
          ...(toolRes.undoId ? { undoId: toolRes.undoId } : {}),
          ...(toolRes.settingProposal && !toolRes.error
            ? { settingProposal: toolRes.settingProposal }
            : {}),
        };
        toolCallRecords.push(record);
        return record;
      };

      // ツール実行中に Stop / セッション切替が入った場合は、tool_result を
      // 積まずに即終了する（積むと次ターンの sendToLLM が再発火し暴走する）。
      if (options.shouldAbort?.()) {
        if (
          toolRes.error === undefined &&
          options.keepsAfterStop?.(tu.name) === true
        ) {
          const record = recordTool(toolRes);
          onToolComplete(record, true, true);
        }
        aborted = true;
        return result(textContent, currentThinkingBlocks);
      }

      const cut = formatResult(toolRes);
      const record = recordTool(cut);
      onToolComplete(record, toolRes.error === undefined);

      addToolResult(cut);
    }

    // Append tool results to conversation
    for (const message of toolResults) conversation.push(message);
    toolLoop.commit();

    onProgress({
      totalCalls,
      maxCalls: maxToolCalls,
      tokensUsed: totalTokens,
      tokenBudget,
    });

    // Check limits — insert system message then let LLM respond once more.
    // 最終 result() に伝える stoppedReason もここで確定する（質問上限 →
    // 呼び出し上限 → トークン予算 の優先順は制御メッセージの選択と揃える）。
    const reachedLimit = getAgentLoopLimitReason(
      { totalCalls, userQuestionCalls, totalTokens },
      limits,
    );
    if (reachedLimit) {
      limitReason = reachedLimit;
      conversation.push(agentLoopLimitMessage(limitReason, options));
      limitMessageInserted = true;
    }
    if (onCheckpoint) {
      checkpoint({
        kind: "counters",
        counters: {
          totalCalls,
          userQuestionCalls,
          totalTokens,
          limitMessageInserted,
          limitReason,
          cost,
          tokensIn,
          tokensOut,
        },
      });
    }
  }
}
