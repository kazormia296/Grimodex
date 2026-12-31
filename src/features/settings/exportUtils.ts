import { db } from "@/db/client";
import { codexEntries, codexTypes } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";

/**
 * 文字列の配列として読める別名は配列で返す。読めない列（壊れた JSON、配列でない値、
 * 文字列以外が混じる配列）は、保存されている文字列のまま返す（空の配列に置き換えない）。
 */
function readAliases(raw: string | null): string[] | string {
  if (raw === null || raw.trim() === "") return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) &&
      value.every((item) => typeof item === "string")
      ? value
      : raw;
  } catch {
    return raw;
  }
}

export async function prepareCodexExport() {
  const projectId = getCurrentProjectId();
  const project = getProjectRevision();
  const workspace = getWorkspaceBindingRevision();
  const types = await db
    .select()
    .from(codexTypes)
    .where(eq(codexTypes.projectId, projectId));

  const entries = await db
    .select()
    .from(codexEntries)
    .where(eq(codexEntries.projectId, projectId));

  const typeMap = Object.fromEntries(types.map((t) => [t.slug, t.label]));

  const unreadable: { id: string; name: string }[] = [];
  const data = [];
  for (const entry of entries) {
    const aliases = readAliases(entry.aliases);
    if (typeof aliases === "string") {
      unreadable.push({ id: entry.id, name: entry.name });
    }
    data.push({
      id: entry.id,
      type: typeMap[entry.type] ?? entry.type,
      name: entry.name,
      aliases,
      summary: summaryPlain(entry.summary ?? ""),
    });
  }

  return {
    json: JSON.stringify(data, null, 2),
    count: data.length,
    unreadable,
    isCurrent: () =>
      project === getProjectRevision() &&
      workspace === getWorkspaceBindingRevision(),
  };
}

export async function exportCodexJson(): Promise<string> {
  return (await prepareCodexExport()).json;
}
