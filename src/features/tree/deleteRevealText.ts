/**
 * 削除の確認に足す「開示場面の件数」の行（起動時に読まれる小さな module）。
 * 数え上げ本体は遅延の deleteRevealCount.ts にある。
 */
import { useTreeStore } from "./treeStore";

export type RevealCount =
  | { readonly kind: "count"; readonly count: number }
  | { readonly kind: "unknown" };

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 件数の行の文言。件数 0 と未指定は行を出さない。読めない時は件数なしの文。 */
export function revealNotice(
  reveal: RevealCount | null | undefined,
  t: Translate,
): string | null {
  if (!reveal) return null;
  if (reveal.kind === "unknown") return t("scenes.deleteRevealUnknown");
  if (reveal.count > 0) {
    return t("scenes.deleteRevealCount", { count: reveal.count });
  }
  return null;
}

/** 確認を開く前に数えた結果と、数えた時の作品。 */
export interface CountedForConfirm {
  readonly projectId: string;
  readonly reveal: RevealCount;
}

/**
 * 確認を開く前に件数を数える（遅延の chunk を読む）。読み込みの失敗は unknown。
 * 数えている間に作品が変わったら null（古い結果で確認を開かない）。
 */
export function countBeforeConfirm(
  ids: readonly string[],
): Promise<CountedForConfirm | null> {
  const startProjectId = useTreeStore.getState().projectId;
  return import("./deleteRevealCount")
    .then((m) => m.countRevealEvents(startProjectId, ids))
    .catch((): RevealCount => ({ kind: "unknown" }))
    .then((reveal) =>
      reveal !== null && useTreeStore.getState().projectId === startProjectId
        ? { projectId: startProjectId, reveal }
        : null,
    );
}
