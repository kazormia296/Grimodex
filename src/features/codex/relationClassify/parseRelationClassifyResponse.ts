import { extractJsonObject } from "@/prompts/shared/jsonContract";
import {
  CATEGORY_LENGTH,
  CATEGORY_LIMIT,
  checkName,
  closedNameKey,
} from "./names";

export class RelationClassifyResponseError extends Error {
  constructor() {
    super("No valid relation assignments");
    this.name = "RelationClassifyResponseError";
  }
}

interface ResponseContext {
  sentNames: readonly string[];
  allExistingCategories: readonly string[];
  closedNameKeys: ReadonlySet<string>;
}

function readAssignments(text: string): unknown[] {
  const raw = extractJsonObject(text);
  if (!raw) throw new RelationClassifyResponseError();
  let parsed: { assignments?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RelationClassifyResponseError();
  }
  if (!Array.isArray(parsed.assignments))
    throw new RelationClassifyResponseError();
  return parsed.assignments;
}

export function parseRelationClassifyResponse(
  text: string,
  { sentNames, allExistingCategories, closedNameKeys }: ResponseContext,
) {
  const rows = readAssignments(text);
  const sent = new Set(sentNames);
  const categories = new Set(allExistingCategories);
  const assignments = new Map<string, string>();
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const { name, category } = row as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      typeof category !== "string" ||
      !sent.has(name) ||
      assignments.has(name)
    )
      continue;

    const checked = checkName(category, CATEGORY_LENGTH);
    if (checked.error || closedNameKeys.has(closedNameKey(checked.name)))
      continue;
    if (!categories.has(checked.name) && categories.size >= CATEGORY_LIMIT)
      continue;
    categories.add(checked.name);
    assignments.set(name, checked.name);
  }
  if (rows.length && !assignments.size)
    throw new RelationClassifyResponseError();
  return { assignments, discarded: rows.length - assignments.size };
}
