/**
 * 断片の本文の文字。ごみ箱への退避（captureHooks。`snippetBodyReader` への登録
 * 越し）と、エディタへ戻す側（editorInsert）が同じ読み方をする。空白だけの本文は ""。
 *
 * - ProseMirror の doc の JSON は、空白を畳んだ 1 行
 * - 平文と保存済み HTML は `readStoredBody` で読み、行を "\n" で区切る
 */
import { extractTextNodesOnly } from "@/features/codex/prosemirrorTextExtractor";
import {
  centralSchema,
  isStoredHtml,
  readStoredBody,
  storedBodyLeafText,
} from "@/features/editor/document/readStoredBody";
import {
  codexMentionIds,
  codexMentionText,
  isCodexMentionAttrs,
} from "@/features/codex/context/codexMentionText";
import { tiptapContentFromDb } from "@/lib/tiptapContent";
import { registerSnippetBodyReader } from "./snippetBodyReader";

export function snippetBodyText(raw: string | null | undefined): string {
  const content = tiptapContentFromDb(raw);
  if (typeof content !== "string" && content.type === "doc") {
    return extractTextNodesOnly(raw!);
  }
  try {
    return storedBodyText(raw);
  } catch {
    // 読めない本文でも退避を落とさず、削除の後の処理（元に戻すの記録）を止めない。
    return raw?.trim() ? raw : "";
  }
}

function storedBodyText(
  raw: string | null | undefined,
  names?: ReadonlyMap<string, string>,
): string {
  const body = readStoredBody(raw);
  if (!body) return "";
  const doc = centralSchema().nodeFromJSON(body);
  const text = doc.textBetween(0, doc.content.size, "\n", (leaf) =>
    names && leaf.type.name === "mention" && isCodexMentionAttrs(leaf.attrs)
      ? codexMentionText(String(leaf.attrs.id ?? ""), names)
      : storedBodyLeafText(leaf.type.name, leaf.attrs),
  );
  return text.trim() ? text : "";
}

export function installSnippetBodyReader(): void {
  registerSnippetBodyReader(
    snippetBodyText,
    (raw, names) => {
      try {
        const content = tiptapContentFromDb(raw);
        return typeof content !== "string" && content.type === "doc"
          ? extractTextNodesOnly(raw!)
          : storedBodyText(raw, names);
      } catch {
        return "";
      }
    },
    (raw) => {
      try {
        if (!raw || !isStoredHtml(raw)) return [];
        const body = readStoredBody(raw);
        return body ? codexMentionIds(centralSchema().nodeFromJSON(body)) : [];
      } catch {
        return [];
      }
    },
  );
}
