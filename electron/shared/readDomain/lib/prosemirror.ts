/** 注釈位置・入力ハッシュ・検索候補の照合には従来の text ノードだけを使う。 */
export function prosemirrorToText(content: string): string {
  return toPlainText(content, false);
}

/** 読み取り対象が確定した場面の本文にはルビの親文字も含める。 */
export function prosemirrorToSceneText(
  content: string,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
): string {
  return toPlainText(content, true, names, onMention);
}

/** 糸のノートは項目の言及以外、従来の text ノードだけを読む。 */
export function prosemirrorToThreadNoteText(
  content: string,
  names: ReadonlyMap<string, string>,
): string {
  return toPlainText(content, false, names);
}

function mayContainMention(content: string): boolean {
  return (
    typeof content === "string" &&
    content.trimStart().startsWith("{") &&
    (content.includes('"mention"') || content.includes("\\u"))
  );
}

function toPlainText(
  content: string,
  includeRubyBase: boolean,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
): string {
  try {
    return extractText(JSON.parse(content), includeRubyBase, names, onMention);
  } catch {
    // 壊れた doc の保存ラベルや ID を平文として AI に渡さない。
    return names && mayContainMention(content) ? "" : content;
  }
}

/**
 * DB に保存された本文を TipTap `content` / `setContent` 向けに変換する。
 * シーン・スニペット・Codex は ProseMirror JSON 文字列。`{` で始まらない場合は HTML 等のレガシー文字列としてそのまま渡す。
 */
export function tiptapContentFromDb(
  raw: string | null | undefined,
): string | Record<string, unknown> {
  if (raw == null || raw === "" || raw === "{}") return "";
  const t = raw.trim();
  if (!t.startsWith("{")) return raw;
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    return raw;
  }
}

interface ProseMirrorNode {
  type?: string;
  text?: string;
  attrs?: { base?: unknown; id?: unknown; kind?: unknown };
  content?: ProseMirrorNode[];
}

function codexId({ attrs }: ProseMirrorNode): string | undefined {
  if ((attrs?.kind ?? "codex") !== "codex") return;
  if (typeof attrs?.id === "string" && attrs.id) return attrs.id;
}

/** 保存された doc の content だけをたどり、本文全体で重複を除く。 */
export function mentionIdsInDocs(bodies: Iterable<string>): string[] {
  const ids = new Set<string>();
  function visit(node: ProseMirrorNode) {
    if (node?.type === "mention") {
      const id = codexId(node);
      if (id) ids.add(id);
    } else if (Array.isArray(node?.content)) {
      node.content.forEach(visit);
    }
  }
  for (const body of bodies) {
    if (!mayContainMention(body)) continue;
    try {
      visit(JSON.parse(body));
    } catch {
      // 旧形式の平文は言及を持たない。
    }
  }
  return [...ids];
}

function extractText(
  node: ProseMirrorNode,
  includeRubyBase: boolean,
  names?: ReadonlyMap<string, string>,
  onMention?: (id: string, offset: number) => void,
  offset = 0,
): string {
  if (names && node?.type === "mention") {
    const id = codexId(node);
    const name = id && names.get(id);
    if (!id || !name) return "";
    onMention?.(id, offset);
    return `@${name}`;
  }
  if (includeRubyBase && node.type === "ruby") {
    return typeof node.attrs?.base === "string" ? node.attrs.base : "";
  }
  if (node.text) return node.text;
  if (!node.content) return "";
  const parts = node.content.map((child) => {
    const part = extractText(child, includeRubyBase, names, onMention, offset);
    offset += part.length;
    return part;
  });
  if (node.type === "paragraph" || node.type === "heading") {
    return parts.join("") + "\n";
  }
  return parts.join("");
}
