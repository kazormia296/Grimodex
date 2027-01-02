import i18next from "@/lib/i18n";
import type { RetainedBeats } from "../editorSaveRegistry";
import type { SceneBodyBaseline } from "../sceneBodySaveRetry";
import type { UnplacedBeat } from "./unplacedBeatsStore";
import { toInlineBeats } from "./inlineBeatContent";

/**
 * この窓が DB と揃えたと言える未配置ビートの列。読んだ時、または書いて成功した時の版と内容。
 * `doc` は置き場に入る形の JSON（DB の列を読みの規則で直し、toInlineBeats を通したもの）。
 * Grid の書込みは、置き場（手元）と DB（今）をこの基点と比べて、操作を当てる配列を決める。
 */
export interface UnplacedBeatBasis {
  version: number;
  doc: string;
}

// 読めなかった原文は Grid や下書きの基点にしない。残った置き場は、以後の編集の判定だけに使う。
interface UnreadableBeats {
  raw: string;
  shown: string;
  displayPending: boolean;
}

const bases = new Map<string, UnplacedBeatBasis | UnreadableBeats>();
// Grid の草稿（同じ番号）が、この窓で最後に確定した行。追加・編集・削除の before に使う。
const confirmed = new Map<string, Map<string, UnplacedBeat>>();

/** 置き場の列を、基点を比べる形の JSON に直す。配列を渡すので戻り値は必ず文字列。 */
export function beatDocOfList(rows: UnplacedBeat[]): string {
  return JSON.stringify(toInlineBeats(rows));
}

/**
 * 列の値（JSON を読んだ後）を、基点を比べる形の JSON に直す。配列でなければ null。
 * null や非オブジェクトの要素は飛ばす（置き場の読込みと同じ規則）。
 */
export function beatDocOf(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const rows = value.filter(
    (beat): beat is UnplacedBeat => beat != null && typeof beat === "object",
  );
  return beatDocOfList(rows);
}

/** JSON の文字列の列を、基点を比べる形の JSON に直す。読めなければ null。 */
export function beatDocFromJson(json: string): string | null {
  try {
    return beatDocOf(JSON.parse(json));
  } catch {
    return null;
  }
}

export function getUnplacedBeatBasis(
  sceneId: string,
): UnplacedBeatBasis | undefined {
  const basis = bases.get(sceneId);
  return basis && "doc" in basis ? basis : undefined;
}

export function getUnreadableBeatBasis(sceneId: string) {
  const basis = bases.get(sceneId);
  return basis && "raw" in basis ? basis : undefined;
}

export function recordUnreadableBeats(
  sceneId: string,
  raw: string,
  shown: string,
  displayPending: boolean,
): void {
  if (getUnreadableBeatBasis(sceneId)?.raw !== raw) confirmed.delete(sceneId);
  bases.set(sceneId, { raw, shown, displayPending });
}

export function beatsForBodySave(
  sceneId: string,
  current: string,
  baseline: SceneBodyBaseline | null | undefined,
): string {
  const basis = bases.get(sceneId);
  if (basis && "raw" in basis) {
    // 分割先やメモには本文の土台が無いことがある。版は本文保存時の baseVersion で照合する。
    if (
      current === basis.shown &&
      (!baseline || baseline.unplacedBeatsDoc === basis.raw)
    ) {
      return basis.raw;
    }
  } else if (
    !baseline ||
    basis?.version === baseline.version ||
    beatDocFromJson(baseline.unplacedBeatsDoc) !== null
  ) {
    return current;
  }
  // 置き場を手放して読込み時の状態を確認できない場合も、既定の [] は送らない。
  throw new Error(i18next.t("externalWrite.merge.beats"));
}

/**
 * 下書きを退避する時の組：この窓が読んだ（または書いて成功した）DB の列と、退避の時点の置き場の列。
 * 読んだ列が無い場面（読めない列など）は null。照合できないので、下書きの「戻す」は出さない。
 */
export function retainedBeatsOf(
  sceneId: string,
  list: UnplacedBeat[],
): RetainedBeats | null {
  const basis = getUnplacedBeatBasis(sceneId);
  return basis ? { readDoc: basis.doc, list } : null;
}

/** 読んだ列、または書いて成功した列を基点にする。doc が null なら基点を消す。 */
export function recordUnplacedBeatBasis(
  sceneId: string,
  version: number,
  doc: string | null,
): void {
  if (doc === null) bases.delete(sceneId);
  else bases.set(sceneId, { version, doc });
}

// 場面ごとの、走っている本文の保存。成功すると、書いた列が基点になる。
const bodySaves = new Map<string, Set<Promise<unknown>>>();

export function trackBodySave(sceneId: string, save: Promise<unknown>): void {
  const running = bodySaves.get(sceneId) ?? new Set();
  bodySaves.set(sceneId, running.add(save));
  const done = () => {
    running.delete(save);
    if (!running.size) bodySaves.delete(sceneId);
  };
  save.then(done, done);
}

/** 走っている本文の保存の、成功か失敗が決まるまで待つ。無ければ null。 */
export function runningBodySave(sceneId: string): Promise<unknown> | null {
  const running = bodySaves.get(sceneId);
  return running ? Promise.allSettled([...running]) : null;
}

/** 場面の置き場を手放す時に、基点と草稿の確定値を消す。 */
export function clearUnplacedBeatBasis(sceneId: string): void {
  bases.delete(sceneId);
  confirmed.delete(sceneId);
}

export function clearAllUnplacedBeatBases(): void {
  bases.clear();
  confirmed.clear();
}

export function getConfirmedGridBeat(
  sceneId: string,
  beatId: string,
): UnplacedBeat | undefined {
  return confirmed.get(sceneId)?.get(beatId);
}

/** 草稿の書込みが成功した後の行を記録する。null は行が無いこと（削除）。 */
export function recordConfirmedGridBeat(
  sceneId: string,
  beatId: string,
  beat: UnplacedBeat | null,
): void {
  const rows = confirmed.get(sceneId);
  if (beat === null) {
    rows?.delete(beatId);
    return;
  }
  if (rows) rows.set(beatId, beat);
  else confirmed.set(sceneId, new Map([[beatId, beat]]));
}
