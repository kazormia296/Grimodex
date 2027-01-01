import { normalizeForeshadowRow } from "./normalizeForeshadowRow";
import type { ForeshadowRow } from "./types";

type AuthoritativeForeshadowRowsSink = (
  rows: readonly ForeshadowRow[],
  setupsMoved: boolean,
) => void;

let authoritativeForeshadowRowsSink: AuthoritativeForeshadowRowsSink | null =
  null;

/**
 * Registers the currently loaded Foreshadow store as the projection sink.
 * Re-registration intentionally replaces the previous sink for HMR/module reloads.
 */
export function setAuthoritativeForeshadowRowsSink(
  sink: AuthoritativeForeshadowRowsSink,
): void {
  authoritativeForeshadowRowsSink = sink;
}

/**
 * Publish native-authoritative root rows without importing the Foreshadow store.
 * `setupsMoved`: a body write may have moved or orphaned their setups, so the
 * setup lists on screen are read again.
 */
export function publishAuthoritativeForeshadowRows(
  rows: readonly ForeshadowRow[],
  setupsMoved = false,
): void {
  if (rows.length === 0) return;
  authoritativeForeshadowRowsSink?.(rows, setupsMoved);
}

/** 本文を書き換えた native の返り値から、印と一緒に動いた伏線を反映する。 */
export function publishForeshadowsMovedWithBody(result: unknown): void {
  const rows = (result as { foreshadowRows?: unknown } | null)?.foreshadowRows;
  if (Array.isArray(rows))
    publishAuthoritativeForeshadowRows(rows.map(normalizeForeshadowRow), true);
}
