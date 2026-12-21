import type { RelationPath, RelationPathRow } from "./codexRelationPaths.js";

type EntryDecision = "allowed" | "hidden" | "suppress";

interface RelationDisplay {
  readonly forwardLabel: string;
  readonly inverseLabel: string | null;
  readonly directionality: RelationPathRow["directionality"];
}

export interface RelationPathSendInput {
  readonly path: RelationPath;
  readonly entryNames: ReadonlyMap<string, string>;
  readonly relationDisplays: ReadonlyMap<string, RelationDisplay>;
  readonly shownDecisions: ReadonlyMap<string, EntryDecision>;
  readonly currentDecisions: ReadonlyMap<string, EntryDecision>;
}

export type RelationPathSendResult =
  | { kind: "ok"; text: string; entryIds: readonly string[] }
  | {
      kind: "blocked";
      reason:
        | "hidden_entry"
        | "missing_decision"
        | "missing_entry_name"
        | "missing_relation_display"
        | "invalid_path";
    }
  | { kind: "changed" };

// 案。統合の確認まで決定ではない。
const pathText = {
  forward: "順向き",
  reverse: "逆向き",
  symmetric: "対称",
  relation: (label: string, direction: string) => `${label}（${direction}）`,
  relationSeparator: "、",
  hop: (from: string, relations: string, to: string) =>
    `${from} — ${relations}→ ${to}`,
  lineSeparator: "\n",
};

export function prepareRelationPathSend({
  path: { entryIds, hops },
  entryNames,
  relationDisplays,
  shownDecisions,
  currentDecisions,
}: RelationPathSendInput): RelationPathSendResult {
  if (!hops.length || entryIds.length !== hops.length + 1) {
    return { kind: "blocked", reason: "invalid_path" };
  }

  let changed = false;
  let hidden = false;
  for (const id of entryIds) {
    const shown = shownDecisions.get(id);
    const current = currentDecisions.get(id);
    if (shown === undefined || current === undefined) {
      return { kind: "blocked", reason: "missing_decision" };
    }
    if (shown !== current) changed = true;
    if (current === "hidden") hidden = true;
  }
  if (changed) return { kind: "changed" };
  if (hidden) return { kind: "blocked", reason: "hidden_entry" };

  const lines: string[] = [];
  for (const [index, { fromId, toId, relations }] of hops.entries()) {
    if (
      fromId !== entryIds[index] ||
      toId !== entryIds[index + 1] ||
      !relations.length
    ) {
      return { kind: "blocked", reason: "invalid_path" };
    }
    const from = entryNames.get(fromId);
    const to = entryNames.get(toId);
    if (!from?.trim() || !to?.trim()) {
      return { kind: "blocked", reason: "missing_entry_name" };
    }

    const labels: string[] = [];
    for (const { relationId, reversed } of relations) {
      const relation = relationDisplays.get(relationId);
      if (!relation) {
        return { kind: "blocked", reason: "missing_relation_display" };
      }
      const symmetric = relation.directionality === "symmetric";
      const label =
        reversed && !symmetric
          ? (relation.inverseLabel ?? relation.forwardLabel)
          : relation.forwardLabel;
      if (!label?.trim()) {
        return { kind: "blocked", reason: "missing_relation_display" };
      }
      const direction = symmetric
        ? pathText.symmetric
        : reversed
          ? pathText.reverse
          : pathText.forward;
      labels.push(pathText.relation(label, direction));
    }
    lines.push(pathText.hop(from, labels.join(pathText.relationSeparator), to));
  }
  return { kind: "ok", text: lines.join(pathText.lineSeparator), entryIds };
}
