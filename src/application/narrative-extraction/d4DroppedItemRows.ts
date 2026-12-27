import type { D4PlotPayloadResult } from "./d4PlotReviewPayload";

type DroppedItems = Extract<
  D4PlotPayloadResult,
  { readonly ok: true }
>["drops"];

/**
 * 画面で出す行。文そのものは持たず、i18n の鍵を持つ。
 * 文は表示する時に、その時の言語で `t(key)` して出す（言語を指定して先に引くと、
 * 英語の辞書が読み込まれていない時に日本語へ戻るため）。
 */
export interface DroppedItemRow {
  readonly sceneName: string | null;
  readonly sceneUnavailableKey: string | null;
  readonly reasonKey: string;
  readonly beforeCount?: number;
  readonly afterCount?: number;
}

const KEY_PREFIX = "plotThread.reviewExtract.dropped";

/**
 * 上流の理由を、画面の鍵へ写す。
 * 「同じ場面の参照を 1 つにまとめた」は duplicate-marker だけ。
 * empty-refs と create-new-existing-marker には、確認済みの専用の文が無いため、
 * 既存の「理由を確かめられませんでした」へ写す（専用の文が要るかは利用者に伺う）。
 */
export function droppedReasonKey(
  reason: DroppedItems[number]["reason"],
): string {
  switch (reason) {
    case "duplicate-marker":
      return `${KEY_PREFIX}.duplicateMarker`;
    case "empty-refs":
    case "create-new-existing-marker":
      return `${KEY_PREFIX}.unknownReason`;
    default: {
      const unhandled: never = reason;
      throw new Error(`unhandled D4 drop reason: ${String(unhandled)}`);
    }
  }
}

export function buildDroppedItemRows(
  drops: DroppedItems,
  sceneNameOf: (documentRef: string) => string | null,
): DroppedItemRow[] {
  return drops.map((drop) => {
    const sceneName = sceneNameOf(drop.documentRef);
    return {
      sceneName,
      sceneUnavailableKey:
        sceneName === null ? `${KEY_PREFIX}.sceneUnavailable` : null,
      reasonKey: droppedReasonKey(drop.reason),
      ...(drop.beforeCount !== undefined && { beforeCount: drop.beforeCount }),
      ...(drop.afterCount !== undefined && { afterCount: drop.afterCount }),
    };
  });
}
