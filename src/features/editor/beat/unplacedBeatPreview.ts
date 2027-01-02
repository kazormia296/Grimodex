import { beatRubyBase } from "./listPlacedBeats";
import { clipPreview } from "./placedBeatPreview";

const MAX_BEATS = 8;

type UnplacedBeatLike = {
  id?: string;
  content: { type?: string; text?: string; attrs?: Record<string, unknown> }[];
};

/**
 * Unplaced beats の配列から先頭 MAX_BEATS 件 × 60 文字の
 * プレビューを JSON 配列文字列として返す。
 * tree_nodes.unplaced_beat_preview カラムに保存し、Grid カードで bullet 表示する。
 *
 * フォーマット: '["line1","line2","line3"]'
 * バックエンドは値を opaque TEXT として保存するだけで中身を解釈しない。
 */
export function extractUnplacedBeatPreview(beats: UnplacedBeatLike[]): string {
  return buildUnplacedBeatPreview(beats).unplacedBeatPreview ?? "[]";
}

// 番号のない旧データも位置は詰めず、該当する行だけ空の番号にする。
export function buildUnplacedBeatPreview(beats: UnplacedBeatLike[]) {
  const rows = (beats ?? []).filter(
    (beat) => beat != null && typeof beat === "object",
  );
  const counts = new Map<string, number>();
  for (const beat of rows) {
    if (beat.id) counts.set(beat.id, (counts.get(beat.id) ?? 0) + 1);
  }
  const items: string[] = [];
  const unplacedBeatIds: string[] = [];
  for (const beat of rows) {
    if (items.length >= MAX_BEATS) break;
    if (!Array.isArray(beat.content)) continue;
    const raw = beat.content
      .map((n) =>
        n?.type === "ruby" ? beatRubyBase(n.attrs) : (n?.text ?? ""),
      )
      .join("")
      .trim();
    if (!raw) continue;
    // Normalize whitespace (newlines, tabs → single space)
    const normalized = raw.replace(/[\n\r\t]+/g, " ").trim();
    items.push(clipPreview(normalized));
    const id = typeof beat.id === "string" ? beat.id : "";
    unplacedBeatIds.push(counts.get(id) === 1 ? id : "");
  }
  return {
    unplacedBeatPreview: items.length ? JSON.stringify(items) : null,
    unplacedBeatIds,
  };
}
