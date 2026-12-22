import type { RelationPath, RelationPathRow } from "./codexRelationPaths.js";

type EntryDecision = "allowed" | "hidden" | "suppress";

interface RelationDisplay {
  readonly forwardLabel: string;
  readonly inverseLabel: string | null;
  readonly directionality: RelationPathRow["directionality"];
}

export interface RelationPathSendInput {
  readonly path: RelationPath;
  readonly lang: "ja" | "en";
  readonly entryNames: ReadonlyMap<string, string>;
  readonly entryTypeLabels: ReadonlyMap<string, string>;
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
        | "missing_entry_type"
        | "missing_relation_display"
        | "invalid_path";
    }
  | { kind: "changed" };

const pathText = {
  ja: {
    distinguish: (name: string, type: string, number?: number) =>
      `${name}（${type}${number ? `・${number}` : ""}）`,
    sentence: (
      left: string,
      right: string,
      label: string,
      symmetric: boolean,
    ) =>
      symmetric
        ? `${left}と${right}は${label}。`
        : `${right}は${left}の${label}。`,
    separator: "",
  },
  en: {
    distinguish: (name: string, type: string, number?: number) =>
      `${name} (${type}${number ? ` ${number}` : ""})`,
    sentence: (left: string, right: string, label: string) =>
      `${right} is ${left}'s ${label}.`,
    separator: " ",
  },
};

function normalizeName(name: string | undefined) {
  return name?.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

function groupByLabel(
  ids: Iterable<string>,
  labels: ReadonlyMap<string, string>,
) {
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const label = normalizeName(labels.get(id));
    if (!label) return null;
    const group = groups.get(label);
    if (group) group.push(id);
    else groups.set(label, [id]);
  }
  return groups;
}

export function prepareRelationPathSend({
  path: { entryIds, hops },
  lang,
  entryNames,
  entryTypeLabels,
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

  for (const [index, { fromId, toId, relations }] of hops.entries()) {
    if (
      fromId !== entryIds[index] ||
      toId !== entryIds[index + 1] ||
      !relations.length
    ) {
      return { kind: "blocked", reason: "invalid_path" };
    }
  }

  const format = pathText[lang];
  const byName = groupByLabel(new Set(entryIds), entryNames);
  if (!byName) return { kind: "blocked", reason: "missing_entry_name" };
  const names = new Map<string, string>();
  for (const [name, ids] of byName) {
    if (ids.length === 1) {
      names.set(ids[0], name);
      continue;
    }
    const byType = groupByLabel(ids, entryTypeLabels);
    if (!byType) return { kind: "blocked", reason: "missing_entry_type" };
    for (const [type, sameType] of byType) {
      for (const [index, id] of sameType.entries()) {
        const number = sameType.length > 1 ? index + 1 : undefined;
        names.set(id, format.distinguish(name, type, number));
      }
    }
  }

  const sentences: string[] = [];
  for (const { fromId, toId, relations } of hops) {
    const left = names.get(fromId)!;
    const right = names.get(toId)!;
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
      const swap = reversed && !symmetric && !inverse;
      sentences.push(
        swap
          ? format.sentence(right, left, label, false)
          : format.sentence(left, right, label, symmetric),
      );
    }
  }
  const text = sentences.join(format.separator);
  if (shown && shown.text !== text) return { kind: "changed" };
  return { kind: "ok", text, entryIds };
}
