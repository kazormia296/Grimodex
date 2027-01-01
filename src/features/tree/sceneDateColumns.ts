import type { treeNodes } from "@/db/schema";

/** 場面の日付の欄と、欄が空の時に保存の層が使う値。 */
const SCENE_DATE_COLUMN_DEFAULTS = {
  chronicleStartTime: null,
  chronicleStartMinute: null,
  chronicleStartGranularity: "none",
  chronicleEndTime: null,
  chronicleEndMinute: null,
  chronicleEndGranularity: "none",
  chroniclePrecision: "exact",
} as const;

export type SceneDateColumn = keyof typeof SCENE_DATE_COLUMN_DEFAULTS;

export type SceneDateColumns = Partial<
  Pick<typeof treeNodes.$inferSelect, SceneDateColumn>
>;

export const SCENE_DATE_COLUMNS = Object.keys(
  SCENE_DATE_COLUMN_DEFAULTS,
) as SceneDateColumn[];

/** 選んだ欄だけを取り出す。空の欄は、空を表す値にそろえる。 */
export function pickSceneDateColumns(
  source: SceneDateColumns,
  include: (key: SceneDateColumn) => boolean,
): SceneDateColumns {
  return Object.fromEntries(
    SCENE_DATE_COLUMNS.filter(include).map((key) => [
      key,
      source[key] ?? SCENE_DATE_COLUMN_DEFAULTS[key],
    ]),
  );
}

export function sameSceneDateColumn(
  left: SceneDateColumns,
  right: SceneDateColumns,
  key: SceneDateColumn,
): boolean {
  const empty = SCENE_DATE_COLUMN_DEFAULTS[key];
  return (left[key] ?? empty) === (right[key] ?? empty);
}
