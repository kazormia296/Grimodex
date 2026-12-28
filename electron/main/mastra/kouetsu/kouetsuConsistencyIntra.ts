export type KouetsuConsistencyScene = { id: string; text: string };
export type KouetsuConsistencyEffect = "consistency" | "intra_scene";
export type KouetsuConsistencyOutcome = {
  kind: "done" | "failed" | "cancelled" | "skipped";
  savedCount: number;
  summary?: string;
};
export type KouetsuConsistencyIntraResult = {
  consistency: KouetsuConsistencyOutcome;
  intra: KouetsuConsistencyOutcome;
};

type Input<T> = {
  scenes: readonly KouetsuConsistencyScene[];
  mode: "single" | "multi";
  signal: AbortSignal;
  send: (
    effect: KouetsuConsistencyEffect,
    scene: KouetsuConsistencyScene,
    onAccepted: () => void,
  ) => Promise<T>;
  save: (
    effect: KouetsuConsistencyEffect,
    scene: KouetsuConsistencyScene,
    response: T,
  ) => Promise<void>;
  isBodyChanged: (scene: KouetsuConsistencyScene) => boolean | Promise<boolean>;
};

type Outcome<T> = { response: T } | { error: unknown } | { empty: true };
const MAX_PARALLEL_SCENES = 4;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runEffect<T>(
  effect: KouetsuConsistencyEffect,
  input: Input<T>,
  accepted?: () => void,
): Promise<KouetsuConsistencyOutcome> {
  const { scenes, mode, signal, send, save, isBodyChanged } = input;
  if (mode === "single") {
    const scene = scenes[0]!;
    if (!scene.text.trim()) return { kind: "done", savedCount: 0 };
    try {
      const response = await send(effect, scene, accepted ?? (() => {}));
      await save(effect, scene, response);
      return { kind: "done", savedCount: 1 };
    } catch (error) {
      return { kind: "failed", savedCount: 0, summary: errorText(error) };
    }
  }

  if (signal.aborted) return { kind: "cancelled", savedCount: 0 };
  if (effect === "consistency") {
    try {
      for (const scene of scenes) {
        if (await isBodyChanged(scene)) {
          return {
            kind: "failed",
            savedCount: 0,
            summary: "本文が変わりました",
          };
        }
      }
    } catch (error) {
      return { kind: "failed", savedCount: 0, summary: errorText(error) };
    }
  }
  const outcomes: Array<Outcome<T> | undefined> = Array(scenes.length);
  const failures: string[] = [];
  const attempted = scenes.filter((scene) => scene.text.trim()).length;
  let nextIndex = 0;
  let nextSave = 0;
  let saving = false;
  let savedCount = 0;
  let cancelled = false;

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
          await save(effect, scenes[index]!, outcome.response);
          savedCount += 1;
        } catch (error) {
          cancelled ||= signal.aborted;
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
        outcomes[index] = {
          response: await send(effect, scene, accepted ?? (() => {})),
        };
      } catch (error) {
        outcomes[index] = { error };
      }
      cancelled ||= signal.aborted;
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
  if (
    cancelled ||
    (signal.aborted && (!allOutcomesPresent || failures.length > 0))
  )
    return { kind: "cancelled", savedCount };
  if (failures.length === 0 && allOutcomesPresent)
    return { kind: "done", savedCount };
  const firstError = failures[0] ?? "中断されました";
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

export async function runKouetsuConsistencyIntra<T>(
  input: Input<T>,
): Promise<KouetsuConsistencyIntraResult> {
  if (input.mode === "single") {
    const [consistency, intra] = await Promise.all([
      runEffect("consistency", input),
      runEffect("intra_scene", input),
    ]);
    return { consistency, intra };
  }

  let markAccepted!: () => void;
  const acceptance = new Promise<void>((resolve) => {
    markAccepted = resolve;
  });
  const consistencyRun = runEffect("consistency", input, markAccepted);
  const accepted = await Promise.race([
    acceptance.then(() => true),
    consistencyRun.then(
      (consistency) =>
        consistency.kind === "done" &&
        !input.scenes.some((scene) => scene.text.trim()),
    ),
  ]);
  // 既存の経路と同じ
  const intraRun =
    accepted
      ? runEffect("intra_scene", input)
      : Promise.resolve<KouetsuConsistencyOutcome>({
          kind: "skipped",
          savedCount: 0,
        });
  const [consistency, intra] = await Promise.all([consistencyRun, intraRun]);
  return { consistency, intra };
}
