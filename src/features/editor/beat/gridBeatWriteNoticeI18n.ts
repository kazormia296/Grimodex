import i18next from "@/lib/i18n";
import en from "./gridBeatWriteNoticeLocales/en.json";
import ja from "./gridBeatWriteNoticeLocales/ja.json";

let installed = false;

/**
 * Grid の書込みが拒まれた時の文（gridBeatWriteNotice.*）を翻訳の辞書に足す。
 *
 * 起動時に読まれる src/locales には入れない（入れると、旗が閉じていても初期 graph が増え、
 * 起動時 JS の上限を超える）。拒否の文を出す時に呼ぶ。キーは gridBeatWriteNotice.* のままで、
 * translation に深く足す（既存の文言は上書きしない。登録の順によらず同じ結果になる）。
 */
export function ensureGridBeatWriteNoticeTranslations(): void {
  if (installed) return;
  i18next.addResourceBundle("ja", "translation", ja, true, false);
  i18next.addResourceBundle("en", "translation", en, true, false);
  installed = true;
}
