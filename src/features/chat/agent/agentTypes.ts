import type { AnalysisReadBasisEntryV1 } from "@/../electron/shared/agentRunTypes";
import type { CheckpointExposureItem } from "@/../electron/shared/agentRunCheckpointWire";

// LLMに送るツールパラメータスキーマ (JSON Schema サブセット)
// items / properties で再帰でき、ネストした array<object> を表現できる。
// 既存ツール定義 (`items: { type: string }`) は本型のサブセットなので後方互換。
export interface ToolParameterSchema {
  type: string;
  /** ネストしたプロパティでは省略可。トップレベルは付けるのが望ましい。 */
  description?: string;
  minimum?: number;
  items?: ToolParameterSchema;
  enum?: string[];
  properties?: Record<string, ToolParameterSchema>;
  required?: string[];
}

// LLMに送るツール定義
export interface AgentToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, ToolParameterSchema>;
    required: string[];
  };
}

// thinking ブロック（マルチターン会話で signature ごと API に返す必要がある）
export interface ThinkingBlock {
  thinking: string;
  signature: string;
}

// LLMレスポンスのブロック
export type ResponseBlock =
  | { type: "text"; content: string }
  | {
      type: "tool_use";
      id: string;
      name: string;
      input: Record<string, unknown>;
      /** 引数を読めなかった呼び出し。実行せずに断る。保存も送信もしない。 */
      inputUnreadable?: true;
    }
  | { type: "thinking"; content: string; summary?: string; signature?: string };

// Web 検索 (RAG) の引用。Rust `Citation` (camelCase) と対応。
export interface Citation {
  url: string;
  title: string;
  /** 回答中で引用された抜粋 (Rust cited_text)。 */
  citedText: string;
  snippet?: string;
  publishedDate?: string;
}

// Web 検索 (RAG) 設定。Rust `WebSearchConfig` (camelCase) と対応。
export interface WebSearchConfig {
  enabled: boolean;
  /** Agent モード併用時 true。OpenRouter で server tool / web plugin を出し分ける。 */
  agentic: boolean;
  maxResults?: number;
  maxUses?: number;
  /**
   * Phase 2: ドメイン allowlist（allow モード時のみ）。Anthropic native
   * web_search / OpenRouter(exa) のドメイン制御に渡る。allowed と blocked は
   * 排他（allow 優先）。
   */
  allowedDomains?: string[];
  /** Phase 2: ドメイン blocklist（block モード時のみ）。 */
  blockedDomains?: string[];
  /**
   * Phase 2: OpenRouter(exa) の 1 ページ content token 上限（未指定 = 既定）。
   * Anthropic には対応フィールドが無いため Rust 側で無視される。
   */
  maxContentTokens?: number;
}

