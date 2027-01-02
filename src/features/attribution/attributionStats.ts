import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { AuthorshipAttributes } from "./AuthorshipMark";
import { rubyAuthorshipRuns } from "./rubyAuthorshipRuns";

export interface AttributionStats {
  human: number;
  ai: number;
  unknown: number;
  unmarked: number;
  total: number;
  modelBreakdown: Record<string, number>;
}

export function computeAttributionStats(
  doc: ProseMirrorNode,
): AttributionStats {
  const stats: AttributionStats = {
    human: 0,
    ai: 0,
    unknown: 0,
    unmarked: 0,
    total: 0,
    modelBreakdown: {},
  };

  const add = (
    attrs: Pick<AuthorshipAttributes, "source" | "model"> | null,
    len: number,
  ) => {
    stats.total += len;
    if (!attrs) {
      stats.unmarked += len;
      return;
    }

    switch (attrs.source) {
      case "human":
        stats.human += len;
        break;
      case "ai":
        stats.ai += len;
        {
          const model = attrs.model || "__unknown_model__";
          stats.modelBreakdown[model] =
            (stats.modelBreakdown[model] ?? 0) + len;
        }
        break;
      case "unknown":
        stats.unknown += len;
        break;
      default:
        stats.unmarked += len;
    }
  };

  doc.descendants((node) => {
    if (node.type.name === "sceneBeat") return false;
    if (node.type.name === "ruby") {
      for (const run of rubyAuthorshipRuns(node)) add(run.attrs, run.length);
      return false;
    }
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === "authorship");
    add(
      mark ? (mark.attrs as AuthorshipAttributes) : null,
      node.text?.length ?? 0,
    );
  });

  return stats;
}
