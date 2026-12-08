/**
 * 競合の帯で「保持」を選んだ時に打っていなかった面の、「表示の本文が古い」の印。印がある間は
 * その面の本文を書かない（書くと、見ていない外の本文を上書きする）。React に依存しない。
 * `part` は保存する部分で、どの種類で使うかも呼び手が決める。
 */
const marks = new Set<string>();

const markKey = (documentStateKey: string, instance: string, part: string) =>
  JSON.stringify([documentStateKey, instance, part]);

export function markStaleBody(
  documentStateKey: string,
  instance: string,
  part: string,
) {
  marks.add(markKey(documentStateKey, instance, part));
}

export function hasStaleBodyMark(
  documentStateKey: string,
  instance: string,
  part: string,
) {
  return marks.has(markKey(documentStateKey, instance, part));
}

export function clearStaleBodyMark(
  documentStateKey: string,
  instance: string,
  part: string,
) {
  marks.delete(markKey(documentStateKey, instance, part));
}
