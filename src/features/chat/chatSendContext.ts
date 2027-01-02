import type { SendVisibilityGuard } from "@/features/ai-context/sendVisibilityGuard";
import type { SendSources } from "@/features/ai-context/sendExclusion";
import type { AiAuditTransportContext } from "@/features/ai-audit/transportContext";

// 子の行や参照名の出所は描画の入力だけに付け、保存用 JSON には含めない。
export const childLines = Symbol("child-lines");
export const detailReference = Symbol("detail-reference");
export const relationOrigin = Symbol("relation-origin");
export const pendingBeatSources = new WeakMap<
  object,
  {
    ids: ReadonlySet<string>;
    without: (excluded: ReadonlySet<string>) => string;
  }
>();

export type ChatSystem = {
  prompt: string;
  cacheSegments?: string[];
  volatileTail?: string;
};
export type ChatSendSources = SendSources<ChatSystem>;

// 組み立ての入力と照合関数を、画面用の文脈・保存や IPC の引数に混ぜない。
const sources = new WeakMap<object, ChatSendSources>();

export function bindChatSendSources<T extends object>(
  prepared: T,
  source?: ChatSendSources,
): T {
  if (source) sources.set(prepared, source);
  return prepared;
}

export function chatSourcesForSend(prepared: object) {
  return sources.get(prepared);
}

export interface ChatSendContext extends AiAuditTransportContext {
  sendSources?: ChatSendSources;
  /** 照合を通った送信の IPC 直前に同期で呼ぶ。組み直さなければ system は未指定。 */
  onSendAccepted?: (
    system: ChatSystem | undefined,
    executionId: string,
  ) => void;
  /** 同じ回の送信で共有する、作品の見せ方の版の控え。省けば送信ごとに作る。 */
  visibilityGuard?: SendVisibilityGuard;
}

export function replaceChatSystem(
  args: Record<string, unknown>,
  messages: readonly { role: string; content: string }[],
  replacement?: ChatSystem,
): Record<string, unknown> {
  if (!replacement) return args;
  const cached = args.systemCacheSegments != null;
  return {
    ...args,
    messages: messages.map((message, index) =>
      index === 0 && message.role === "system"
        ? { ...message, content: replacement.prompt }
        : message,
    ),
    systemCacheSegments: cached
      ? (replacement.cacheSegments?.filter(Boolean) ?? null)
      : null,
    systemVolatileTail: cached ? (replacement.volatileTail ?? null) : null,
  };
}
