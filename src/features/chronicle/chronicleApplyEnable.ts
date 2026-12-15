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

/** 版（CAS の version）が数値に読めた policy だけを返す。壊れた応答（version が null）は null。 */
function readablePolicy(
  policy: NativeNarrativeRuntimePolicy | null,
): NativeNarrativeRuntimePolicy | null {
  return policy !== null && typeof policy.version === "number" ? policy : null;
}

/**
 * 最新の policy を読み、まだ review-only の時だけ、読んだ版を expectedVersion にして
 * runtimeMode を manual-apply に変える。ほかの 3 つの設定は読んだ値のまま送る。
 * `isCurrent` が偽になっていたら送らない。表示に使う policy は版が読めたものだけ。
 * 読めなければ、画面の `shown` を残す（壊れた既定値で上書きしない）。
 */
export async function enableChronicleApply(
  isCurrent: () => boolean,
  shown: NativeNarrativeRuntimePolicy | null,
): Promise<ChronicleApplyEnableResult> {
  // 送る前の読み取り。例外と壊れた応答（版が読めない）は、何も変わっていない失敗。
  const latest = await getNarrativeRuntimePolicy().catch(() => null);
  if (!isCurrent()) return { kind: "cancelled" };
  if (latest === null || typeof latest.version !== "number") {
    return { kind: "failed", policy: shown };
  }
  if (!canEnableNarrativeApply(latest)) {
    return { kind: "not-sent", policy: latest };
  }

  const expectedVersion = latest.version;
  // 送る直前にも、画面の組と作業場が今も同じかを確かめる。
  if (!isCurrent()) return { kind: "cancelled" };
  const sent = await setNarrativeRuntimePolicy({
    expectedVersion,
    runtimeMode: "manual-apply",
    maintenanceEnabled: latest.maintenanceEnabled,
    genericImportEnabled: latest.genericImportEnabled,
    backgroundAiEnabled: latest.backgroundAiEnabled,
  }).catch(() => null);

  // 送った後は、成功・失敗のどちらでも読み直す。表示と、版違いの判定に使う。
  const reread = await getNarrativeRuntimePolicy().catch(() => null);
  const sentReadable = readablePolicy(sent);
  const rereadReadable = readablePolicy(reread);

  // a. 送った応答が読めて manual-apply なら完了。表示は、読めた読み直しを優先する。
  if (sentReadable !== null && sentReadable.runtimeMode === "manual-apply") {
    return { kind: "done", policy: rereadReadable ?? sentReadable };
  }
  // b. 読み直しが読めて manual-apply なら完了（応答が読めなかった時、または送信が例外でも、今は有効）。
  if (
    rereadReadable !== null &&
    rereadReadable.runtimeMode === "manual-apply"
  ) {
    return { kind: "done", policy: rereadReadable };
  }
  // c. 送信の応答は返ったが、読めない（または manual-apply でない）。版違いにはしない（自分の送信で版が動いたため）。
  if (sent !== null) {
    return { kind: "failed", policy: rereadReadable ?? shown };
  }
  // d. 送信が例外。読み直した版が、送った版と違う時だけ版違い。それ以外は失敗。
  if (rereadReadable !== null && rereadReadable.version !== expectedVersion) {
    return { kind: "stale", policy: rereadReadable };
  }
  return { kind: "failed", policy: rereadReadable ?? shown };
}
