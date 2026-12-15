/** 離脱イベントを通さない終了でも必要な、窓の外に効く後始末。 */
type Prepare = (
  signal: AbortSignal,
) => (() => boolean) | Promise<() => boolean>;
const preparations = new Set<Prepare>();
let revision = 0;

export function registerDiscardPreparation(prepare: Prepare): () => void {
  preparations.add(prepare);
  revision++;
  return () => {
    if (preparations.delete(prepare)) revision++;
  };
}

export async function prepareDiscard(
  signal: AbortSignal,
): Promise<() => boolean> {
  const registered = revision;
  const checks = await Promise.all(
    [...preparations].map((prepare) => prepare(signal)),
  );
  return () =>
    !signal.aborted &&
    registered === revision &&
    checks.every((check) => check());
}