// LLMレスポンス（パース済み）
export interface AgentLLMResponse {
  blocks: ResponseBlock[];
  stopReason: "end_turn" | "tool_use" | "max_tokens";
  /**
   * Main-owned, turn-scoped capabilities keyed by the exact Native tool-call
   * id. Renderer code may forward a capability, but cannot mint or retarget
   * one to another tool call.
   */
  agentAuthorityCapabilities?: Record<string, AgentAuthorityCapabilityGrant>;
  /** Web 検索引用 (RAG 無効時は undefined/空)。 */
  citations?: Citation[];
  /** このリクエストの概算コスト (USD)。OpenRouter のみ実値、他は undefined。 */
  cost?: number;
  /**
   * このリクエストの入力 / 出力トークン数 (N4)。Rust ChatResponse は
   * input_tokens/output_tokens を camelCase で返しており IPC で届いているが、
   * 従来この型に宣言が無く捨てられていた。agentLoop でターン横断に蓄積する。
   */
  inputTokens?: number;
  outputTokens?: number;
  /** Prompt cache usage used for provider-normalized input drift telemetry. */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export function isTruncatedStopReason(
  reason: string | null | undefined,
): boolean {
  return reason === "max_tokens" || reason === "length";
}

export interface AgentAuthorityCapabilityGrant {
  /** Opaque capability issued by Electron main. */
  readonly capability: string;
  /** Exact main audit execution identity for this tool call. */
  readonly executionId: string;
  /** Exact persisted assistant message identity for this tool call. */
  readonly chatMessageId: string;
  /** Main-owned provenance identity copied into the canonical write context. */
  readonly mainOwnedProvenanceId: string;
  /** Main-issued entity identity for create_event/create_foreshadow. */
  readonly expectedEntityId?: string;
}

export interface AgentToolAuthorization {
  /** Opaque capability issued by Electron main for this exact tool call. */
  readonly capability: string;
  /** Persisted assistant message id for provenance/audit binding. */
  readonly chatMessageId?: string;
  /** Exact model tool-call id; filled by the loop before dispatch. */
  readonly toolCallId?: string;
  /** Main audit execution identity; renderer cannot choose or replace it. */
  readonly executionId?: string;
  /** Main-owned provenance identity; renderer only forwards it. */
  readonly mainOwnedProvenanceId?: string;
  /** Main-issued entity identity for create_event/create_foreshadow. */
  readonly expectedEntityId?: string;
}

// アシスタントメッセージ内のtool_useブロック（多ターン会話用）
export interface ToolUseBlock {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

// エージェント会話の正規化メッセージ形式
export type AgentMessagePayload =
  | { role: "user"; content: string }
  | { role: "system"; content: string }
  | {
      role: "assistant";
      content: string;
      toolUses?: ToolUseBlock[];
      /** thinking ブロック（signature 付き）。マルチターン会話でそのまま API に返す。 */
      thinkingBlocks?: ThinkingBlock[];
    }
  | {
      role: "tool_result";
      toolUseId: string;
      content: string;
      isError?: boolean;
    };

// ツール実行結果
export interface ToolResult {
  toolCallId: string;
  name: string;
  content: unknown;
  summary: string;
  tokensUsed: number;
  error?: string;
  /** 途中経過の通知にだけ使う読み取り元の版。 */
  sourceBasis?: readonly AnalysisReadBasisEntryV1[];
  /** 途中経過の通知にだけ使う Codex の露出。 */
  exposure?: readonly CheckpointExposureItem[];
  /** UI 操作ツールが、操作の直前の表示状態を退避した id（「元に戻す」の鍵）。 */
  undoId?: string;
  figure?: import("@/../electron/shared/chatFigure").ChatFigure;
  page?: import("@/../electron/shared/chatPage").ChatPage;
  /** propose_setting_change が成功したときだけ付く、検証済みの提案（モデルには返さない）。 */
  settingProposal?: SettingProposal;
}

/**
 * agent の設定変更の提案（設計書 §6）。executor が目録で検証して作る。
 * chat のカードはこの値からだけ「適用」を描く（モデルの出力そのままからは描かない）。
 */
export interface SettingProposal {
  /** executor が発行する id。カードの適用・却下の状態の鍵。 */
  id: string;
  key: string;
  /** 設定の保存形式へ正規化した提案値。 */
  value: string;
  reason?: string;
}

// メッセージmetadataに保存するツール呼び出し記録
export interface ToolCallRecord {
  name: string;
  params: Record<string, unknown>;
  resultSummary: string;
  tokensUsed: number;
  /** 保存するのは id だけ。退避した表示状態はメモリ上にあり、再読込後は「元に戻す」は出ない。 */
  undoId?: string;
  figure?: import("@/../electron/shared/chatFigure").ChatFigure;
  page?: import("@/../electron/shared/chatPage").ChatPage;
  /** propose_setting_change の検証済みの提案。無い呼び出し（失敗・保存前の履歴）にはカードを出さない。 */
  settingProposal?: SettingProposal;
  /**
   * chat IR を返した search_events だけに付く、モデルに渡した承認済み要約の出所。
   * revision ID だけで、本文・題・quote は持たない。cap と limit で落とした item は含めない。
   * eventIds は承認済み IR が event の ID を持つまで空、generation は null。
   */
  usedIds?: {
    revisionIds: string[];
    eventIds: string[];
    generation: number | null;
  };
}

// エージェントループ進捗（UIコールバック用）
export interface AgentLoopProgress {
  totalCalls: number;
  maxCalls: number;
  tokensUsed: number;
  tokenBudget: number;
  currentToolName?: string;
}

// ── ask_user（ユーザーへの質問）ツール ───────────────────────────────────────

/** 1 質問の回答形式。single=単一選択 / multi=複数選択 / text=自由記述。 */
export type AskUserQuestionKind = "single" | "multi" | "text";

/** 正規化済みの 1 質問仕様（normalizeAskUserSpec の出力）。 */
export interface AskUserQuestionSpec {
  question: string;
  /** UI 用の短い見出し（任意）。 */
  header?: string;
  kind: AskUserQuestionKind;
  /** single/multi の選択肢。text では空配列。 */
  options: string[];
  /** single/multi に「その他（自由記述）」を許すか。 */
  allowFreeText: boolean;
}

/** 1 回の ask_user 呼び出しが内包する質問群。 */
export interface AskUserSpec {
  questions: AskUserQuestionSpec[];
}

/** 1 質問に対するユーザーの回答。 */
export interface UserQuestionAnswer {
  questionIndex: number;
  header?: string;
  question: string;
  /** single/multi の選択結果（single は length<=1）。 */
  selected?: string[];
  /** text 回答、または single/multi の「その他」自由記述。 */
  text?: string;
}

/** ask_user ツールが LLM に返す tool_result content。 */
export interface AskUserContent {
  answers: UserQuestionAnswer[];
  /** ユーザーが回答せず棄却（Skip / Stop）した場合 true。 */
  dismissed?: boolean;
  /** dismissed 時に LLM へ渡す制御メッセージ。 */
  note?: string;
}
