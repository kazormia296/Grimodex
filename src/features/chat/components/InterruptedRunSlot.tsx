import { Suspense, lazy, type ReactNode } from "react";
import { AGENT_RUN_NOTIFY_ENABLED } from "@/application/chat/agentRunNotifyAvailability";

// A3 の中断した回の帯の差し込み口。旗が閉じた製品では chunk を読み込まない。
const InterruptedRunBar = AGENT_RUN_NOTIFY_ENABLED
  ? lazy(() => import("./InterruptedRunBar"))
  : null;
const InterruptedRunEmptyState = AGENT_RUN_NOTIFY_ENABLED
  ? lazy(() => import("./InterruptedRunEmptyState"))
  : null;

export function InterruptedRunSlot() {
  return InterruptedRunBar ? (
    <Suspense fallback={null}>
      <InterruptedRunBar />
    </Suspense>
  ) : null;
}

/** 帯を出す間は、空の会話の案内（children）を出さない。 */
export function InterruptedRunEmptySlot({ children }: { children: ReactNode }) {
  return InterruptedRunEmptyState ? (
    <Suspense fallback={null}>
      <InterruptedRunEmptyState>{children}</InterruptedRunEmptyState>
    </Suspense>
  ) : (
    children
  );
}
