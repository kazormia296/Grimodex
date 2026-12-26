import i18next from "@/lib/i18n";

type Locale = "ja" | "en";

export function buildBlockedCandidateRow(input: {
  blocked: boolean;
  cause: "conflict" | "other";
  conflictingCount: number | null;
  locale: Locale;
}): { heading: string; line: string; detail: string } | null {
  if (!input.blocked) return null;

  const key = "narrativeMaintenance.blockedCandidate";
  const isConflict = input.cause === "conflict";
  const detail =
    isConflict &&
    input.conflictingCount !== null &&
    Number.isInteger(input.conflictingCount) &&
    input.conflictingCount >= 1
      ? i18next.t(`${key}.count`, {
          count: input.conflictingCount,
          lng: input.locale,
        })
      : i18next.t(`${key}.unknown`, { lng: input.locale });

  return {
    heading: i18next.t(`${key}.heading`, { lng: input.locale }),
    line: isConflict ? i18next.t(`${key}.line`, { lng: input.locale }) : "",
    detail,
  };
}
