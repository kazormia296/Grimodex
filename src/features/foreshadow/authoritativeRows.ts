import type { persistSceneBody } from "@/features/editor/persistSceneBody";
import { normalizeForeshadowRow } from "./normalizeForeshadowRow";
import type { ForeshadowRow } from "./types";

// 保存側はチャットの操作から伏線ストアを参照する。逆にストアから保存側を
// 読み込まず、起動時に通常の書き手をここに登録する。
let bodyWriter: typeof persistSceneBody | undefined;

export function setForeshadowBodyWriter(writer: typeof persistSceneBody) {
  bodyWriter = writer;
}

export function getForeshadowBodyWriter() {
  if (!bodyWriter) throw new Error("伏線の本文の書き手が未登録です");
  return bodyWriter;
}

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
