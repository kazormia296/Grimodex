import type { CodexMatchRow } from "./api";

export const NEW_ENTRY_BASE_NAME = "Untitled";

// Rust の str::trim が取り除く空白（Unicode の White_Space）。JS の trim とは U+0085 と U+FEFF が違う。
const RUST_WHITE_SPACE_AT_EDGES =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;

export function trimRustWhiteSpace(text: string): string {
  return text.replace(RUST_WHITE_SPACE_AT_EDGES, "");
}

// 点検と同じ規則: src-tauri/crates/grimodex-db/src/structure_health.rs:150 の normalize_surface（trim → 小文字 → NFC）。
export function normalizeEntrySurface(text: string): string {
  return trimRustWhiteSpace(text).toLowerCase().normalize("NFC");
}

export function readSurfaceArray(
  value: unknown,
): { readable: true; values: string[] } | { readable: false; values: [] } {
  if (value === null || value === undefined) {
    return { readable: true, values: [] };
  }
  if (typeof value !== "string") return { readable: false, values: [] };
  if (trimRustWhiteSpace(value) === "") return { readable: true, values: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { readable: false, values: [] };
  }

  if (
    !Array.isArray(parsed) ||
    !parsed.every((item) => typeof item === "string")
  ) {
    return { readable: false, values: [] };
  }
  return { readable: true, values: parsed };
}

// 点検と同じ規則: src-tauri/crates/grimodex-db/src/structure_health.rs:271 の collect_entry_surfaces（規則が変わったら試験と合わせる）
export function collectTakenSurfaces(
  rows: readonly CodexMatchRow[],
): Set<string> {
  const taken = new Set<string>();

  for (const row of rows) {
    const aliases = readSurfaceArray(row.aliases);
    const excludedAliases = readSurfaceArray(row.excludedAliases);
    if (aliases.readable && excludedAliases.readable) {
      const excluded = new Set(
        excludedAliases.values
          .map(normalizeEntrySurface)
          .filter((surface) => surface !== ""),
      );
      for (const alias of aliases.values) {
        const normalizedAlias = normalizeEntrySurface(alias);
        if (normalizedAlias && !excluded.has(normalizedAlias)) {
          taken.add(normalizedAlias);
        }
      }
    }

    // 除外は別名だけに効く。名前は空でなければ、除外に関係なく必ず数える。
    if (typeof row.name === "string") {
      const normalizedName = normalizeEntrySurface(row.name);
      if (normalizedName) taken.add(normalizedName);
    }
  }

  return taken;
}

export function pickUntitledName(taken: ReadonlySet<string>): string {
  let suffix = 1;
  while (true) {
    const candidate =
      suffix === 1 ? NEW_ENTRY_BASE_NAME : `${NEW_ENTRY_BASE_NAME} ${suffix}`;
    if (!taken.has(normalizeEntrySurface(candidate))) return candidate;
    suffix += 1;
  }
}
