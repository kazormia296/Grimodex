import i18next from "@/lib/i18n";

const MAX_SHOWN_NAMES = 5;

/**
 * 項目の名前の一覧を、先頭の異なる名前 5 件までと「他 N 件」で組み立てる。
 * 入力は項目ごとの名前（同名の項目が複数あれば同じ名前が複数回入る）。
 * 同じ名前は 1 回だけ表示し、「他 N 件」の N は表示されていない項目の数。
 */
export function formatNameList(names: readonly string[]): string {
  const separator = i18next.language === "ja" ? "、" : ", ";
  const shown: string[] = [];
  for (const name of names) {
    if (shown.includes(name)) continue;
    if (shown.length === MAX_SHOWN_NAMES) break;
    shown.push(name);
  }
  const shownItems = names.filter((name) => shown.includes(name)).length;
  const rest = names.length - shownItems;
  return (
    shown.join(separator) +
    (rest > 0 ? separator + i18next.t("common.more", { count: rest }) : "")
  );
}
