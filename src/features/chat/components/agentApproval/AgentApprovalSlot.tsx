import { lazy, Suspense } from "react";
import type { AgentApprovalHostProps } from "./AgentApprovalHost";

// 承認カードの host は旗が開いた時だけ読む。ChatPanel の lazy() は 1 つだけ（静的な
// 検査が数える）なので、この lazy は小さい入れ物の module に置く。
const AgentApprovalHost = /* @__PURE__ */ lazy(
  () => import("./AgentApprovalHost"),
);

export default function AgentApprovalSlot(props: AgentApprovalHostProps) {
  return (
    <Suspense fallback={null}>
      <AgentApprovalHost {...props} />
    </Suspense>
  );
}
