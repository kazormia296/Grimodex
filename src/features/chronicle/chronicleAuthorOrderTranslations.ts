import i18next from "@/lib/i18n";

// 前後の登録欄の文言（chronicle.authorOrder）。年表の画面（遅延 chunk）と同時に登録し、
// 起動時の辞書は増やさない。ja と en は同じキーを持つ（EN の satisfies で、欠けや余りを型で落とす）。
const JA = {
  title: "前後の登録",
  empty: "登録した前後はまだありません。",
  before: "前",
  after: "後",
  select: "出来事を選ぶ",
  add: "追加",
  remove: "外す",
  removeLabel: "外す：{{before}} → {{after}}",
  conflict: "矛盾",
  missingEvent: "削除した出来事",
  missingScene: "削除した場面",
} as const;

const EN = {
  title: "Registered order",
  empty: "No order has been registered yet.",
  before: "Before",
  after: "After",
  select: "Choose an event",
  add: "Add",
  remove: "Remove",
  removeLabel: "Remove: {{before}} → {{after}}",
  conflict: "Conflict",
  missingEvent: "Deleted event",
  missingScene: "Deleted scene",
} satisfies Record<keyof typeof JA, string>;

export const AUTHOR_ORDER_LABELS = { ja: JA, en: EN } as const;

let installed = false;

export function ensureChronicleAuthorOrderTranslations(): void {
  if (installed) return;
  for (const [language, labels] of Object.entries(AUTHOR_ORDER_LABELS)) {
    i18next.addResourceBundle(
      language,
      "translation",
      { chronicle: { authorOrder: labels } },
      true,
      false,
    );
  }
  installed = true;
}
