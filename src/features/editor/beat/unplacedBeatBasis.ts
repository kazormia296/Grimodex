import type { RetainedBeats } from "../editorSaveRegistry";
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

const bases = new Map<string, UnplacedBeatBasis>();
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
  return bases.get(sceneId);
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
