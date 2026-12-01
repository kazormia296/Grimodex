/**
 * 分割表示の同じ場面で「どちらの本文がどちらを含むか」を、本文の由来（回数表）で決める。
 *
 * 回数表は actor ごとの「本文を変えた回数」。actor は editor と読込みの世代ごとに作り、
 * 使い回さない。空の表は「読み込んだ版の DB の本文」。本文の内容は比べないので、
 * 相手の文を消した本文も「相手の本文を含む本文」と分かる。版が違えば比べない。
 * 相手の回数表を引き継ぐ時は undo の記録を空にする。受け手の undo・redo が戻せるのは自分の
 * 変更だけになるので、undo・redo も他の変更と同じに数える。
 *
 * 対象は kind が tree の文書だけ。他の文書では回数表を持たず、判定はすべて偽になる。
 */
import { encodeDocumentKey, type DocumentKey } from "./documentKey";

export type Lineage = Readonly<Record<string, number>>;

let nextActor = 0;
const newActor = (prefix: string) => `${prefix}#${(nextActor += 1)}`;

/** 「part の本文は whole に含まれる」。part の全 actor で part[k] <= whole[k]。 */
export function isLineageWithin(part: Lineage, whole: Lineage): boolean {
  return Object.entries(part).every(
    ([actor, count]) => count <= (whole[actor] ?? 0),
  );
}

/**
 * 相手の保存の通知で何をするか。
 * - "advance"：保存した本文が自分に含まれる。本文に触れず版を進める。
 * - "adopt"：自分の本文が保存した本文に含まれる。保存した本文を当てて版を進める。
 * - "ignore"：未保存の自分は通知を無視する。
 * - "clean"：保存済みの自分は、通知に本文があれば当てる。無ければ版を進めない。
 */
export function peerSaveStep({
  mine,
  saved,
  baseVersion,
  ownVersion,
  unsaved,
}: {
  mine: Lineage | undefined;
  saved: Lineage | undefined;
  baseVersion: number | undefined;
  ownVersion: number | undefined;
  unsaved: boolean;
}): "advance" | "adopt" | "ignore" | "clean" {
  if (mine && saved && baseVersion === ownVersion) {
    if (isLineageWithin(saved, mine)) return "advance";
    if (isLineageWithin(mine, saved)) return "adopt";
  }
  return unsaved ? "ignore" : "clean";
}

/**
 * 未保存でも本文を自分で変えていない受け手（未配置ビートだけの変更）が写しを当てて
 * よいのは、同じ版で自分の本文が含まれる時だけ。
 */
export function mayUnsavedApplyMirror({
  mine,
  sent,
  senderVersion,
  ownVersion,
}: {
  mine: Lineage | undefined;
  sent: Lineage | undefined;
  senderVersion: number | undefined;
  ownVersion: number | undefined;
}): boolean {
  return (
    !!mine &&
    !!sent &&
    senderVersion !== undefined &&
    senderVersion === ownVersion &&
    isLineageWithin(mine, sent)
  );
}

/**
 * 同じ版で、受け手の本文の一部しか持たない写し（遅れて届いた古い写し）。保存済みの受け手が
 * 当てると、保存した文が画面から消え、次の打鍵の保存で DB からも消える。
 */
export function isOlderMirror({
  mine,
  sent,
  senderVersion,
  ownVersion,
}: {
  mine: Lineage | undefined;
  sent: Lineage | undefined;
  senderVersion: number | undefined;
  ownVersion: number | undefined;
}): boolean {
  return (
    !!mine &&
    !!sent &&
    senderVersion !== undefined &&
    senderVersion === ownVersion &&
    isLineageWithin(sent, mine) &&
    !isLineageWithin(mine, sent)
  );
}

export interface SplitLineage {
  /** 今の本文の回数表。tree の文書を読み込んでいなければ undefined。 */
  current(): Lineage | undefined;
  /** 読込みの開始。 */
  reset(): void;
  /** 読込みの完了。新しい actor を使う。 */
  load(kind: DocumentKey["kind"]): void;
  /** 保存の対象になる本文の変更。 */
  edited(): void;
  /** 保存済みになった後に、自分で本文を変えたか。 */
  bodyEdited(): boolean;
  /** 保存で「保存済み」になった。 */
  markSaved(): void;
  /**
   * 相手の本文を当てた、または同じ本文を持っていた。回数表が無い本文は、他と共有しない
   * 新しい印にする。戻り値は、相手の回数表に自分の持たない変更があったか（回数表が無い
   * 本文は偽）。
   */
  adopt(lineage: Lineage | undefined): boolean;
  noteSaveResult(ok: boolean): void;
  /** 保存が失敗したまま予約が無いことがある。1 回だけ true を返す。 */
  takeSaveFailed(): boolean;
}

export function createSplitLineage(editorId: string): SplitLineage {
  let actor = "";
  let table: Lineage | undefined;
  let saveFailed = false;
  let bodyEdited = false;
  return {
    current: () => table,
    reset() {
      table = undefined;
      saveFailed = false;
      bodyEdited = false;
    },
    load(kind) {
      actor = newActor(editorId);
      table = kind === "tree" ? {} : undefined;
      bodyEdited = false;
    },
    edited() {
      bodyEdited = true;
      if (table) table = { ...table, [actor]: (table[actor] ?? 0) + 1 };
    },
    bodyEdited: () => bodyEdited,
    markSaved() {
      bodyEdited = false;
    },
    adopt(lineage) {
      if (!table) return false;
      const changedByPeer = !!lineage && !isLineageWithin(lineage, table);
      table = lineage ?? { [newActor("foreign")]: 1 };
      return changedByPeer;
    },
    noteSaveResult(ok) {
      saveFailed = !ok;
    },
    takeSaveFailed() {
      const failed = saveFailed;
      saveFailed = false;
      return failed;
    },
  };
}

// ── 後から開いた editor への写し直し ─────────────────────────────

const mirrorMembers = new Map<string, Set<() => void>>();

/**
 * live mirror の購読を始めた editor が呼ぶ。同じ文書を先に開いていた editor に、
 * 未保存の本文をもう一度発行してもらう。戻り値は登録の解除。
 */
export function joinLiveMirror(
  key: DocumentKey,
  republishIfUnsaved: () => void,
): () => void {
  const encoded = encodeDocumentKey(key);
  const members = mirrorMembers.get(encoded) ?? new Set<() => void>();
  const earlier = [...members];
  members.add(republishIfUnsaved);
  mirrorMembers.set(encoded, members);
  for (const republish of earlier) republish();
  return () => {
    members.delete(republishIfUnsaved);
    if (members.size === 0 && mirrorMembers.get(encoded) === members) {
      mirrorMembers.delete(encoded);
    }
  };
}
