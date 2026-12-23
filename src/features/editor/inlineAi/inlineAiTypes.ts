export type InlineAiStatus = "idle" | "generating" | "diffShown" | "error";
export type InlineAiMode = "insert" | "replace";
/** 失敗の種類。文言の一致ではなく、停止の原因の型で表示を分ける。 */
export type InlineAiErrorKind = "ai-visibility-unconfirmed";

export interface InlineAiCommand {
  id: string;
  label: string;
  description: string;
  mode: InlineAiMode;
  needsSelection: boolean;
  /** Whether the command requires an extra argument (e.g. target name, tone) */
  needsArg?: boolean;
  argPlaceholder?: string;
  /**
   * 'ai' (default): goes through generate() and inserts/replaces text.
   * 'insert-node': pure structural insertion (e.g. Scene beat); skips AI pipeline.
   */
  kind?: "ai" | "insert-node";
}

export interface InlineAiContext {
  projectTitle: string;
  sceneTitle: string;
  sceneText: string;
  codexSummaries: string;
  selectedText?: string;
  cursorContext?: string;
  arg?: string;
  /**
   * ユーザー定義のインライン AI 追記指示 (project_settings: aiPrompt.custom.inline)。
   * system prompt 末尾に追記される。空/未指定なら何も足さない。
   */
  customInstruction?: string;
}

export interface InlineAiState {
  /** Unique identity for one generated preview. Async chunks must match it. */
  sessionId: string | null;
  status: InlineAiStatus;
  mode: InlineAiMode;
  activeCommandId: string | null;
  /** Original selection range for replace-mode commands */
  originalRange: { from: number; to: number } | null;
  /** Text before generation started (for reject/undo) */
  originalText: string;
  /** Accumulated generated text */
  generatedText: string;
  /** Insert position for insert-mode commands */
  insertPos: number | null;
  /** Absolute range of generated text in the doc (set after insertion) */
  generatedRange: { from: number; to: number } | null;
  error: string | null;
  /** error の種類。種類が無い失敗（提供元の失敗など）は null。 */
  errorKind: InlineAiErrorKind | null;
  model: string | null;
  stagingId: string | null;
  /** Projection token captured when this session started. */
  projectionKey: string | null;
}
