/**
 * チャットの返事に出す関係図の型と上限。
 * AI が書いた引数は信頼しない。画面・記録・送信で使う前に検査する。
 */

export const CHAT_FIGURE_LIMITS = {
  titleChars: 60,
  nodes: 40,
  edges: 60,
  edgeLabelChars: 40,
  noteChars: 200,
  nodeKeyChars: 40,
  nodeNameChars: 100,
  codexIdChars: 100,
  summaryChars: 4000,
} as const;

export const CHAT_FIGURE_FIXES = {
  noteLineBreaks: "注記の改行を空白にしました。",
  duplicateEdges: "重複した線をまとめました。",
} as const;

export type ChatFigureEdgeDirection = "forward" | "none";

export interface ChatFigureNode {
  readonly key: string;
  /** 図を作った時の名前（控え）。画面は作品の今の名前を優先する。 */
  readonly name: string;
  /** 作品の Codex 項目。作品に無い項目は null。 */
  readonly codexId: string | null;
}

export interface ChatFigureEdge {
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly direction: ChatFigureEdgeDirection;
}

export interface ChatFigure {
  readonly version: 1;
  readonly kind: "relation";
  readonly title: string;
  readonly nodes: readonly ChatFigureNode[];
  readonly edges: readonly ChatFigureEdge[];
  readonly note: string | null;
}

/** 同期で作品内の AI 参照可能な項目の正規 ID と名前を返す。不在・除外・別作品はすべて null。 */
type ResolveEntry = (codexId: string) => { id: string; name: string } | null;
type ParseResult =
  | { ok: true; figure: ChatFigure; fixes: string[] }
  | { ok: false; reason: string };

const absent = Symbol();

// 継承した欄や getter は読まず、未指定と値の不正を区別する。
function field(record: object, key: string | number): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor) return descriptor.value;
  return key in record ? undefined : absent;
}

function optionalField(record: object, key: string, stored: boolean): unknown {
  const value = field(record, key);
  return !stored && (value === absent || value === "") ? null : value;
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readArray(value: unknown, max: number): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const length = value.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > max) return null;
  return Array.from({ length }, (_, index) => field(value, index));
}

const forbidden =
  /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\u{E0000}-\u{E007F}]/u;

function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max * 2 &&
    [...value].length <= max &&
    /[^\s\p{Default_Ignorable_Code_Point}]/u.test(value) &&
    !forbidden.test(value)
  );
}

function singleLine(value: string): string {
  return value.replace(/\r\n|[\r\n\u2028\u2029]/gu, " ");
}

function invalid(reason: string): ParseResult {
  return { ok: false, reason };
}

function parseFigure(
  value: unknown,
  resolveEntry: ResolveEntry | null,
): ParseResult {
  const limits = CHAT_FIGURE_LIMITS;
  const stored = resolveEntry === null;
  const fixes: string[] = [];
  try {
    if (
      !isRecord(value) ||
      (stored &&
        (field(value, "version") !== 1 || field(value, "kind") !== "relation"))
    ) {
      return invalid("関係図の形式が正しくありません。");
    }
    const title = field(value, "title");
    if (!isText(title, limits.titleChars))
      return invalid("題が正しくありません。");
    const rawNote = optionalField(value, "note", stored);
    const note =
      !stored &&
      typeof rawNote === "string" &&
      rawNote.length <= limits.noteChars * 2
        ? singleLine(rawNote)
        : rawNote;
    if (note !== null && !isText(note, limits.noteChars))
      return invalid("注記が正しくありません。");
    if (note !== rawNote) fixes.push(CHAT_FIGURE_FIXES.noteLineBreaks);
    const rawNodes = readArray(field(value, "nodes"), limits.nodes);
    const rawEdges = readArray(field(value, "edges"), limits.edges);
    if (!rawNodes?.length || !rawEdges)
      return invalid("項目または線の一覧が正しくありません。");

    const nodes: ChatFigureNode[] = [];
    const keys = new Set<string>();
    for (const node of rawNodes) {
      if (!isRecord(node)) return invalid("項目の形式が正しくありません。");
      const key = field(node, "key");
      let name = field(node, "name");
      if (
        !isText(key, limits.nodeKeyChars) ||
        !isText(name, limits.nodeNameChars)
      ) {
        return invalid("項目のキーまたは名前が正しくありません。");
      }
      if (keys.has(key)) return invalid("項目のキーが重複しています。");
      keys.add(key);

      const id = optionalField(node, stored ? "codexId" : "id", stored);
      if (id !== null && !isText(id, limits.codexIdChars))
        return invalid("項目の番号が正しくありません。");
      let codexId = stored ? id : null;
      if (!stored && id !== null) {
        const entry = resolveEntry(id);
        const canonicalId = entry && field(entry, "id");
        const entryName = entry && field(entry, "name");
        if (
          !isText(canonicalId, limits.codexIdChars) ||
          typeof entryName !== "string"
        )
          return invalid("指定された項目を参照できません。");
        codexId = canonicalId;
        const line = singleLine(entryName);
        if (forbidden.test(line))
          return invalid("項目の名前が正しくありません。");
        name = [...line.slice(0, limits.nodeNameChars * 2)]
          .slice(0, limits.nodeNameChars)
          .join("");
        if (!isText(name, limits.nodeNameChars))
          return invalid("項目の名前が正しくありません。");
      }
      nodes.push({ key, name, codexId });
    }

    const edges: ChatFigureEdge[] = [];
    const seen = new Set<string>();
    for (const edge of rawEdges) {
      if (!isRecord(edge)) return invalid("線の形式が正しくありません。");
      const from = field(edge, "from");
      const to = field(edge, "to");
      const label = field(edge, "label");
      const direction = field(edge, "direction");
      if (
        !isText(from, limits.nodeKeyChars) ||
        !keys.has(from) ||
        !isText(to, limits.nodeKeyChars) ||
        !keys.has(to)
      ) {
        return invalid("線の端に対応する項目がありません。");
      }
      if (
        !isText(label, limits.edgeLabelChars) ||
        (direction !== "forward" && direction !== "none")
      ) {
        return invalid("線のラベルまたは向きが正しくありません。");
      }
      const signature = JSON.stringify(
        direction === "none" && from > to
          ? [to, from, label, direction]
          : [from, to, label, direction],
      );
      if (seen.has(signature)) {
        if (stored) return invalid("線が重複しています。");
        continue;
      }
      seen.add(signature);
      edges.push({ from, to, label, direction });
    }
    if (edges.length !== rawEdges.length)
      fixes.push(CHAT_FIGURE_FIXES.duplicateEdges);
    return {
      ok: true,
      figure: { version: 1, kind: "relation", title, nodes, edges, note },
      fixes,
    };
  } catch {
    return invalid("関係図を検査できませんでした。");
  }
}

export function parseChatFigureInput(
  input: unknown,
  resolveEntry: ResolveEntry,
): ParseResult {
  return parseFigure(input, resolveEntry);
}

export function parseStoredChatFigure(value: unknown): ChatFigure | null {
  const result = parseFigure(value, null);
  return result.ok ? result.figure : null;
}
