import { useEffect, useState } from "react";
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
}

export function useChronicleTemporalInputs(
  scope: ChronicleScope | null,
  enabled: boolean,
  events: EventRow[],
  relations: EventRelationRow[],
): ChronicleTemporalView {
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
  const key = scopeKey ? `${scopeKey}:${eventRevision}` : null;
  const workspacePath = scope?.workspacePath;
  const projectId = scope?.projectId;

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
  }, [enabled, key, projectId, workspacePath]);

  return {
    inputs: key && loaded?.scopeKey === scopeKey ? loaded.inputs : null,
    relations,
    error: key && errorState?.key === key ? errorState.error : null,
  };
}
