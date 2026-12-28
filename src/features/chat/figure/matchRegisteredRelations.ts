import type { ChatFigure } from "@/../electron/shared/chatFigure";
import type { CodexRelationRow } from "@/features/codex/codexRelationApi";
import { normalizeRelationLabel } from "@/features/codex/extraction/relationVocabulary";

type Relation = Pick<
  CodexRelationRow,
  | "fromCodexId"
  | "toCodexId"
  | "directionality"
  | "label"
  | "inverseLabel"
  | "relationType"
>;

export function matchRegisteredRelations(
  figure: ChatFigure,
  relations: readonly Relation[],
): boolean[] {
  const ids = new Map(figure.nodes.map(({ key, codexId }) => [key, codexId]));
  return figure.edges.map((edge) => {
    const from = ids.get(edge.from);
    const to = ids.get(edge.to);
    if (from == null || to == null) return false;

    const label = normalizeRelationLabel(edge.label);
    return relations.some((row) => {
      const forward = row.fromCodexId === from && row.toCodexId === to;
      const reverse = row.fromCodexId === to && row.toCodexId === from;
      if (!forward && !reverse) return false;
      const symmetric = row.directionality === "symmetric";
      if (!symmetric && edge.direction !== "forward") return false;
      if (forward || symmetric) {
        const primary = row.label?.trim() || row.relationType;
        if (normalizeRelationLabel(primary) === label) return true;
        if (!symmetric) return false;
      }
      return (
        row.inverseLabel !== null &&
        normalizeRelationLabel(row.inverseLabel) === label
      );
    });
  });
}
