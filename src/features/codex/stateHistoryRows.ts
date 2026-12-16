import type {
  CodexStateHistoryItem,
  CodexStateHistoryPlacement,
  CodexStateValue,
} from "@/lib/codexStateHistory";

/**
 * 画面に出す行。生の内部 ID（変化の ID・場面の ID）を持たない。
 *
 * - `key` と `ordinal` は同じ値（並びの番号、1 始まり）。`key` は React の key に使う。
 *   頁をまたいで続き、先頭からの読み直しや削除の印の切替で番号は変わる（永続の番号ではない）。
 * - `attributeKey` は属性の内部キー。文言への対応（I3-2）が入るまで、画面の文字には使わない。
 * - 場面の名前は `toCodexStateHistorySceneRefs` の結果を使って I3-2 が引く。行には場面の ID を持たせない。
 * - I3-2 の画面の試験で、描画した文字列に生の ID（`change:`・`scene:` など）が出ないことを固定する。
 */
export type CodexStateHistoryRow =
  | {
      readonly kind: "change";
      readonly key: number;
      readonly ordinal: number;
      readonly version: number;
      readonly deleted: boolean;
      readonly attributeKey: string;
      readonly before: CodexStateValue;
      readonly after: CodexStateValue;
      readonly placement: CodexStateHistoryPlacement;
    }
  | {
      readonly kind: "unreadable";
      readonly key: number;
      /** 読めない変化は番号だけを出す（値も引用も返らない）。 */
      readonly ordinal: number;
    };

/** 場面名の引き当ての入力。行の番号と、その変化が指す場面の内部 ID。画面の文字には出さない。 */
export interface CodexStateHistorySceneRef {
  readonly ordinal: number;
  readonly sceneId: string;
}

/** 読めた一覧の項目を、画面に出す行へ直す。番号は頁をまたいで続く。 */
export function toCodexStateHistoryRows(
  items: readonly CodexStateHistoryItem[],
): CodexStateHistoryRow[] {
  return items.map((item, index): CodexStateHistoryRow => {
    const ordinal = index + 1;
    if (item.kind === "unreadable") {
      return { kind: "unreadable", key: ordinal, ordinal };
    }
    return {
      kind: "change",
      key: ordinal,
      ordinal,
      version: item.version,
      deleted: item.deleted,
      attributeKey: item.facetKey,
      before: item.before,
      after: item.after,
      placement: item.placement,
    };
  });
}

/** 場面名の引き当ての入力を作る。読めた変化だけが場面を持つ（読めない変化は対象外）。 */
export function toCodexStateHistorySceneRefs(
  items: readonly CodexStateHistoryItem[],
): CodexStateHistorySceneRef[] {
  return items.flatMap((item, index): CodexStateHistorySceneRef[] =>
    item.kind === "change"
      ? [{ ordinal: index + 1, sceneId: item.sceneId }]
      : [],
  );
}

/**
 * 属性の内部キーを、表示する名前の種類へ直す。名前の文字は i18n で持つ（`codex.stateHistory.facet.*`）。
 * 知らないキーは `other` にする。内部キーの文字は、どの場合も画面に出さない。
 */
export type StateHistoryFacetName = "role" | "age" | "goal" | "other";

export function stateHistoryFacetName(facetKey: string): StateHistoryFacetName {
  switch (facetKey) {
    case "role.current":
      return "role";
    case "identity.age":
      return "age";
    case "goal.active":
      return "goal";
    default:
      return "other";
  }
}
