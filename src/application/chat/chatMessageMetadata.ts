/** 保存済みの metadata（JSON のオブジェクト）を読む。読めなければ空。 */
export function parseMetadataRecord(
  raw: string | null | undefined,
): Record<string, unknown> {
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 再開の途中の印（resuming）。chatAgentResumeBatch と ChatMessage が同じ判定で読む。 */
export function isResuming(metadata: { readonly resuming?: unknown }): boolean {
  return metadata.resuming === true || metadata.resuming === 1;
}
