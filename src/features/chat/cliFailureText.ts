import i18next from "@/lib/i18n";

// CLI と比較画面の遅延読込時に、識別子と訳を一緒に登録する。
export const cliFailureKeys = new Map<string, string>();

export function cliFailureText(message: string): string | null {
  const key = cliFailureKeys.get(message);
  return key ? i18next.t(key) : null;
}
