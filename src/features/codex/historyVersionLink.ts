/**
 * 項目の取り消し・やり直しの書込みは版を進めるので、前の段が覚えた版と食い違う。
 * 項目ごとに直前の再生の 1 件だけ、「どの版の中身を、どの版として書いたか」を持つ。
 * 段は後入れ先出しで再生されるので、1 件で足りる。外の書込みはここに入らないので、
 * 今までどおり競合する。つなぐのは更新の段だけで、作成と削除の段はつながない
 * （版を進めない子の保存があり、つなぐと、その内容ごと項目が消える順が増える）。
 */
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

const links = new Map<string, { logical: number; actual: number }>();

const keyOf = (projectId: string, entryId: string) =>
  JSON.stringify([projectId, entryId]);

/**
 * 新しい更新の段の「書く前の版」。書込みが書く前の行の次の版を返した時だけ、照合した
 * 版が分かるので返す。直前の再生が書いた行なら、元の版で返す。
 */
export function priorHistoryVersion(
  projectId: string,
  entryId: string,
  rowVersion: number,
  writtenVersion: number | undefined,
): number | undefined {
  const { past, future } = useGlobalHistoryStore.getState();
  // 履歴が空（作品や保存先の切替の後など）なら、前の対応は使わない。
  if (past.length === 0 && future.length === 0) links.clear();
  if (writtenVersion !== rowVersion + 1) return undefined;
  const link = links.get(keyOf(projectId, entryId));
  return link?.actual === rowVersion ? link.logical : rowVersion;
}

/** 段が覚えた版と同じ中身を持つ、今の版。対応が無ければ `fallback`。 */
export function historyBaseVersion(
  projectId: string,
  entryId: string,
  logical: number,
  fallback: number,
): number {
  const link = links.get(keyOf(projectId, entryId));
  return link?.logical === logical ? link.actual : fallback;
}

/** 再生が書いた版を結ぶ。書込みが版を返さなければ結ばない。 */
export function linkHistoryVersion(
  projectId: string,
  entryId: string,
  logical: number,
  writtenVersion: number | undefined,
): void {
  if (writtenVersion === undefined) return;
  links.set(keyOf(projectId, entryId), { logical, actual: writtenVersion });
}
