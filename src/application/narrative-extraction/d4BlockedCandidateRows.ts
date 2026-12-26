const translations = {
  ja: {
    heading: "この候補は止めています",
    line: "この候補の参照が、ほかの候補と衝突し、作者が決めるまで保留されています。",
    count: "衝突した参照：{{count}} 件",
    unknown:
      "保留の理由を確かめられませんでした。元の候補をもう一度確認してください。",
  },
  en: {
    heading: "This candidate is on hold",
    line: "References in this candidate conflict with other candidates. It stays on hold until you decide.",
    count: "Conflicting references: {{count}}",
    unknown:
      "The reason for the hold could not be confirmed. Please review the original candidate again.",
  },
} as const;

type Locale = keyof typeof translations;

export function buildBlockedCandidateRow(input: {
  blocked: boolean;
  cause: "conflict" | "other";
  conflictingCount: number | null;
  locale: Locale;
}): { heading: string; line: string; detail: string } | null {
  if (!input.blocked) return null;

  const text = translations[input.locale];
  const isConflict = input.cause === "conflict";
  const detail =
    isConflict &&
    input.conflictingCount !== null &&
    Number.isInteger(input.conflictingCount) &&
    input.conflictingCount >= 1
      ? text.count.replace("{{count}}", String(input.conflictingCount))
      : text.unknown;

  return {
    heading: text.heading,
    line: isConflict ? text.line : "",
    detail,
  };
}
