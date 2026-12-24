/**
 * 項目の取り消し・やり直しの書込みは版を進めるので、前の段が覚えた版と食い違う。
 * 項目ごとに直前の再生の 1 件だけ、「どの版の中身を、どの版として書いたか」を持つ。
 * 段は後入れ先出しで再生されるので、1 件で足りる。外の書込みはここに入らないので、
 * 今までどおり競合する。つなぐのは更新の段と、AI の作成のやり直しの段だけで、削除の段は
 * つながない（版を進めない子の保存があり、つなぐと、子の内容を含む項目の削除の順が増える）。
 */
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { returnedWrittenVersionOf, writtenVersionOf } from "./writtenVersion";

const links = new Map<string, { logical: number; actual: number }>();

const keyOf = (projectId: string, entryId: string) =>
  JSON.stringify([projectId, entryId]);

// 削除と復元の後の同じ ID の行は版の数が重なりうる。一度でも削除を始めた項目は、
// この起動中は版の対応を使わない（削除の途中に終わる再生があっても結ばない）。
const removed = new Set<string>();

export function stopHistoryLinking(projectId: string, entryId: string): void {
  const key = keyOf(projectId, entryId);
  removed.add(key);
  links.delete(key);
}

// 履歴が空になった時（作品や保存先の切替、snapshot の復元）に、前の対応を捨てる。
// 後で別の種類の段が先に積まれても、別の保存先の版を引き継がない。
let watchingHistory = false;

function dropLinksWhenHistoryEmpties(): void {
  if (watchingHistory) return;
  watchingHistory = true;
  useGlobalHistoryStore.subscribe(({ past, future }) => {
    if (past.length === 0 && future.length === 0) links.clear();
  });
}

/**
 * 更新の段 1 つの版の持ち方。`previous` は書く前の一覧の行、`updated` は書込みの結果、
 * `patch` は書いた欄。
 */
export function historyStepVersions(
  projectId: string,
  entryId: string,
  previous: { version: number; contextMode?: string | null },
  updated: { version: number },
  patch: { contextMode?: string | null; tagsCache?: unknown },
) {
  const key = keyOf(projectId, entryId);
  dropLinksWhenHistoryEmpties();

  // つなぐのは、書込みが書く前の行の次の版を返した段だけ。タグの控えは、版を進めずに
  // 関連が変わるので、古い控えを書き戻さないようにつながない。
  let linkable =
    !("tagsCache" in patch) &&
    returnedWrittenVersionOf(updated) === previous.version + 1;
  const last = links.get(key);
  const before =
    last?.actual === previous.version ? last.logical : previous.version;
  // 「AI に隠す」を外す向きの再生は、版の対応を使わず、段が覚えた版だけで照合する。
  // 別の窓の削除と復元の後でも、隠した項目を黙って AI に見える状態へ戻さない。
  const changesMode = "contextMode" in patch;
  const wasHidden = previous.contextMode === "hidden";
  const hides = patch.contextMode === "hidden";
  const undoUnhides = changesMode && hides && !wasHidden;
  const redoUnhides = changesMode && wasHidden && !hides;
  const after = writtenVersionOf(updated);
  let undoVersion = after;
  let redoVersion: number | undefined;

  const baseFor = (logical: number, own: number) => {
    const link = removed.has(key) ? undefined : links.get(key);
    return linkable && link?.logical === logical ? link.actual : own;
  };
  const record = (logical: number, row: { version: number }) => {
    const written = returnedWrittenVersionOf(row);
    if (written === undefined) {
      // 読み直した版は外の変更を含みうる。以後この段はつながない。
      linkable = false;
      links.delete(key);
    } else if (linkable && !removed.has(key)) {
      links.set(key, { logical, actual: written });
    }
    return writtenVersionOf(row);
  };

  return {
    undoBase: () => (undoUnhides ? undoVersion : baseFor(after, undoVersion)),
    redoBase: () =>
      redoUnhides || redoVersion === undefined
        ? redoVersion
        : baseFor(before, redoVersion),
    undone: (row: { version: number }) => {
      redoVersion = record(before, row);
    },
    redone: (row: { version: number }) => {
      undoVersion = record(after, row);
    },
  };
}

/**
 * AI の更新の段の版。`before` は書く前の版、`after` は書いた版（どちらも書込みの応答の版）。
 * 取り消しは `after` の状態から `before` の状態へ、やり直しは `before` から `after` へ進める。
 * 状態の論理の版は書いた時の覚えで読み替える。基点は覚えが同じ状態を指す時だけ覚えの実の版で、
 * 合わない時は段の版をそのまま使う。再生が書いた版は、覚えの版と一つ違う時だけ、この項目の
 * 一件のリンクへ進める（呼び出し側が判定する）。
 */
export function aiUpdateReplayVersions(
  projectId: string,
  entryId: string,
  step: { before: number; after: number },
) {
  const key = keyOf(projectId, entryId);
  dropLinksWhenHistoryEmpties();
  const logicalOf = (actual: number) => {
    const link = links.get(key);
    return link && link.actual === actual ? link.logical : actual;
  };
  const beforeLogical = logicalOf(step.before);
  const afterLogical = logicalOf(step.after);
  return {
    before(direction: "undo" | "redo"): number | undefined {
      if (removed.has(key)) return undefined;
      const from = direction === "undo" ? afterLogical : beforeLogical;
      const actual = direction === "undo" ? step.after : step.before;
      const link = links.get(key);
      return link && link.logical === from ? link.actual : actual;
    },
    settle(direction: "undo" | "redo", written: number): void {
      if (removed.has(key)) return;
      links.set(key, {
        logical: direction === "undo" ? beforeLogical : afterLogical,
        actual: written,
      });
    },
  };
}

/**
 * AI の作成の段の版。作成の取り消しは行を消すだけで版を書かず、やり直しは行を入れ直して
 * 新しい版を書く。`created` は作成が書いた版。やり直しの基点は、覚えが作成の状態を指す時だけ
 * 覚えの実の版で、合わない時は作成の版をそのまま使う。やり直しが書いた版は、覚えの版と一つ
 * 違う時だけ、この項目の一件のリンクへ進める（呼び出し側が判定する）。
 */
export function aiCreateReplayVersions(
  projectId: string,
  entryId: string,
  created: number,
) {
  const key = keyOf(projectId, entryId);
  dropLinksWhenHistoryEmpties();
  const link0 = links.get(key);
  const createdLogical =
    link0 && link0.actual === created ? link0.logical : created;
  return {
    before(direction: "undo" | "redo"): number | undefined {
      if (direction === "undo" || removed.has(key)) return undefined;
      const link = links.get(key);
      return link && link.logical === createdLogical ? link.actual : created;
    },
    settle(direction: "undo" | "redo", written: number): void {
      if (direction === "undo" || removed.has(key)) return;
      links.set(key, { logical: createdLogical, actual: written });
    },
  };
}
