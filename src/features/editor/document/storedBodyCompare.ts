/**
 * 保存された本文と、欄の下書きを「同じ文か」比べる共通の判定。
 *
 * 保存の形（平文・保存済みの HTML・AI や MCP が書いた doc・空）と、欄が書く doc の形は
 * 違う。比べる時だけ両方を同じ正規の形にそろえる。保存する文は変えない。
 *
 * そろえるのは見える文に影響しない差だけ：
 * - 空の本文（`""`・`{}`・空の段落だけ・末尾の空の段落）
 * - 値が null・未定義の属性（書いていないのと同じ）
 * - 属性と key の順
 * - 改行の種類（readStoredBody が平文を段落にする時に CRLF・CR を LF にする）
 *
 * 出典の印・lint の無効化・文字そのものは残るので、違う内容は違うと数える。
 */
import type { JSONContent } from "@tiptap/core";
import { centralSchema, readStoredBody } from "./readStoredBody";

type Json = Record<string, unknown>;

const isPlainEmpty = (value: unknown): boolean =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === 0;

/** null・未定義の値を落とし、key を並べ替える。配列の順は変えない。 */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === "object") {
    const source = value as Json;
    const out: Json = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item === null || item === undefined) continue;
      const canonical = canonicalValue(item);
      // 中身が全部既定の値だった属性（`attrs: { lintDisabled: null }`）は無いのと同じ。
      if (isPlainEmpty(canonical)) continue;
      out[key] = canonical;
    }
    return out;
  }
  return value;
}

/**
 * 中央の schema を通して、既定の属性（箇条の `tight` や出典の `manualOverride` など）を
 * 両側に同じく埋める。schema に無い形なら、そのまま比べる。
 */
function schemaDoc(doc: JSONContent): JSONContent {
  try {
    return centralSchema().nodeFromJSON(doc).toJSON() as JSONContent;
  } catch {
    return doc;
  }
}

/** 文字の無い段落（属性だけの段落を含む）。 */
const isBlankParagraph = (node: JSONContent): boolean =>
  node.type === "paragraph" && !node.content?.length;

/**
 * 保存された本文か、欄の下書き（doc の JSON）を、比べられる文字列にする。
 * 空の本文は `""`。同じ文の 2 つは同じ文字列になる。
 */
export function canonicalStoredBody(raw: string | null | undefined): string {
  // 送る前の欄の空（`{}`）は空の本文。
  if (raw === "{}") return "";
  const read = readStoredBody(raw);
  if (read === "") return "";
  const doc = schemaDoc(read);
  const content = [...(doc.content ?? [])];
  while (content.length > 0 && isBlankParagraph(content[content.length - 1])) {
    content.pop();
  }
  if (content.length === 0) return "";
  return JSON.stringify(canonicalValue({ type: "doc", content }));
}

/** 2 つの本文が同じ文か。 */
export function sameStoredBody(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  return canonicalStoredBody(a) === canonicalStoredBody(b);
}
