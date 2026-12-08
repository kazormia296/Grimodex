// 場面ごとの「アプリが前に取り込んだか書いた、ディスクの内容」。メモリだけに持つ。
// 再走査は、この内容のままの file の DB を書き換えない（書き戻し待ちは DB が先）。
const baselines = new Map<string, string[]>();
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
  const previous = pending ? (baselines.get(key) ?? []) : [];
  baselines.set(key, [...previous, lf(content)]);
}

export function isKnownDiskContent(
  nodeId: string,
  sourceUri: string,
  content: string,
): boolean {
  const known = baselines.get(keyOf(nodeId, sourceUri));
  return known?.includes(lf(content)) ?? false;
}

/** project を開き直す時に捨てる（DB が差し替わっていることがある）。 */
export const forgetDiskContents = (): void => baselines.clear();
