// A3 の利用者回答（案1）。最終更新から 30 分以上で回収対象とする。
export const AGENT_RUN_HEARTBEAT_INTERVAL_MS = 30_000;
export const AGENT_RUN_TAKEOVER_STALE_SECS = 1_800;

export function createAgentRunHeartbeat({
  intervalMs,
  listLiveRunIds,
  touch,
  onError,
}: {
  intervalMs: number;
  listLiveRunIds(): readonly string[];
  touch(runId: string): Promise<void>;
  onError?(runId: string, error: unknown): void;
}): { ensureStarted(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight = false;
  let generation = 0;
  const failures = new Map<string, Set<string>>();

  function stop() {
    clearInterval(timer);
    timer = undefined;
    inFlight = false;
    generation += 1;
    failures.clear();
  }

  function tick() {
    const runIds = listLiveRunIds();
    if (runIds.length === 0) {
      stop();
      return;
    }
    if (inFlight) return;
    const live = new Set(runIds);
    for (const runId of failures.keys()) {
      if (!live.has(runId)) failures.delete(runId);
    }

    const startedGeneration = generation;
    inFlight = true;
    void Promise.allSettled(
      [...live].map(async (runId) => {
        try {
          await touch(runId);
        } catch (error) {
          if (startedGeneration !== generation) return;
          const message =
            error instanceof Error ? error.message : String(error);
          const seen = failures.get(runId) ?? new Set<string>();
          if (seen.has(message)) return;
          seen.add(message);
          failures.set(runId, seen);
          onError?.(runId, error);
          return;
        }
        if (startedGeneration === generation) failures.delete(runId);
      }),
    ).then(() => {
      if (startedGeneration === generation) inFlight = false;
    });
  }

  return {
    ensureStarted() {
      if (timer !== undefined) return;
      timer = setInterval(tick, intervalMs);
      timer.unref();
    },
    stop,
  };
}
