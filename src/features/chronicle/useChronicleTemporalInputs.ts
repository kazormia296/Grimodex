import { useCallback, useEffect, useMemo, useState } from "react";
import type { TreeNodeData } from "@/features/tree/types";
import { isElectron } from "@/lib/tauri";
import {
  readChronicleTemporalInputs,
  type ChronicleTemporalInputsV1,
} from "@/lib/chronicleTemporalInputs";
import type { EventRelationRow, EventRow } from "./api";
import type { ChronicleScope } from "./chronicleScope";

export interface ChronicleTemporalView {
  inputs: ChronicleTemporalInputsV1 | null;
  relations: EventRelationRow[];
  error: Error | null;
  /** 書き込みの直前の照合に使う、今の値の読み取り。画面の値は変えない。 */
  readLatest: () => Promise<ChronicleTemporalInputsV1 | null>;
  /** 画面の値を読み直す。読み直しの間は前の値を残す。 */
  reload: () => void;
}

export function useChronicleTemporalInputs(
  scope: ChronicleScope | null,
  enabled: boolean,
  events: EventRow[],
  relations: EventRelationRow[],
  nodes?: readonly TreeNodeData[],
): ChronicleTemporalView {
  const projectId = scope?.projectId;
  // 場面の保存は年表の revision を進めない。擬似行の ordinal では未設定と a0 が同じになる。
  const sceneRevision = useMemo(
    () =>
      JSON.stringify(
        nodes
          ?.filter(
            (node) =>
              node.projectId === projectId &&
              node.nodeType === "scene" &&
              !node.archivedAt &&
              node.chronicleStartTime != null,
          )
          .map((node) => [
            node.id,
            node.storyTimeOrder,
            node.chronicleStartTime,
            node.chronicleEndTime,
            node.chronicleStartMinute,
            node.chronicleEndMinute,
            node.chronicleStartGranularity,
            node.chronicleEndGranularity,
            node.chroniclePrecision,
          ]),
      ),
    [nodes, projectId],
  );
  const eventRevision = JSON.stringify(
    events.map(
      ({
        id,
        version,
        startTime,
        endTime,
        startMinute,
        endMinute,
        startGranularity,
        endGranularity,
      }) => [
        id,
        version,
        startTime,
        endTime,
        startMinute,
        endMinute,
        startGranularity,
        endGranularity,
      ],
    ),
  );
  const [loaded, setLoaded] = useState<{
    key: string;
    scopeKey: string;
    inputs: ChronicleTemporalInputsV1;
  } | null>(null);
  const [errorState, setErrorState] = useState<{
    key: string;
    error: Error;
  } | null>(null);
  const scopeKey = scope
    ? JSON.stringify([scope.workspacePath, scope.openRevision, scope.projectId])
    : null;
  const key = scopeKey ? `${scopeKey}:${eventRevision}:${sceneRevision}` : null;
  const workspacePath = scope?.workspacePath;
  const [reloadCount, setReloadCount] = useState(0);
  const reload = useCallback(() => setReloadCount((count) => count + 1), []);
  const readLatest = useCallback(
    async () =>
      enabled && workspacePath && projectId && isElectron()
        ? readChronicleTemporalInputs(workspacePath, projectId)
        : null,
    [enabled, workspacePath, projectId],
  );

  useEffect(() => {
    if (!enabled || !key || !workspacePath || !projectId || !isElectron()) {
      return;
    }
    let cancelled = false;
    void readChronicleTemporalInputs(workspacePath, projectId)
      .then((inputs) => {
        if (!cancelled) {
          setLoaded({ key, scopeKey: scopeKey!, inputs });
          setErrorState(null);
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setErrorState({
            key,
            error: reason instanceof Error ? reason : new Error(String(reason)),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, key, scopeKey, projectId, workspacePath, reloadCount]);

  return {
    inputs: key && loaded?.scopeKey === scopeKey ? loaded.inputs : null,
    relations,
    error: key && errorState?.key === key ? errorState.error : null,
    readLatest,
    reload,
  };
}
