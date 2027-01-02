/**
 * 退避の側が断片の本文の文字を読む口。`captureHooks` は断片や tree の store が
 * 静的に読むので、中央の拡張を使う `snippetBodyText` を直接 import すると循環する。
 * 起動時（main.tsx の `installSnippetBodyReader`）に登録する。
 */
import { isStoredBodyHtml } from "@/../electron/shared/readDomain/lib/storedBodyHtml";
import { extractTextNodesOnly } from "@/features/codex/prosemirrorTextExtractor";
import { tiptapContentFromDb } from "@/lib/tiptapContent";

export type SnippetBodyReader = (raw: string | null | undefined) => string;

// 未登録の時も、JSON は本文の文字を返す。ほかの本文は失わないようそのまま返す。
let reader: SnippetBodyReader = (raw) => {
  const content = tiptapContentFromDb(raw);
  return typeof content === "string" ? content : extractTextNodesOnly(raw!);
};

type RawBody = string | null | undefined;
type AiReader = (raw: RawBody, names: ReadonlyMap<string, string>) => string;
let aiReader: AiReader = (raw) =>
  isStoredBodyHtml(raw ?? "") ? "" : reader(raw);
let mentionIds: (raw: RawBody) => string[] = () => [];

export function registerSnippetBodyReader(
  next: SnippetBodyReader,
  forAi: AiReader,
  ids: typeof mentionIds,
): void {
  reader = next;
  aiReader = forAi;
  mentionIds = ids;
}

export const readSnippetBodyForAi: AiReader = (raw, names) =>
  aiReader(raw, names);
export const readSnippetMentionIdsForAi = (raw: RawBody) => mentionIds(raw);

export const readSnippetBody: SnippetBodyReader = (raw) => reader(raw);
