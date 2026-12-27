import i18next from "@/lib/i18n";
import en from "./connectionsLocales/en.json";
import ja from "./connectionsLocales/ja.json";

let installed = false;

export function ensureConnectionsTranslations(): void {
  if (installed) return;
  i18next.addResourceBundle("ja", "translation", ja, true, false);
  i18next.addResourceBundle("en", "translation", en, true, false);
  installed = true;
}
