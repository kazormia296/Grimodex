import i18next from "@/lib/i18n";
import en from "./stateHistoryLocales/en.json";
import ja from "./stateHistoryLocales/ja.json";

let installed = false;

/**
 * 変化の履歴（I3-2）の文言を翻訳の辞書に足す。
 *
 * 起動時に読まれる src/locales には入れない（入れると、旗が閉じていても初期 graph が増え、
 * 起動時 JS の上限を超える）。節の module が読まれた時に呼ぶ。キーは codex.stateHistory.* の
 * ままで、translation に深く足す（既存の文言は上書きしない。登録の順によらず同じ結果になる）。
 */
export function ensureStateHistoryTranslations(): void {
  if (installed) return;
  i18next.addResourceBundle("ja", "translation", ja, true, false);
  i18next.addResourceBundle("en", "translation", en, true, false);
  installed = true;
}
