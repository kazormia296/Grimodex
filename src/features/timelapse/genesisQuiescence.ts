import {
  canScheduleQuiescenceMutation,
  prepareQuiescenceLease,
  type QuiescenceLease,
  type QuiescenceLeaseReason,
} from "@/application/lifecycle/quiescenceLease";
import {
  drainWritersBeforeReadSeal,
  switchRefusedError,
} from "@/application/lifecycle/quiescenceCoordinator";
import type { LifecycleTransitionInput } from "@/application/lifecycle/lifecycleTrace";
import { isInlineAiBlockingLeave } from "@/features/editor/inlineAi/pendingGuard";
import {
  captureChatSwitchGuard,
  getActiveTurnStopper,
} from "@/lib/activeTurnStopRegistry";
import { settleCurrentTimelapseGenesisBeforeQuiescence } from "./genesisBarrier";

let preparingSwitches = 0;
export const isPreparingChatSwitch = () => preparingSwitches > 0;

interface LeaseAfterGenesisOptions {
  transition?: LifecycleTransitionInput;
  signal?: AbortSignal;
  allowDegraded?: true;
}

/**
 * Canonical production lease entry. For a Project or Workspace switch it first
 * drains the pending writers while admission and reads are still open. It then
 * blocks new renderer mutations, lets the current genesis read settle while
 * Native reads remain open, and atomically replaces that prelude with the
 * requested lifecycle lease.
 */
export function acquireQuiescenceLeaseAfterTimelapseGenesis(
  reason: QuiescenceLeaseReason,
  options?: LeaseAfterGenesisOptions,
): Promise<QuiescenceLease> {
  // 準備を始めるだけで別の会話にも取消しが届くため、先に断る。
  const canSwitch =
    reason === "audit-export" ? () => true : captureChatSwitchGuard();
  if (!canSwitch()) return Promise.reject(switchRefusedError());
  getActiveTurnStopper()?.cancelPendingRetry?.();
  if (!canSwitch()) return Promise.reject(switchRefusedError());
  const switching = reason === "project-load" || reason === "workspace-open";
  // 呼び手の入口と同じ条件にする。確かめられない提案の差分は切替を止めないので、流す。
  const pendingDiff = isInlineAiBlockingLeave;
  // ほかの枠がある間は予約も読み取りも閉じているので、流さない。確定待ちの AI の
  // 差分がある間は呼び手が切替を断るので、保存も走らせない。
  const drain = switching && canScheduleQuiescenceMutation() && !pendingDiff();
  // 枠を取るまでは画面が使える。その間に AI の差分や応答が始まると、呼び手の入口の
  // 確認が古くなるので、枠を取らずに切替を止める。
  const startedAi = () => (drain && pendingDiff()) || !canSwitch();
  const refuseIfAiStarted = () => {
    if (startedAi()) throw switchRefusedError();
  };
  if (!drain) return acquireAfterGenesis(reason, options, refuseIfAiStarted);
  preparingSwitches++;
  return drainWritersBeforeReadSeal(startedAi)
    .then(() => {
      refuseIfAiStarted();
      return acquireAfterGenesis(reason, options, refuseIfAiStarted);
    })
    .finally(() => {
      preparingSwitches--;
    });
}

function acquireAfterGenesis(
  reason: QuiescenceLeaseReason,
  options: LeaseAfterGenesisOptions | undefined,
  beforeAcquire: () => void,
): Promise<QuiescenceLease> {
  const preparation = prepareQuiescenceLease(reason);
  return (async () => {
    try {
      if (options?.signal?.aborted) {
        throw new DOMException(
          `${reason} preparation was cancelled`,
          "AbortError",
        );
      }
      const settle = settleCurrentTimelapseGenesisBeforeQuiescence({
        allowDegraded:
          options?.allowDegraded &&
          (reason === "window-close" ||
            reason === "project-load" ||
            reason === "workspace-open"),
        signal: options?.signal,
      });
      if (options?.signal) {
        const { signal } = options;
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            reject(
              new DOMException(
                `${reason} preparation was cancelled`,
                "AbortError",
              ),
            );
          };
          signal.addEventListener("abort", abort, { once: true });
          void settle.then(resolve, reject).finally(() => {
            signal.removeEventListener("abort", abort);
          });
        });
      } else {
        await settle;
      }
      if (options?.signal?.aborted) {
        throw new DOMException(
          `${reason} preparation was cancelled`,
          "AbortError",
        );
      }
      beforeAcquire();
      return preparation.acquire(
        options?.transition ? { transition: options.transition } : undefined,
      );
    } catch (error) {
      preparation.cancel();
      throw error;
    }
  })();
}
