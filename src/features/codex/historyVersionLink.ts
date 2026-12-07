/**
 * 項目の取り消し・やり直しの書込みは版を進めるので、前の段が覚えた版と食い違う。
 * 項目ごとに直前の再生の 1 件だけ、「どの版の中身を、どの版として書いたか」を持つ。
 * 段は後入れ先出しで再生されるので、1 件で足りる。外の書込みはここに入らないので、
 * 今までどおり競合する。つなぐのは更新の段だけで、作成と削除の段はつながない
 * （版を進めない子の保存があり、つなぐと、その内容ごと項目が消える順が増える）。
 */
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { returnedWrittenVersionOf, writtenVersionOf } from "./writtenVersion";

const links = new Map<string, { logical: number; actual: number }>();

const keyOf = (projectId: string, entryId: string) =>
  JSON.stringify([projectId, entryId]);

/** 削除の後の同じ ID の行は版が戻りうるので、対応を捨てる。 */
export function dropHistoryLink(projectId: string, entryId: string): void {
  links.delete(keyOf(projectId, entryId));
}

/**
 * 更新の段 1 つの版の持ち方。`rowVersion` は書く前の一覧の行の版、`updated` は
 * 書込みの結果、`patch` は書いた欄。
 */
export function historyStepVersions(
  projectId: string,
  entryId: string,
  rowVersion: number,
  updated: { version: number },
  patch: object,
) {
  const key = keyOf(projectId, entryId);
  const { past, future } = useGlobalHistoryStore.getState();
  // 履歴が空（作品や保存先の切替の後など）なら、前の対応は使わない。
  if (past.length === 0 && future.length === 0) links.clear();

  // つなぐのは、書込みが書く前の行の次の版を返した段だけ。タグの控えは、版を進めずに
  // 関連が変わるので、古い控えを書き戻さないようにつながない。
  let linkable =
    !("tagsCache" in patch) &&
    returnedWrittenVersionOf(updated) === rowVersion + 1;
  const last = links.get(key);
  const before = last?.actual === rowVersion ? last.logical : rowVersion;
  const after = writtenVersionOf(updated);
  let undoVersion = after;
  let redoVersion: number | undefined;

  const baseFor = (logical: number, own: number) => {
    const link = links.get(key);
    return linkable && link?.logical === logical ? link.actual : own;
  };
  const record = (logical: number, row: { version: number }) => {
    const written = returnedWrittenVersionOf(row);
    if (written === undefined) {
      // 読み直した版は外の変更を含みうる。以後この段はつながない。
      linkable = false;
      links.delete(key);
    } else if (linkable) {
      links.set(key, { logical, actual: written });
    }
    return writtenVersionOf(row);
  };

  return {
    undoBase: () => baseFor(after, undoVersion),
    redoBase: () =>
      redoVersion === undefined ? undefined : baseFor(before, redoVersion),
    undone: (row: { version: number }) => {
      redoVersion = record(before, row);
    },
    redone: (row: { version: number }) => {
      undoVersion = record(after, row);
    },
  };
}
