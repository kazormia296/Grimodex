import {
  authorshipTotal,
  countJsonOrPlain,
  type AuthorshipCounts,
} from "@/../electron/shared/authorshipCount";
import { countJsonHtmlOrPlain } from "@/../electron/shared/authorshipCountHtml";

export interface MarkAuthorshipCount extends AuthorshipCounts {
  readonly total: number;
  readonly humanRatio: number;
  readonly aiRatio: number;
}

export function countStoredAuthorship(
  value: string | null | undefined,
  options: { readonly allowHtml: boolean },
): MarkAuthorshipCount {
  const counts =
    value == null
      ? { human: 0, ai: 0, unknown: 0, unmarked: 0, aiByModel: {} }
      : options.allowHtml
        ? countJsonHtmlOrPlain(value)
        : countJsonOrPlain(value);
  const total = authorshipTotal(counts);
  return {
    ...counts,
    total,
    humanRatio: total === 0 ? 0 : (counts.human + counts.unmarked) / total,
    aiRatio: total === 0 ? 0 : counts.ai / total,
  };
}
