import { pmJsonNodeSize } from "@/features/attribution/sceneBeatRanges";

interface PMNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: PMMark[];
  content?: PMNode[];
}

interface PMMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export type ExtractedMarkType =
  | "authorship"
  | "comment"
  | "annotation"
  | "lintDisable";

/** [from, to) は Markdown の文字位置ではなく、元の ProseMirror 文書の選択範囲。 */
export interface ExtractedMark {
  type: ExtractedMarkType;
  from: number;
  to: number;
  attrs: Record<string, unknown>;
}

export interface MarksSidecar {
  schemaVersion: 1;
  marks: ExtractedMark[];
}

const EXCLUDED_MARKS = new Set(["foreshadowSetup", "foreshadowPayoff"]);

const MARK_TYPE_MAP: Record<string, ExtractedMarkType> = {
  authorship: "authorship",
  comment: "comment",
  peAnnotation: "annotation",
  lintDisable: "lintDisable",
};

function mapMarkType(pmType: string): ExtractedMarkType | null {
  return MARK_TYPE_MAP[pmType] ?? null;
}

function normalizeAttrs(
  type: ExtractedMarkType,
  attrs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const raw = attrs ?? {};
  switch (type) {
    case "authorship":
      return {
        source: raw.source ?? "human",
        timestamp: raw.timestamp ?? null,
        model: raw.model ?? null,
        chatMessageId: raw.chatMessageId ?? null,
        traceId: raw.traceId ?? null,
        toolName: raw.toolName ?? null,
        toolVersion: raw.toolVersion ?? null,
        manualOverride: raw.manualOverride ?? false,
        originalLength: raw.originalLength ?? null,
      };
    case "comment":
      return {
        text: raw.text ?? "",
        createdAt: raw.createdAt ?? null,
      };
    case "annotation":
      return {
        annotationId: raw.annotationId ?? null,
        category: raw.category ?? "consistency_anchor",
        severity: raw.severity ?? "warning",
        status: raw.status ?? "open",
      };
    case "lintDisable":
      return {
        rules: Array.isArray(raw.rules) ? raw.rules : ["*"],
      };
  }
}

/** Walk a ProseMirror JSON doc and collect exportable mark ranges. */
export function extractMarksFromPmDoc(contentJson: string): MarksSidecar {
  if (!contentJson || contentJson === "{}") {
    return { schemaVersion: 1, marks: [] };
  }

  let doc: PMNode;
  try {
    doc = JSON.parse(contentJson) as PMNode;
  } catch {
    return { schemaVersion: 1, marks: [] };
  }

  const marks: ExtractedMark[] = [];

  function walk(node: PMNode, pos: number): number {
    if (node.type === "text") {
      const end = pos + pmJsonNodeSize(node);
      for (const mark of node.marks ?? []) {
        if (EXCLUDED_MARKS.has(mark.type)) continue;
        const mapped = mapMarkType(mark.type);
        if (!mapped) continue;
        marks.push({
          type: mapped,
          from: pos,
          to: end,
          attrs: normalizeAttrs(mapped, mark.attrs),
        });
      }
      return end;
    }

    // Beat のマークは出力しないが、後続の位置には中身も含める。
    if (node.type === "sceneBeat" || !node.content?.length) {
      return pos + pmJsonNodeSize(node);
    }

    const boundary = node.type === "doc" ? 0 : 1;
    let cursor = pos + boundary;
    for (const child of node.content) {
      cursor = walk(child, cursor);
    }
    return cursor + boundary;
  }

  walk(doc, 0);
  return { schemaVersion: 1, marks };
}
