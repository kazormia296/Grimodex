import { cancelAiAuditExecution } from "@/features/ai-audit/api";
import type { AiAuditTransportContext } from "@/features/ai-audit/transportContext";
import type { AiAuditExecutionHandle } from "@/features/ai-audit/types";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import { checkSendExclusions, type SendSources } from "./sendExclusion";

export const notDispatched = Symbol("before-ipc-dispatch");

export interface SendAttempt<T> {
  replacement?: T;
  confirm: (audit: AiAuditExecutionHandle) => Promise<boolean>;
  allow: () => boolean;
}

/** 未送信の取消が保存できた場合だけ、同じ操作の新しい要求を一度作れる。 */
export async function checkedSend<T, R>(
  sources: SendSources<T> | undefined,
  context: AiAuditTransportContext,
  start: (
    context: AiAuditTransportContext,
    attempt?: SendAttempt<T>,
  ) => Promise<R | typeof notDispatched>,
): Promise<R> {
  const omitted = {
    codex: new Set<string>(),
    manualOnly: new Set<string>(),
    notes: new Set<string>(),
  };
  const count = () =>
    omitted.codex.size + omitted.manualOnly.size + omitted.notes.size;
  // 新規の除外と、総数の変わらない「手動のみ → 除外」を区別する。
  const revision = () => `${count()}:${omitted.codex.size}`;
  for (let pass = 0; ; pass++) {
    let attempt: SendAttempt<T> | undefined;
    let pending: AiAuditExecutionHandle | undefined;
    let unconfirmed = false;
    if (sources) {
      const check = () =>
        checkSendExclusions(sources, omitted).catch(() => {
          throw new AiVisibilityUnconfirmedError();
        });
      const previous = revision();
      let allow = await check();
      const before = revision();
      if (pass && previous !== before) throw new AiVisibilityUnconfirmedError();
      const rebuild = count() > 0;
      const rebuiltNames =
        rebuild && (sources.hasBodyMentions || omitted.manualOnly.size > 0);
      attempt = {
        replacement: rebuild ? sources.without(omitted) : undefined,
        async confirm(audit) {
          pending = audit;
          try {
            const atDispatch = await check();
            if (revision() !== before) {
              unconfirmed = rebuiltNames;
              return false;
            }
            // 除外以外で公開条件が狭まった場合は従来どおり送信を止める。
            if (!allow()) throw new AiVisibilityUnconfirmedError();
            allow = atDispatch;
            if (rebuild) sources.announce(omitted);
            return true;
          } catch {
            unconfirmed = true;
            return false;
          }
        },
        allow: () => allow(),
      };
    }
    const result = await start(context, attempt);
    if (result !== notDispatched) return result;
    if (!pending) throw new AiVisibilityUnconfirmedError();
    await cancelAiAuditExecution(pending, {
      reason: "context-excluded",
      metadata: { phase: "before-ipc-dispatch", providerDispatched: false },
    });
    if (pass || unconfirmed) throw new AiVisibilityUnconfirmedError();
    context = {
      ...context,
      expectedWorkspacePath: pending.expectedWorkspacePath,
      operationId: pending.operationId,
      executionId: crypto.randomUUID(),
    };
  }
}
