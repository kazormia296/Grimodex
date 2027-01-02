/**
 * 受け取るか、止めるか、何を片付けるかの判定（ADR 017 §5）。
 *
 * 時計・端末名・通し番号・ファイル名は使わない。続きかどうかは、認証が済んだ見出しの
 * 祖先の ID だけで決める。確かめられない時は、作者に選んでもらう側に倒す。
 */
import {
  MAX_ANCESTORS,
  type SyncHeader,
  type SyncHeaderResult,
} from "./syncFormat.js";

/** 置き場の 1 ファイルと、その見出しを読んだ結果。`name` は置き場の中の名前。 */
export interface StoredCopy {
  name: string;
  result: SyncHeaderResult;
}

/** 端末が最後に送った、または受け取った写し。 */
export type SyncBase = Pick<
  SyncHeader,
  "snapshotId" | "ancestorIds" | "sequence"
>;

export interface HeadCopy {
  header: SyncHeader;
  /** 同じ写しのファイル。クラウドの同期アプリが複製すると 2 つ以上になる。 */
  names: string[];
}

export type SyncVerdict =
  /** アプリの更新を案内する。 */
  | { kind: "update-required" }
  | { kind: "passphrase-required"; names: string[] }
  /** `lost` は、前に送受信した写しが置き場から消えていることを示す。 */
  | { kind: "empty"; lost: boolean }
  | { kind: "up-to-date" }
  /** 置き場が古い状態に戻っている。受け取らない。 */
  | { kind: "rolled-back" }
  /** 受け取るかを尋ねる。 */
  | { kind: "incoming"; head: HeadCopy }
  /** 残す側を選んでもらう。`heads` は、この端末がまだ持っていない先端。 */
  | {
      kind: "choose";
      reason: "both-written" | "branched" | "unrelated";
      heads: HeadCopy[];
    };

export interface SyncAssessment {
  verdict: SyncVerdict;
  /** 送ってはいけない。「今は決めない」の間の停止は、呼び出し側が別に持つ。 */
  blocksSending: boolean;
  /** 無視して警告する、壊れた写しや認証が合わない写し。 */
  rejectedNames: string[];
  /** 前に見た最新の写しのうち、置き場にも、その続きにも見当たらない物。 */
  missingSeenIds: string[];
}

interface Graph {
  copies: HeadCopy[];
  /** 置き場にある写しの ID ごとの、分かっている祖先の全部。 */
  ancestors: Map<string, Set<string>>;
  /** 同じ ID で見出しが違う写しがある。 */
  ambiguous: boolean;
}

function buildGraph(stored: readonly StoredCopy[]): Graph {
  const byId = new Map<string, { copy: HeadCopy; prefix: Buffer }>();
  const copies: HeadCopy[] = [];
  let ambiguous = false;
  for (const { name, result } of stored) {
    if (result.status !== "readable") continue;
    const { header, prefix } = result.sealed;
    const known = byId.get(header.snapshotId);
    if (known?.prefix.equals(prefix)) {
      known.copy.names.push(name);
      continue;
    }
    const copy = { header, names: [name] };
    copies.push(copy);
    if (known) ambiguous = true;
    else byId.set(header.snapshotId, { copy, prefix });
  }
  // 見出しの祖先は 512 件で切れるので、置き場に残る祖先の見出しからも足す。
  const ancestors = new Map<string, Set<string>>();
  for (const id of byId.keys()) {
    const found = new Set<string>();
    const queue = [id];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      for (const ancestor of byId.get(next)?.copy.header.ancestorIds ?? []) {
        if (found.has(ancestor)) continue;
        found.add(ancestor);
        queue.push(ancestor);
      }
    }
    ancestors.set(id, found);
  }
  return { copies, ancestors, ambiguous };
}

