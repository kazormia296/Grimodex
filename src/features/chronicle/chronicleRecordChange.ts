import { invoke } from "@/lib/tauri";

// 取り込み記録との比較（U8 の chronicle_event_record_comparison の戻り値）。形は Rust の serde の形に合わせる。
export type NotComparableReason =
  | "noRecord"
  | "ambiguousRecord"
  | "recordUnreadable"
  | "missingField"
  | "noTitleInRecord";

export type ItemComparison<T> =
  | { status: "same"; value: T }
  | { status: "changed"; then: T; now: T }
  | { status: "notComparable"; reason: NotComparableReason };

// date は暦の識別が読み取りの契約に無いため、この欄では比べない（画面には「比べません」の 1 行だけを出す）。
export interface ChronicleEventRecordComparison {
  title: ItemComparison<string>;
  date: ItemComparison<unknown>;
  participantIds: ItemComparison<string[]>;
  sceneIds: ItemComparison<string[]>;
}

export interface ChangeNameLookup {
  readonly lanes: ReadonlyMap<string, string>;
  readonly scenes: ReadonlyMap<string, string>;
}

// 現在の名前に直せた分（names）と、直せなかった分の件数（unknown）。生の番号は出さない。
export interface SideNames {
  readonly names: readonly string[];
  readonly unknown: number;
}

export type ChangeRow =
  | { field: "title"; kind: "changed"; then: string; now: string }
  | { field: "title"; kind: "noName" }
  | { field: "title" | "participants" | "scenes"; kind: "notEnough" }
  | { field: "date"; kind: "notCompared" }
  | {
      field: "participants" | "scenes";
      kind: "changed";
      then: SideNames;
      now: SideNames;
    };

function sideNames(
  ids: readonly string[],
  names: ReadonlyMap<string, string>,
): SideNames {
  const found: string[] = [];
  let unknown = 0;
  for (const id of ids) {
    const name = names.get(id);
    if (name === undefined) unknown += 1;
    else found.push(name);
  }
  return { names: found, unknown };
}

function idRow(
  field: "participants" | "scenes",
  item: ItemComparison<string[]>,
  names: ReadonlyMap<string, string>,
): ChangeRow | null {
  if (item.status === "same") return null;
  if (item.status === "notComparable") return { field, kind: "notEnough" };
  return {
    field,
    kind: "changed",
    then: sideNames(item.then, names),
    now: sideNames(item.now, names),
  };
}

/**
 * 違いのある項目だけを行にする。同じ項目は出さず、比べられない項目はその項目だけ行にする。
 * 題は、記録に当時の名前が無い時だけ別の行にし、比べない。
 * 日時は比べない。違いの行が 1 つでもある時だけ、題と参加レーンの間に「比べません」の 1 行を置く
 * （違いが無い出来事には、比較欄自体を出さないため）。
 */
export function buildChangeRows(
  comparison: ChronicleEventRecordComparison,
  lookup: ChangeNameLookup,
): ChangeRow[] {
  const titleRows: ChangeRow[] = [];
  const title = comparison.title;
  if (title.status === "changed") {
    titleRows.push({
      field: "title",
      kind: "changed",
      then: title.then,
      now: title.now,
    });
  } else if (title.status === "notComparable") {
    titleRows.push(
      title.reason === "noTitleInRecord"
        ? { field: "title", kind: "noName" }
        : { field: "title", kind: "notEnough" },
    );
  }
  const idRows = [
    idRow("participants", comparison.participantIds, lookup.lanes),
    idRow("scenes", comparison.sceneIds, lookup.scenes),
  ].filter((row): row is ChangeRow => row !== null);
  if (titleRows.length === 0 && idRows.length === 0) return [];
  return [...titleRows, { field: "date", kind: "notCompared" }, ...idRows];
}

const COMMAND = "chronicle_event_record_comparison";

function isItem(value: unknown): value is { status: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { status?: unknown }).status === "string"
  );
}

/**
 * 読み取り専用。取り込み記録が無い出来事は null を返す。形が合わない戻り値は投げ、呼び手は読めなかった扱いにする。
 */
export async function readChronicleEventRecordComparison(
  projectId: string,
  eventId: string,
): Promise<ChronicleEventRecordComparison | null> {
  const value = await invoke<unknown>(COMMAND, { projectId, eventId });
  if (value === null) return null;
  if (typeof value !== "object" || value === null) {
    throw new Error("chronicle_event_record_comparison: unexpected shape");
  }
  const fields = value as Record<string, unknown>;
  if (
    !isItem(fields.title) ||
    !isItem(fields.date) ||
    !isItem(fields.participantIds) ||
    !isItem(fields.sceneIds)
  ) {
    throw new Error("chronicle_event_record_comparison: unexpected shape");
  }
  return value as ChronicleEventRecordComparison;
}
