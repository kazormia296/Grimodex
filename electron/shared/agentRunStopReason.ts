import type {
  AgentRunInterruptReason,
  AgentRunTerminalReason,
} from "./agentRunTypes.js";

// policy・license・送信条件・権限・scope の変化で回を手放す場合は abandoned を使う。
export const AGENT_RUN_STOP_WORDS = [
  "completed",
  "limit_calls",
  "limit_questions",
  "limit_tokens",
  "output_truncated",
  "context_window_exceeded",
  "provider_error",
  "record_failed",
  "timeout",
  "author_stop",
  "project_switch",
  "workspace_switch",
  "window_close",
  "abandoned",
] as const;

export type AgentRunStopWord = (typeof AGENT_RUN_STOP_WORDS)[number];

type AgentRunStopMapping =
  | { kind: "terminal"; reason: AgentRunTerminalReason; savesRows: boolean }
  | { kind: "interrupt"; reason: AgentRunInterruptReason; savesRows: boolean };

// savesRows は user 行と assistant 行を保存する出口で使える語か、
// つまり finalizing に指定できる語かを表す。
// 失敗・放棄・assistant 行を保存しない完了・切替やウィンドウ終了による停止は
// closed で閉じる。失敗時に予約済みの assistant 行を確定する処理も closed に属する。
export const AGENT_RUN_STOP_WORD_TABLE = {
  completed: { kind: "terminal", reason: "completed", savesRows: true },
  limit_calls: { kind: "terminal", reason: "completed", savesRows: true },
  limit_questions: { kind: "terminal", reason: "completed", savesRows: true },
  limit_tokens: { kind: "terminal", reason: "limit_tokens", savesRows: true },
  output_truncated: {
    kind: "terminal",
    reason: "output_truncated",
    savesRows: true,
  },
  context_window_exceeded: {
    kind: "terminal",
    reason: "context_window_exceeded",
    savesRows: false,
  },
  provider_error: {
    kind: "terminal",
    reason: "provider_error",
    savesRows: false,
  },
  record_failed: {
    kind: "terminal",
    reason: "record_failed",
    savesRows: false,
  },
  timeout: { kind: "terminal", reason: "timeout", savesRows: false },
  author_stop: { kind: "terminal", reason: "user_stop", savesRows: true },
  project_switch: {
    kind: "interrupt",
    reason: "workspace_switched",
    savesRows: false,
  },
  workspace_switch: {
    kind: "interrupt",
    reason: "workspace_switched",
    savesRows: false,
  },
  window_close: { kind: "interrupt", reason: "app_shutdown", savesRows: false },
  abandoned: { kind: "interrupt", reason: "renderer_lost", savesRows: false },
} as const satisfies Record<AgentRunStopWord, AgentRunStopMapping>;

export function resolveAgentRunStopWord(
  word: string,
  { recorded }: { recorded: boolean },
) {
  if (!Object.hasOwn(AGENT_RUN_STOP_WORD_TABLE, word)) return undefined;
  const mapping = AGENT_RUN_STOP_WORD_TABLE[word as AgentRunStopWord];
  return !recorded && mapping.kind === "interrupt" && word !== "abandoned"
    ? AGENT_RUN_STOP_WORD_TABLE.author_stop
    : mapping;
}
