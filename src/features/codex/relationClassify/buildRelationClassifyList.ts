import type {
  codexEntries,
  codexEntryPhases,
  codexRelations,
} from "@/db/schema";
import { readSurfaceArray } from "../newEntryName";
import { canIncludeResolvedCodexContext } from "../context/codexVisibilityPolicy";
import {
  CATEGORY_LENGTH,
  CATEGORY_LIMIT,
  checkName,
  closedNameKey,
  compareCodePoints,
} from "./names";

const RELATION_LIMIT = 100;
const RELATION_LENGTH = 80;

type Entry = Pick<
  typeof codexEntries.$inferSelect,
  "id" | "name" | "aliases" | "contextMode"
>;
type Phase = Pick<
  typeof codexEntryPhases.$inferSelect,
  "entryId" | "contextModeOverride"
>;
type Relation = Pick<
  typeof codexRelations.$inferSelect,
  | "id"
  | "fromCodexId"
  | "toCodexId"
  | "relationType"
  | "label"
  | "category"
  | "version"
>;
type Target = { id: string; baseVersion: number };

export interface RelationClassifyInput {
  entries: readonly Entry[];
  phases: readonly Phase[];
  relations: readonly Relation[];
  triedNames?: ReadonlySet<string>;
}

export class UnreadableAliasesError extends Error {
  constructor() {
    super("Cannot check private aliases");
    this.name = "UnreadableAliasesError";
  }
}

function relationNameInput(row: Pick<Relation, "label" | "relationType">) {
  if (row.label?.trim()) return row.label;
  return row.relationType === "custom" ? null : row.relationType;
}

export function matchesRelationName(
  row: Pick<Relation, "label" | "relationType">,
  name: string,
) {
  const input = relationNameInput(row);
  return input !== null && checkName(input, RELATION_LENGTH).name === name;
}

function visibility(entries: readonly Entry[], phases: readonly Phase[]) {
  const closedByPhase = new Set<string>();
  for (const { entryId, contextModeOverride } of phases) {
    if (
      contextModeOverride !== null &&
      !canIncludeResolvedCodexContext(contextModeOverride, "current-mention")
    ) {
      closedByPhase.add(entryId);
    }
  }

  const openIds = new Set<string>();
  const keys = new Set<string>();
  for (const entry of entries) {
    if (
      !closedByPhase.has(entry.id) &&
      canIncludeResolvedCodexContext(entry.contextMode, "current-mention")
    ) {
      openIds.add(entry.id);
      continue;
    }
    const aliases = readSurfaceArray(entry.aliases);
    if (!aliases.readable) throw new UnreadableAliasesError();
    for (const name of [entry.name, ...aliases.values]) {
      const key = closedNameKey(name);
      if (key) keys.add(key);
    }
  }
  return {
    openIds,
    closedNameKeys: new Set([...keys].sort(compareCodePoints)),
  };
}

// 文字と長さは元の表記ごとに数え、公開範囲は同じ名前の全行を見てから決める。
function nameGroups(lengthLimit: number) {
  const invalidCharacters = new Set<string>();
  const tooLong = new Set<string>();
  const openByName = new Map<string, boolean>();

  function add(raw: string, open: boolean) {
    const result = checkName(raw, lengthLimit);
    if (result.error) {
      (result.error === "tooLong" ? tooLong : invalidCharacters).add(raw);
      return;
    }
    openByName.set(result.name, open || openByName.get(result.name) === true);
    return result.name;
  }

  function collect(closedKeys: ReadonlySet<string>) {
    const names: string[] = [];
    const excluded = {
      invalidCharacters: invalidCharacters.size,
      tooLong: tooLong.size,
      closedOnly: 0,
      closedName: 0,
    };
    for (const [name, open] of openByName) {
      if (!open) excluded.closedOnly++;
      else if (closedKeys.has(closedNameKey(name))) excluded.closedName++;
      else names.push(name);
    }
    return { names, excluded };
  }
  return { add, collect };
}

/** 一作品の全行から、確認用の名前と端末内で照合する情報を組み立てる。 */
export function buildRelationClassifyList({
  entries,
  phases,
  relations,
  triedNames = new Set<string>(),
}: RelationClassifyInput) {
  const { openIds, closedNameKeys } = visibility(entries, phases);
  const labels = nameGroups(RELATION_LENGTH);
  const categories = nameGroups(CATEGORY_LENGTH);
  const candidates = new Map<string, Target[]>();
  let unnamedRelations = 0;

  for (const row of relations) {
    const open = openIds.has(row.fromCodexId) && openIds.has(row.toCodexId);
    if (row.category !== null) {
      categories.add(row.category, open);
      continue;
    }

    const label = relationNameInput(row);
    if (label === null) {
      unnamedRelations++;
      continue;
    }
    const name = labels.add(label, open);
    if (!name || !open) continue;
    const group = candidates.get(name) ?? [];
    group.push({ id: row.id, baseVersion: row.version });
    candidates.set(name, group);
  }

  const { names, excluded } = labels.collect(closedNameKeys);
  names.sort(
    (a, b) =>
      Number(triedNames.has(a)) - Number(triedNames.has(b)) ||
      compareCodePoints(a, b),
  );
  const relationNames = names.slice(0, RELATION_LIMIT);
  const targets = new Map<string, Target[]>();
  for (const name of relationNames) {
    const rows = candidates.get(name)!;
    targets.set(
      name,
      rows.sort((a, b) => compareCodePoints(a.id, b.id)),
    );
  }

  const existing = categories.collect(closedNameKeys);
  const allExistingCategories = existing.names.sort(compareCodePoints);
  const existingCategories = allExistingCategories.slice(0, CATEGORY_LIMIT);
  return {
    relationNames,
    existingCategories,
    allExistingCategories,
    targets,
    closedNameKeys,
    unnamedRelations,
    excluded,
    excludedCategories: {
      ...existing.excluded,
      overLimit: allExistingCategories.length - existingCategories.length,
    },
    deferred: names.length - relationNames.length,
  };
}
