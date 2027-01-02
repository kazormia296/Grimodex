import {
  setCodexRelationCategories,
  type CodexRelationRow,
} from "../codexRelationApi";
import { closedNameKey } from "./names";
import type { captureScope } from "./relationClassifyGuard";
import {
  parseRelationClassifyResponse,
  RelationClassifyResponseError,
} from "./parseRelationClassifyResponse";
import {
  readClassificationList,
  WRITE_LIMIT,
  type ClassificationList,
} from "./relationClassifyData";

export interface ClassifiedGroup {
  name: string;
  category: string;
  relations: Pick<
    CodexRelationRow,
    "id" | "fromCodexId" | "toCodexId" | "directionality"
  >[];
}
export type WriteOutcome =
  | { kind: "stopped" }
  | { kind: "failed"; tried: string[] }
  | {
      kind: "result";
      tried: string[];
      done: number;
      skipped: number;
      pending: number;
      groups: ClassifiedGroup[];
    };

export async function applyClassifications(
  projectId: string,
  text: string,
  sentNames: string[],
  before: ClassificationList,
  scope: ReturnType<typeof captureScope>,
): Promise<WriteOutcome> {
  if (!scope.canWrite()) return { kind: "stopped" };
  const { closedNameKeys } = await readClassificationList(projectId);
  if (!scope.canWrite()) return { kind: "stopped" };
  let assignments: Map<string, string>;
  try {
    ({ assignments } = parseRelationClassifyResponse(text, {
      sentNames,
      allExistingCategories: before.allExistingCategories,
      closedNameKeys,
    }));
  } catch (error) {
    if (error instanceof RelationClassifyResponseError)
      return { kind: "failed", tried: sentNames };
    throw error;
  }
  const tried = sentNames.filter((name) => !assignments.has(name));
  const targets = sentNames.flatMap((name) => {
    const category = assignments.get(name);
    if (!category) return [];
    return (before.targets.get(name) ?? []).map((row) => ({
      ...row,
      name,
      category,
    }));
  });
  const applied = new Map<string, ClassifiedGroup>();
  let done = 0,
    skipped = 0;
  const canContinue = () =>
    done > 0 ? scope.current() && !scope.restricted() : scope.canWrite();
  for (let start = 0; start < targets.length; start += WRITE_LIMIT) {
    if (!canContinue()) {
      if (!done) return { kind: "stopped" };
      break;
    }
    const batch = targets.slice(start, start + WRITE_LIMIT);
    try {
      const now = await readClassificationList(
        projectId,
        undefined,
        new Set(batch.map((row) => row.id)),
      );
      const items = batch.flatMap(({ name, id, baseVersion, category }) => {
        if (
          now.closedNameKeys.has(closedNameKey(category)) ||
          !now.targets.get(name)?.some((row) => row.id === id)
        )
          return [];
        return [{ id, baseVersion, category }];
      });
      if (!canContinue()) {
        if (!done) return { kind: "stopped" };
        break;
      }
      skipped += batch.length - items.length;
      if (!items.length) continue;
      const { appliedIds, skippedIds } = await setCodexRelationCategories(
        projectId,
        "ai",
        items,
      );
      if (!scope.current()) return { kind: "stopped" };
      done += appliedIds.length;
      skipped += skippedIds.length;
      const written = new Set(appliedIds);
      for (const { name, id, category } of batch) {
        if (!written.has(id)) continue;
        const relation = now.endpoints.get(id);
        if (!relation) continue;
        const group: ClassifiedGroup = applied.get(name) ?? {
          name,
          category,
          relations: [],
        };
        group.relations.push(relation);
        applied.set(name, group);
      }
    } catch {
      if (done) break;
      return scope.canWrite() ? { kind: "failed", tried } : { kind: "stopped" };
    }
  }
  if (!scope.current()) return { kind: "stopped" };
  return {
    kind: "result",
    tried,
    done,
    skipped,
    pending: targets.length - done - skipped,
    groups: [...applied.values()],
  };
}
