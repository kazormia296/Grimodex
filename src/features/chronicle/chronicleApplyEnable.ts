import {
  canEnableNarrativeApply,
  getNarrativeRuntimePolicy,
  setNarrativeRuntimePolicy,
  type NativeNarrativeRuntimePolicy,
} from "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi";

/**
 * 「年表への取り込みを有効にする」の結果。`policy` は、画面の表示に使う読み直しの結果
 * （読めなければ null）。`cancelled` は、送る前に作業場や画面の組が変わったもので、何も送っていない。
 */
export type ChronicleApplyEnableResult =
  | { readonly kind: "cancelled" }
  | {
      readonly kind: "not-sent";
      readonly policy: NativeNarrativeRuntimePolicy | null;
    }
  | {
      readonly kind: "done";
      readonly policy: NativeNarrativeRuntimePolicy | null;
    }
  | {
      readonly kind: "stale";
      readonly policy: NativeNarrativeRuntimePolicy | null;
    }
  | {
      readonly kind: "failed";
      readonly policy: NativeNarrativeRuntimePolicy | null;
    };

/**
 * 最新の policy を読み、まだ review-only の時だけ、読んだ版を expectedVersion にして
 * runtimeMode を manual-apply に変える。ほかの 3 つの設定は読んだ値のまま送る。
 * `isCurrent` が偽になっていたら送らない。読めなかった時は、画面の `shown` を残す。
 */
export async function enableChronicleApply(
  isCurrent: () => boolean,
  shown: NativeNarrativeRuntimePolicy | null,
): Promise<ChronicleApplyEnableResult> {
  let latest: NativeNarrativeRuntimePolicy;
  try {
    latest = await getNarrativeRuntimePolicy();
  } catch {
    // 送る前の読み取りの失敗は、何も変わっていない。黙って消さず、失敗の文を出す。
    return isCurrent()
      ? { kind: "failed", policy: shown }
      : { kind: "cancelled" };
  }
  if (!isCurrent()) return { kind: "cancelled" };
  if (!canEnableNarrativeApply(latest)) {
    return { kind: "not-sent", policy: latest };
  }

  const expectedVersion = latest.version;
  const sent = await setNarrativeRuntimePolicy({
    expectedVersion,
    runtimeMode: "manual-apply",
    maintenanceEnabled: latest.maintenanceEnabled,
    genericImportEnabled: latest.genericImportEnabled,
    backgroundAiEnabled: latest.backgroundAiEnabled,
  }).catch(() => null);

  // 送った後は、成功・失敗のどちらでも読み直す。表示と、版違いの判定に使う。
  const reread = await getNarrativeRuntimePolicy().catch(() => null);
  if (
    sent !== null &&
    sent.runtimeMode === "manual-apply" &&
    typeof sent.version === "number"
  ) {
    return { kind: "done", policy: reread ?? sent };
  }
  // 失敗の文字列では判定しない。読み直した版が、送った版と違う時だけ版違い。
  const movedOn =
    reread !== null &&
    typeof reread.version === "number" &&
    reread.version !== expectedVersion;
  // 読み直せなかった時は、表示中の policy を null で上書きしない（ボタンを残して、もう一度できる）。
  return { kind: movedOn ? "stale" : "failed", policy: reread ?? shown };
}
