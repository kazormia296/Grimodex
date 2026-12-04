import type { ReactNode } from "react";
import { useInterruptedRun } from "../useInterruptedRun";

export default function InterruptedRunEmptyState({
  children,
}: {
  children: ReactNode;
}) {
  return useInterruptedRun() ? null : children;
}
