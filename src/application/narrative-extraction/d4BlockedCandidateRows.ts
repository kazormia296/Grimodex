import en from "@/locales/en.json";
import ja from "@/locales/ja.json";

const translations = {
  ja: ja.narrativeMaintenance.blockedCandidate,
  en: en.narrativeMaintenance.blockedCandidate,
};

type Locale = keyof typeof translations;

export function buildBlockedCandidateRow(input: {
  blocked: boolean;
  conflictingCount: number | null;
  locale: Locale;
}): { heading: string; line: string; detail: string } | null {
  if (!input.blocked) return null;

  const text = translations[input.locale];
  const detail =
    input.conflictingCount !== null &&
    Number.isInteger(input.conflictingCount) &&
    input.conflictingCount >= 1
      ? text.count.replace("{{count}}", String(input.conflictingCount))
      : text.unknown;

  return { heading: text.heading, line: text.line, detail };
}
