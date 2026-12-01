/**
 * 構造抽出の提案の版を足す操作（承認、名前や結び先の直し、関係の直し）は、解析の時の本文と
 * Codex が今も同じかを Native が照合して拒む（`validate_envelope_source_tokens`）。場面が削除
 * されていると `NEX_SOURCE_MISSING` になる。
 *
 * その拒否を、直し方の分かる文に差し替えるための判定。照合そのものは変えない。
 */
const SOURCE_STALE_CODES = [
  "NEX_READ_SET_STALE:",
  "NEX_SOURCE_MISSING:",
] as const;

export function isCodexStructureSourceStale(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return SOURCE_STALE_CODES.some((code) => message.includes(code));
}
