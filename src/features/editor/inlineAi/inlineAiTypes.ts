export type InlineAiStatus = "idle" | "generating" | "diffShown" | "error";
export type InlineAiMode = "insert" | "replace";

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
  /** 再試行の判定専用。生成 API へ渡す前に取り除く。 */
  codexSummarySource?: {
    projectId?: string | null;
    sceneId?: string | null;
    lines: { id: string; name: string; line: string; released: boolean }[];
  };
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
  model: string | null;
  stagingId: string | null;
  /** Projection token captured when this session started. */
  projectionKey: string | null;
}
