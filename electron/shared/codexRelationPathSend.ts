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
  readonly shown: {
    readonly decisions: ReadonlyMap<string, EntryDecision>;
    readonly text: string;
  } | null;
  readonly currentDecisions: ReadonlyMap<string, EntryDecision>;
}

/** ok は初回の表示用の文、shown がある時は見せた文と同じ文を返す。 */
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

function normalizeName(name: string | undefined) {
  return name?.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

export function prepareRelationPathSend({
  path: { entryIds, hops },
  entryNames,
  relationDisplays,
  shown,
  currentDecisions,
}: RelationPathSendInput): RelationPathSendResult {
  if (!hops.length || entryIds.length !== hops.length + 1) {
    return { kind: "blocked", reason: "invalid_path" };
  }

  let changed = false;
  let hidden = false;
  for (const id of entryIds) {
    const current = currentDecisions.get(id);
    const previous = shown?.decisions.get(id);
    if (current === undefined || (shown && previous === undefined)) {
      return { kind: "blocked", reason: "missing_decision" };
    }
    if (shown && previous !== current) changed = true;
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
    const from = normalizeName(entryNames.get(fromId));
    const to = normalizeName(entryNames.get(toId));
    if (!from || !to) {
      return { kind: "blocked", reason: "missing_entry_name" };
    }

    const labels: string[] = [];
    for (const { relationId, reversed } of relations) {
      const relation = relationDisplays.get(relationId);
      if (!relation) {
        return { kind: "blocked", reason: "missing_relation_display" };
      }
      const symmetric = relation.directionality === "symmetric";
      const inverse = reversed && !symmetric && relation.inverseLabel?.trim();
      const label = normalizeName(inverse || relation.forwardLabel);
      if (!label) {
        return { kind: "blocked", reason: "missing_relation_display" };
      }
      const direction = symmetric
        ? pathText.symmetric
        : reversed && !inverse
          ? pathText.reverse
          : pathText.forward;
      labels.push(pathText.relation(label, direction));
    }
    lines.push(pathText.hop(from, labels.join(pathText.relationSeparator), to));
  }
  const text = lines.join(pathText.lineSeparator);
  if (shown && shown.text !== text) return { kind: "changed" };
  return { kind: "ok", text, entryIds };
}
