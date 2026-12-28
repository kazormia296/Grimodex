export type KouetsuTypoScene = { id: string; text: string };

export type KouetsuTypoResult = {
  kind: "done" | "failed" | "cancelled";
  savedCount: number;
  summary?: string;
};

type Input<T> = {
  scenes: readonly KouetsuTypoScene[];
  mode: "single" | "multi";
  signal: AbortSignal;
  send: (scene: KouetsuTypoScene) => Promise<T>;
  save: (scene: KouetsuTypoScene, response: T) => Promise<void>;
};

type Outcome<T> = { response: T } | { error: unknown } | { empty: true };

const MAX_PARALLEL_SCENES = 4;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runKouetsuTypo<T>({
  scenes,
  mode,
  signal,
  send,
  save,
}: Input<T>): Promise<KouetsuTypoResult> {
  if (mode === "single") {
    const scene = scenes[0]!;
    if (!scene.text.trim()) return { kind: "done", savedCount: 0 };
    const response = await send(scene);
    await save(scene, response);
    return { kind: "done", savedCount: 1 };
  }

  if (signal.aborted) return { kind: "cancelled", savedCount: 0 };

  const outcomes: Array<Outcome<T> | undefined> = Array(scenes.length);
  const attempted = scenes.filter(
    (scene) => scene.text.trim().length > 0,
  ).length;
  let nextIndex = 0;
  let nextSave = 0;
  let saving = false;
  const failures: string[] = [];
  let savedCount = 0;
  const saveReady = async () => {
    if (saving) return;
    saving = true;
    try {
      while (outcomes[nextSave]) {
        const index = nextSave++;
        const outcome = outcomes[index]!;
        if ("empty" in outcome) continue;
        if ("error" in outcome) {
          failures.push(errorText(outcome.error));
          continue;
        }
        try {
          await save(scenes[index]!, outcome.response);
          savedCount += 1;
        } catch (error) {
          failures.push(errorText(error));
        }
      }
    } finally {
      saving = false;
    }
  };
  const worker = async () => {
    while (!signal.aborted) {
      const index = nextIndex++;
      if (index >= scenes.length) return;
      const scene = scenes[index]!;
      if (!scene.text.trim()) {
        outcomes[index] = { empty: true };
        await saveReady();
        continue;
      }
      try {
        outcomes[index] = { response: await send(scene) };
      } catch (error) {
        outcomes[index] = { error };
      }
      await saveReady();
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(MAX_PARALLEL_SCENES, scenes.length) },
      worker,
    ),
  );

  const allOutcomesPresent = Array.from(outcomes).every(
    (outcome) => outcome !== undefined,
  );
  if (failures.length === 0 && allOutcomesPresent) {
    return { kind: "done", savedCount };
  }
  const firstError = failures[0] ?? "中断されました";
  if (signal.aborted) return { kind: "cancelled", savedCount };
  if (failures.length === attempted && allOutcomesPresent) {
    return {
      kind: "failed",
      savedCount,
      summary: `全 ${attempted} シーンの解析に失敗しました。最初のエラー: ${firstError}`,
    };
  }
  const ok = attempted - failures.length;
  return {
    kind: "done",
    savedCount,
    summary: `${failures.length}/${attempted} シーンの解析に失敗しました（他 ${ok} シーンは完了）。最初のエラー: ${firstError}`,
  };
}
