import { db } from "@/db/client";
import { codexEntries, codexTypes } from "@/db/schema";
import { eq } from "drizzle-orm";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";

function readAliases(raw: string | null): string[] | null {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) &&
      value.every((item) => typeof item === "string")
      ? value
      : null;
  } catch {
    return null;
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

  const skipped: { id: string; name: string }[] = [];
  const data = [];
  for (const entry of entries) {
    const aliases = readAliases(entry.aliases);
    if (aliases === null) {
      skipped.push({ id: entry.id, name: entry.name });
      continue;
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
    skipped,
    isCurrent: () =>
      project === getProjectRevision() &&
      workspace === getWorkspaceBindingRevision(),
  };
}

export async function exportCodexJson(): Promise<string> {
  return (await prepareCodexExport()).json;
}
