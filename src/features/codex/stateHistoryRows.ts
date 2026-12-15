import type {
  CodexStateHistoryItem,
  CodexStateHistoryPlacement,
  CodexStateValue,
} from "@/lib/codexStateHistory";

/**
 * 画面に出す行（表示用の形）。生の内部 ID（変化・場面）は、文字として出す欄に入れない。
 * `key` と `sceneRef` は内部の照合だけに使う（React の key、場面名の引き当て）。
 */
export type CodexStateHistoryRow =
  | {
      readonly kind: "change";
      /** React の key。画面の文字には出さない。 */
      readonly key: string;
      /** 番号：一覧の並びの順（1 始まり）。永続の番号ではない（統合へ確認する点）。 */
      readonly ordinal: number;
      readonly version: number;
      readonly deleted: boolean;
      /** 属性の内部キー。文言への対応は I3-2。 */
      readonly attributeKey: string;
      readonly before: CodexStateValue;
      readonly after: CodexStateValue;
      readonly placement: CodexStateHistoryPlacement;
      /** 場面の引き当てだけに使う。画面の文字には出さない（場面名は I3-2 で引く）。 */
      readonly sceneRef: string;
    }
  | {
      readonly kind: "unreadable";
      readonly key: string;
      /** 読めない変化は番号だけを出す（値も引用も返らない）。 */
      readonly ordinal: number;
    };

/** 読めた一覧の項目を、画面に出す行へ直す。番号は頁をまたいで続く。 */
export function toCodexStateHistoryRows(
  items: readonly CodexStateHistoryItem[],
): CodexStateHistoryRow[] {
  return items.map((item, index): CodexStateHistoryRow => {
    const ordinal = index + 1;
    if (item.kind === "unreadable") {
      return { kind: "unreadable", key: item.changeId, ordinal };
    }
    return {
      kind: "change",
      key: item.changeId,
      ordinal,
      version: item.version,
      deleted: item.deleted,
      attributeKey: item.facetKey,
      before: item.before,
      after: item.after,
      placement: item.placement,
      sceneRef: item.sceneId,
    };
  });
}
