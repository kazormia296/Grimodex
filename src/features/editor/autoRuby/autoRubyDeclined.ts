/**
 * 「かなの別名をふりがなに使わない」と答えた、項目と表記の控え（作品ごとの設定）。
 * 値は [項目の id, 表記] の JSON 配列。壊れた値は、まだ答えていないものとして扱う。
 */
export const AUTO_RUBY_DECLINED_SETTING_KEY = "editor.autoRubyDeclinedReadings";

type Declined = [entryId: string, surface: string];

function parseDeclined(raw: string): Declined[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter(
          (row): row is Declined =>
            Array.isArray(row) &&
            row.length === 2 &&
            row.every((value) => typeof value === "string"),
        )
      : [];
  } catch {
    return [];
  }
}

export function isReadingDeclined(
  raw: string,
  entryId: string,
  surface: string,
): boolean {
  return parseDeclined(raw).some(
    ([id, name]) => id === entryId && name === surface,
  );
}

/** 答えを足した値。もう無い項目の控えは、ここで捨てる。 */
export function withDeclinedReading(
  raw: string,
  entryId: string,
  surface: string,
  knownIds: ReadonlySet<string>,
): string {
  const rest = parseDeclined(raw).filter(
    ([id, name]) => knownIds.has(id) && !(id === entryId && name === surface),
  );
  return JSON.stringify([...rest, [entryId, surface]]);
}
