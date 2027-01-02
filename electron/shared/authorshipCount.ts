import { readRubyAuthorship } from "./rubyAuthorship.js";

export interface AuthorshipCounts {
  human: number;
  ai: number;
  unknown: number;
  unmarked: number;
  aiByModel: Record<string, number>;
}

export function authorshipTotal(counts: AuthorshipCounts): number {
  return counts.human + counts.ai + counts.unknown + counts.unmarked;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function utf16Length(text: string): number {
  return text.length;
}

/** 印の属性（印が無ければ undefined）の出どころへ、length 字を足す。 */
function addLength(
  mark: Record<string, unknown> | undefined,
  length: number,
  counts: AuthorshipCounts,
) {
  const attrs = asObject(mark?.attrs);
  const source = mark
    ? attrs && Object.hasOwn(attrs, "source")
      ? attrs.source
      : "human"
    : undefined;

  switch (source) {
    case "human":
    case "unknown":
      counts[source] += length;
      break;
    case "ai": {
      const model =
        typeof attrs?.model === "string" && attrs.model !== ""
          ? attrs.model
          : "__unknown_model__";
      counts.ai += length;
      counts.aiByModel[model] = (counts.aiByModel[model] ?? 0) + length;
      break;
    }
    default:
      counts.unmarked += length;
  }
}

function authorshipMarkOf(
  node: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return Array.isArray(node.marks)
    ? asObject(node.marks.find((mark) => asObject(mark)?.type === "authorship"))
    : undefined;
}

function countText(node: Record<string, unknown>, counts: AuthorshipCounts) {
  if (typeof node.text !== "string") return;
  addLength(authorshipMarkOf(node), utf16Length(node.text), counts);
}

/** ルビは親文字だけを数える（ふりがなは数えない）。文字ごとの印の控えがあれば、それで分ける。 */
function countRuby(node: Record<string, unknown>, counts: AuthorshipCounts) {
  const attrs = asObject(node.attrs);
  const base = attrs?.base;
  if (typeof base !== "string") return;
  const mark = authorshipMarkOf(node);
  const runs = readRubyAuthorship(
    base,
    attrs?.baseAuthorship,
    asObject(mark?.attrs) ?? null,
  );
  if (!runs) {
    addLength(mark, utf16Length(base), counts);
    return;
  }
  for (const run of runs) {
    addLength(run.attrs ? { attrs: run.attrs } : undefined, run.length, counts);
  }
}

function countNodes(doc: unknown, rubyOnly: boolean): AuthorshipCounts {
  const counts: AuthorshipCounts = {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: 0,
    aiByModel: Object.create(null) as Record<string, number>,
  };

  function walk(node: Record<string, unknown> | undefined): void {
    if (!node || node.type === "sceneBeat") return;
    if (node.type === "text" && !rubyOnly) countText(node, counts);
    if (node.type === "ruby") countRuby(node, counts);
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(asObject(child));
    }
  }

  const root = asObject(doc);
  if (root?.type === "doc") walk(root);
  return counts;
}

export function countDoc(doc: unknown): AuthorshipCounts {
  return countNodes(doc, false);
}

/**
 * ルビの親文字だけを数える。authorship_spans の行は位置で文字を指し、ルビは何文字でも
 * 1 位置なので、行から数える集計には、ここで数えた分を本文から足す。
 */
export function countDocRuby(doc: unknown): AuthorshipCounts {
  return countNodes(doc, true);
}

export function parseDoc(text: string): Record<string, unknown> | undefined {
  try {
    const doc = asObject(JSON.parse(text));
    return doc?.type === "doc" ? doc : undefined;
  } catch {
    return undefined;
  }
}

export function countJsonOrPlain(text: string): AuthorshipCounts {
  const doc = parseDoc(text);
  if (doc) return countDoc(doc);
  return {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: utf16Length(text),
    aiByModel: {},
  };
}
