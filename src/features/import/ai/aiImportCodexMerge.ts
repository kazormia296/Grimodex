import { normalizeName, type AiImportReplyCodex } from "./aiImportResponse";
import type {
  AiImportCodexCandidate,
  AiImportCodexType,
  AiImportLineRange,
} from "./aiImportTypes";

const MAX_DESCRIPTION_CHARS = 2_000;

interface Draft {
  type: AiImportCodexType;
  name: string;
  aliases: Map<string, string>;
  descriptions: string[];
  sources: AiImportLineRange[];
  evidence: AiImportLineRange[];
}

/**
 * Join entries of the same type whose name equals the other's name, or one of
 * its aliases. Anything less certain stays separate for the author to see.
 */
export function mergeCodex(
  found: readonly { fileKey: string; entry: AiImportReplyCodex }[],
  copySources: (fileKey: string) => boolean,
): AiImportCodexCandidate[] {
  const drafts: Draft[] = [];
  for (const { fileKey, entry } of found) {
    const key = normalizeName(entry.name);
    const aliasKeys = entry.aliases.map(normalizeName);
    let draft = drafts.find(
      (other) =>
        other.type === entry.type &&
        (normalizeName(other.name) === key ||
          other.aliases.has(key) ||
          aliasKeys.includes(normalizeName(other.name))),
    );
    if (!draft) {
      draft = {
        type: entry.type,
        name: entry.name,
        aliases: new Map(),
        descriptions: [],
        sources: [],
        evidence: [],
      };
      drafts.push(draft);
    }
    for (const alias of [entry.name, ...entry.aliases]) {
      const aliasKey = normalizeName(alias);
      if (
        aliasKey !== normalizeName(draft.name) &&
        !draft.aliases.has(aliasKey)
      ) {
        draft.aliases.set(aliasKey, alias);
      }
    }
    const length = draft.descriptions.join("\n").length;
    if (
      entry.description &&
      !draft.descriptions.includes(entry.description) &&
      length + entry.description.length < MAX_DESCRIPTION_CHARS
    ) {
      draft.descriptions.push(entry.description);
    }
    if (copySources(fileKey)) {
      draft.sources.push(...entry.sources.map((at) => ({ fileKey, ...at })));
    }
    draft.evidence.push(
      ...entry.evidence.map((line) => ({
        fileKey,
        startLine: line,
        endLine: line,
      })),
    );
  }
  return drafts.map(({ aliases, descriptions, ...draft }) => ({
    ...draft,
    id: crypto.randomUUID(),
    aliases: [...aliases.values()],
    description: descriptions.join("\n"),
  }));
}
