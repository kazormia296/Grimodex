import { useEffect, useState } from "react";
import { narrativeExtractionListRedecidableProposals } from "@/application/narrative-extraction/nativeApi";

/** Events change on every optimistic edit; the count only needs to settle. */
const COUNT_DELAY_MS = 500;

/**
 * SRD/1 RD3: how many applied proposals of the project can be approved again,
 * for the chronicle toolbar (確認 163: 件数と入口). `null` while unknown, so a
 * failed read is never shown as 0.
 */
export function useRemovedApprovalCount(
  projectId: string | null,
  enabled: boolean,
  events: unknown,
  changeKey: string,
): number | null {
  const [read, setRead] = useState<{ projectId: string; total: number } | null>(
    null,
  );
  useEffect(() => {
    if (!enabled || !projectId) return;
    let current = true;
    const timer = setTimeout(() => {
      void narrativeExtractionListRedecidableProposals({ projectId, limit: 1 })
        .then(({ total }) => {
          if (current) setRead({ projectId, total });
        })
        .catch((error) => {
          if (!current) return;
          setRead(null);
          console.warn("chronicle: removed approval count failed", error);
        });
    }, COUNT_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [projectId, enabled, events, changeKey]);
  return read && read.projectId === projectId ? read.total : null;
}
