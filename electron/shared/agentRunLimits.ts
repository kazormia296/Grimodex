// 暫定。旗の前に実 tokenizer の fixture で測って確定する。窓 1M の byte 換算は実測前の推測。
export const AGENT_RUN_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024;
export const AGENT_RUN_CHECKPOINT_DIGEST_MAX_BYTES = 256;
export const AGENT_RUN_LEDGER_MAX_ENTRIES = 512;
export const AGENT_RUN_LEDGER_ENTRY_ARGS_MAX_BYTES = 256 * 1024;
export const AGENT_RUN_LEDGER_MAX_BYTES = 2 * 1024 * 1024;
export const AGENT_RUN_RESOLUTION_MAX_BYTES = 64 * 1024;
export const AGENT_RUN_USER_MESSAGE_MAX_BYTES = 256 * 1024;
export const AGENT_RUN_CHECKPOINT_REQUEST_MAX_BYTES = 1024 * 1024;
/** claim の応答から ACK が届くまで。過ぎると再開を中断に戻す。 */
export const AGENT_RUN_RESUME_ACK_DEADLINE_MS = 15_000;
/**
 * ACK を受けてから、保存を終えて返事をするまで。画面は追跡付きの変更の返事を 10 秒で諦める
 * ので、それより前に揃える。過ぎた保存は成立させず中断に戻す（誰も受け取らない recorded を残さない）。
 */
export const AGENT_RUN_RESUME_ACK_REPLY_MS = 8_000;
export const MAX_EXPOSURE_ITEMS = 4096;
export const MAX_APPLIED_PHASES = 512;

// 暫定。旗の前に実測して確定する。
export const AGENT_RUN_START_REQUEST_MAX_BYTES = 1024 * 1024;
export const AGENT_RUN_START_MAX_MENTIONED_IDS = 256;
export const AGENT_RUN_START_COMMAND_MAX_BYTES = 64 * 1024;
export const AGENT_RUN_START_LIMIT_CEILINGS = {
  tokenBudget: 10_000_000,
  maxToolCalls: 512,
  maxUserQuestions: 64,
} as const;

export function deriveCheckpointByteCap(tokenBudget: number): number {
  const marginBytes = 256 * 1024;
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) return marginBytes;
  return Math.min(
    AGENT_RUN_CHECKPOINT_MAX_BYTES,
    Math.ceil(6 * tokenBudget * 1.5) + marginBytes,
  );
}
