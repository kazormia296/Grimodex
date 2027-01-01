/**
 * 詳細欄（Codex・年表の出来事・Phase・断片の小さい編集欄）の拡張と、本文の読み方。
 *
 * schema は中央のエディタと同じ配列（getEditorExtensions）から作る。別の一覧を持つと、
 * 中央にしか無い node／mark を含む本文が空になり、次の保存で上書きされる。除くのは
 * schema を持たない振る舞いのうち、中央の画面（Toolbar、popover、余白、全体の store）を
 * 前提にするものだけ。打鍵の自動変換（Typography と約物の補完 autoPairBrackets）と
 * 青空記法の入力規則は、中央と同じ設定で詳細欄にも効かせる。
 * 詳細欄の部品（遅延側）だけが import する。
 */
import { getSchema, type Extensions, type JSONContent } from "@tiptap/core";
import type { Schema } from "@tiptap/pm/model";
import { getEditorExtensions } from "@/features/editor/extensions";
import {
  isPlainSnippetWithBlockStart,
  plainTextDocument,
  readStoredBody,
} from "@/features/editor/document/readStoredBody";
import { tiptapContentFromDb } from "@/lib/prosemirror";

export const DETAIL_REMOVED_EXTENSIONS: ReadonlySet<string> = new Set([
  "placeholder",
  "characterCount",
  "toolbarShortcuts",
  "paragraphMove",
  "paragraphReorder",
  "reorderInteraction",
  "findReplace",
  "slashCommand",
  "lintDecoration",
  "lintDisableGutter",
  "commentDecoration",
  "annotationDecoration",
  "gutterMarks",
]);

let extensions: Extensions | null = null;
let schema: Schema | null = null;

const detailSchema = () => (schema ??= getSchema(getDetailEditorExtensions()));

/** 毎 render の新しい配列は editor の設定し直しを起こすので、1 度だけ作る。 */
export function getDetailEditorExtensions(): Extensions {
  extensions ??= getEditorExtensions({ scene: false })
    .filter((extension) => !DETAIL_REMOVED_EXTENSIONS.has(extension.name))
    .map((extension) => {
      // ビートは node を残し、中央のメニュー（NodeView）だけを外して素の表示にする。
      if (extension.type === "node" && extension.name === "sceneBeat") {
        return extension.extend({ addNodeView: () => null as never });
      }
      // 中央にはリンクを開く手段が無い。詳細欄はこれまでどおりクリックで開く。
      if (extension.name === "starterKit") {
        return extension.configure({ link: { openOnClick: true } });
      }
      return extension;
    });
  return extensions;
}

export type DetailContent =
  /** content の "" は空の本文。editor には本文の文字列を渡さない。 */
  { readable: true; content: JSONContent | "" } | { readable: false };

/**
 * ProseMirror JSON の本文を詳細欄の schema で確かめる。TipTap は schema に合わない JSON を
 * 警告だけで空の文書にするので、editor に渡す前に見る。
 */
export function checkDetailDocument(content: object): DetailContent {
  try {
    const node = detailSchema().nodeFromJSON(content);
    if (node.type !== detailSchema().topNodeType) return { readable: false };
    // 中身の無い doc は、これまでどおり空の本文として開く。
    if (node.childCount > 0) node.check();
    return { readable: true, content: content as JSONContent };
  } catch {
    return { readable: false };
  }
}

/**
 * DB の本文を詳細欄の本文にする。JSON でない文字列は中央と同じ読み方
 * （readStoredBody。保存済みの HTML か、行ごとの段落にする平文）。
 */
export function readDetailContent(
  raw: string | null | undefined,
): DetailContent {
  const content = tiptapContentFromDb(raw);
  if (typeof content !== "string" && content.type === "doc") {
    return checkDetailDocument(content);
  }
  return { readable: true, content: readStoredBody(raw) };
}

/** チャットや選択範囲から保存した断片には、タグで始まる平文もある。 */
export function readSnippetDetailContent(raw: string): DetailContent {
  return isPlainSnippetWithBlockStart(raw)
    ? { readable: true, content: plainTextDocument(raw) }
    : readDetailContent(raw);
}
