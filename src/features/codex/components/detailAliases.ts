import {
  type parseReadingColumn,
  reconcileReadingKeys,
  serializeReadings,
  surfacesForEntry,
} from "../reading";

/** SQL の NULL は未設定。配列として読めない列は空配列と区別する。 */
function aliasValues(raw: string | null | undefined): unknown[] | null {
  if (raw == null) return [];
  try {
    const values: unknown = JSON.parse(raw);
    return Array.isArray(values) ? values : null;
  } catch {
    return null;
  }
}

export function displayAliases(values: unknown[]): string[] {
  return values.map((value) =>
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

export function detailAliases(raw: string | null | undefined) {
  const values = aliasValues(raw);
  return { values, labels: displayAliases(values ?? []) };
}

export function renamedReadings(
  column: ReturnType<typeof parseReadingColumn>,
  oldName: string,
  name: string,
  aliases: string[] | null,
): string | undefined {
  if (!column) return;
  const { original, readings } = column;
  if (aliases === null) {
    // 別名の一覧が不明な時は孤児を判定できない。ほかのキーは正規化もせず残す。
    const old = oldName.trim();
    if (old === name || !Object.hasOwn(readings, old)) return;
    const { [old]: previous, ...others } = original;
    return JSON.stringify(
      Object.hasOwn(others, name) ? others : { ...others, [name]: previous },
    );
  }
  const next = reconcileReadingKeys(
    readings,
    surfacesForEntry(oldName, aliases),
    surfacesForEntry(name, aliases),
  );
  const serialized = serializeReadings(next);
  return serialized === serializeReadings(readings) ? undefined : serialized;
}
