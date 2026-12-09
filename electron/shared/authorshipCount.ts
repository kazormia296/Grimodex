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

function countText(node: Record<string, unknown>, counts: AuthorshipCounts) {
  if (typeof node.text !== "string") return;
  const length = utf16Length(node.text);
  const mark = Array.isArray(node.marks)
    ? asObject(node.marks.find((mark) => asObject(mark)?.type === "authorship"))
    : undefined;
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

export function countDoc(doc: unknown): AuthorshipCounts {
  const counts: AuthorshipCounts = {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: 0,
    aiByModel: Object.create(null) as Record<string, number>,
  };

  function walk(node: Record<string, unknown> | undefined): void {
    if (!node || node.type === "sceneBeat") return;
    if (node.type === "text") countText(node, counts);
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(asObject(child));
    }
  }

  const root = asObject(doc);
  if (root?.type === "doc") walk(root);
  return counts;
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
