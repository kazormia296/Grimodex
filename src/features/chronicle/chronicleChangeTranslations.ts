import i18next from "@/lib/i18n";

// 取り込んだ時との違いの欄の文言（chronicle.changeSince）。詳細欄の比較欄（遅延 chunk）と同時に登録し、
// 起動時の辞書は増やさない。ja と en は同じキーを持つ（EN の satisfies で、欠けや余りを型で落とす）。
const JA = {
  heading: "取り込んだ時との違い",
  intro: "AIの提案から年表に取り込んだ時と、今の内容を比べています。",
  whenAdded: "取り込んだ時：{{value}}",
  now: "今：{{value}}",
  fieldTitle: "題",
  fieldParticipants: "参加レーン（複数所属）",
  fieldScenes: "参照シーン",
  noName: "当時の名前が無い",
  notEnough: "取り込んだ時の記録が足りないため、比べられません。",
  unknownLanes: "現在確認できない参加レーンが{{number}}件",
  unknownScenes: "現在確認できない参照シーンが{{number}}件",
  namesNote: "参加レーンと参照シーンは、現在の名前で表示しています。",
  none: "なし",
  listSeparator: "、",
  loadFailed: "取り込んだ時の記録を読み込めませんでした。",
  dateNotCompared: "日時は、この画面では比べません",
} as const;

const EN = {
  heading: "Changes since adding to the Chronicle",
  intro:
    "This compares the event when it was added from an AI suggestion with the event now.",
  whenAdded: "When added: {{value}}",
  now: "Now: {{value}}",
  fieldTitle: "Title",
  fieldParticipants: "Lanes (multi-membership)",
  fieldScenes: "Linked scenes",
  noName: "No name from when it was added",
  notEnough:
    "There isn’t enough information from when the event was added to compare this.",
  unknownLanes: "Lanes that can no longer be identified: {{number}}",
  unknownScenes: "Linked scenes that can no longer be identified: {{number}}",
  namesNote: "Lanes and linked scenes are shown with their current names.",
  none: "None",
  listSeparator: ", ",
  loadFailed: "Couldn’t load the event as it was when added.",
  dateNotCompared: "Dates and times are not compared on this screen.",
} satisfies Record<keyof typeof JA, string>;

export const CHANGE_SINCE_LABELS = { ja: JA, en: EN } as const;

let installed = false;

export function ensureChronicleChangeTranslations(): void {
  if (installed) return;
  for (const [language, labels] of Object.entries(CHANGE_SINCE_LABELS)) {
    i18next.addResourceBundle(
      language,
      "translation",
      { chronicle: { changeSince: labels } },
      true,
      false,
    );
  }
  installed = true;
}

ensureChronicleChangeTranslations();
