// 場面ごとの「アプリが前に取り込んだか書いた、ディスクの内容」。メモリだけに持つ。
// 再走査は、この内容のままの file の DB を書き換えない（書き戻し待ちは DB が先）。
const baselines = new Map<string, string[]>();
// 走査を始めた後に置き換えた直前の内容。走査の読みが古いことを見分ける。
const replaced = new Map<string, string>();
const keyOf = (nodeId: string, sourceUri: string) => `${nodeId}\n${sourceUri}`;
const lf = (content: string) => content.replace(/\r\n/g, "\n");

/** pending は書き込みの直前。終わるまで、前の内容もこれから書く内容も既知。 */
export function rememberDiskContent(
  nodeId: string,
  sourceUri: string,
  content: string,
  pending = false,
): void {
  const key = keyOf(nodeId, sourceUri);
  const next = lf(content);
  const previous = baselines.get(key) ?? [];
  if (!pending && previous.length > 0 && previous[0] !== next) {
    replaced.set(key, previous[0]);
  }
  baselines.set(key, pending ? [...previous, next] : [next]);
}

/** 書き戻しの照合には走査用の古い読みを含めない。 */
export function isCurrentDiskContent(
  nodeId: string,
  uri: string,
  content: string,
): boolean {
  return baselines.get(keyOf(nodeId, uri))?.includes(lf(content)) ?? false;
}

/** 手元を残すときに確認した内容を、次の書込みで置き換える先頭に置く。 */
export function acceptDiskContent(
  nodeId: string,
  uri: string,
  content: string,
): void {
  const key = keyOf(nodeId, uri);
  baselines.set(key, [lf(content), ...(baselines.get(key) ?? [])]);
}

export function moveDiskContent(
  nodeId: string,
  fromUri: string,
  toUri: string,
): void {
  const from = keyOf(nodeId, fromUri);
  const current = baselines.get(from);
  if (!current) return;
  baselines.delete(from);
  baselines.set(keyOf(nodeId, toUri), current);
}

export function isKnownDiskContent(
  nodeId: string,
  sourceUri: string,
  content: string,
): boolean {
  const key = keyOf(nodeId, sourceUri);
  const text = lf(content);
  return (
    replaced.get(key) === text || (baselines.get(key)?.includes(text) ?? false)
  );
}

/** この起動の中で、場面の file の内容を読んだか書いたか。 */
export const hasDiskContent = (nodeId: string, sourceUri: string): boolean =>
  baselines.has(keyOf(nodeId, sourceUri));

/** 走査の直前に呼ぶ。 */
export const beginDiskScan = (): void => replaced.clear();

/** project を開き直す時に捨てる（DB が差し替わっていることがある）。 */
export function forgetDiskContents(): void {
  baselines.clear();
  replaced.clear();
}