function judge(
  graph: Graph,
  base: SyncBase | null,
  settled: readonly SyncBase[],
  written: boolean,
): SyncVerdict {
  const { copies, ancestors } = graph;
  if (copies.length === 0) return { kind: "empty", lost: base !== null };
  const has = (copy: HeadCopy, id: string) =>
    ancestors.get(copy.header.snapshotId)?.has(id) === true;
  const heads = copies.filter(({ header }) =>
    copies.every((other) => !has(other, header.snapshotId)),
  );
  // 互いが祖先だと主張する写しには先端がない。全部を見せて選んでもらう。
  if (graph.ambiguous || heads.length === 0)
    return { kind: "choose", reason: "unrelated", heads: copies };

  const held = base ? [base, ...settled] : settled;
  const isHeld = ({ header }: HeadCopy) =>
    held.some(({ snapshotId }) => snapshotId === header.snapshotId);
  const isPast = ({ header }: HeadCopy) =>
    held.some(({ ancestorIds }) => ancestorIds.includes(header.snapshotId));
  const fresh = heads.filter((head) => !isHeld(head) && !isPast(head));
  const [head] = fresh;
  if (!head) return { kind: heads.some(isHeld) ? "up-to-date" : "rolled-back" };
  if (heads.length > 1)
    return { kind: "choose", reason: "branched", heads: fresh };
  if (!base || !held.every(({ snapshotId }) => has(head, snapshotId)))
    return { kind: "choose", reason: "unrelated", heads: fresh };
  return written
    ? { kind: "choose", reason: "both-written", heads: fresh }
    : { kind: "incoming", head };
}

export function assessStorage(input: {
  stored: readonly StoredCopy[];
  base: SyncBase | null;
  /**
   * 作者が選び終え、次に送る写しの親にする先端。送るまでの間、同じ先端をもう一度
   * 尋ねないために渡す。これがある間は、書いていなくても次の写しを送る。
   */
  settled?: readonly SyncBase[];
  /** 前回から書いたか。計算に失敗した時は true を渡す。 */
  written: boolean;
  seenHeadIds?: readonly string[];
  /** 作者が無視すると選んだ、別の合言葉の写しの名前。 */
  ignoredNames?: ReadonlySet<string>;
}): SyncAssessment {
  const { stored, base, settled = [], written, ignoredNames } = input;
  const graph = buildGraph(stored);
  const known = new Set<string>();
  for (const held of base ? [base, ...settled] : settled) {
    known.add(held.snapshotId);
    for (const ancestor of held.ancestorIds) known.add(ancestor);
  }
  for (const [id, ancestors] of graph.ancestors) {
    known.add(id);
    for (const ancestor of ancestors) known.add(ancestor);
  }
  const named = (status: SyncHeaderResult["status"]) =>
    stored
      .filter(({ result }) => result.status === status)
      .map(({ name }) => name);
  const locked = named("other-passphrase").filter(
    (name) => !ignoredNames?.has(name),
  );

  let verdict: SyncVerdict;
  if (named("newer").length > 0) verdict = { kind: "update-required" };
  else if (locked.length > 0)
    verdict = { kind: "passphrase-required", names: locked };
  else verdict = judge(graph, base, settled, written);
  return {
    verdict,
    blocksSending:
      verdict.kind === "update-required" ||
      verdict.kind === "passphrase-required",
    rejectedNames: named("rejected"),
    missingSeenIds: (input.seenHeadIds ?? []).filter((id) => !known.has(id)),
  };
}

/**
 * 次に送る写しの親と祖先。親が 2 つ以上の時は、片方の古い祖先でもう片方の新しい祖先が
 * 押し出されないように、新しい方から 1 件ずつ交互に取る。
 */
export function nextLineage(
  parents: readonly SyncBase[],
): Pick<SyncHeader, "parentIds" | "ancestorIds" | "sequence"> {
  const parentIds = [...new Set(parents.map((parent) => parent.snapshotId))];
  const ancestorIds = new Set(parentIds);
  const longest = Math.max(
    0,
    ...parents.map((parent) => parent.ancestorIds.length),
  );
  for (let index = 0; index < longest; index += 1) {
    for (const parent of parents) {
      const id = parent.ancestorIds[index];
      if (id !== undefined && ancestorIds.size < MAX_ANCESTORS)
        ancestorIds.add(id);
    }
  }
  return {
    parentIds,
    ancestorIds: [...ancestorIds],
    sequence: Math.max(0, ...parents.map((parent) => parent.sequence)) + 1,
  };
}

/**
 * 写しを置いた後に消してよいファイル。今置いた写しの祖先のうち、新しい 2 つを除いた
 * 物だけを返す。枝分かれした写し、読めない写し、別のワークスペースの写しは返さない。
 */
export function prunableNames(
  sent: SyncHeader,
  stored: readonly StoredCopy[],
): string[] {
  const { copies, ambiguous } = buildGraph(stored);
  if (ambiguous) return [];
  return sent.ancestorIds
    .map((id) =>
      copies
        .filter(({ header }) => header.snapshotId === id)
        .flatMap(({ names }) => names),
    )
    .filter((names) => names.length > 0)
    .slice(2)
    .flat();
}
