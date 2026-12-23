import { and, eq, inArray } from "drizzle-orm";

import type { AnalysisReadBasisEntryV1 } from "../../agentRunTypes.js";
import type { CoreCodexEntryContext } from "../../mastraRead/ports.js";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  type CodexDetailDefinition,
  type CodexDetailValue,
} from "../db/schema.js";
import type { CodexTextForAi } from "../features/codex/context/codexAiVisibility.js";
import {
  codexToolRow,
  dropHiddenCodexRows,
  resolveCodexAiVisibility,
  resolveCodexAiVisibilityWithDetails,
  type CodexExposureContext,
} from "./codexVisibility.js";
import { requireCoreProjectId } from "./readContext.js";
import type { CoreToolResult } from "./toolResult.js";

type CodexEntryIdentity = Pick<
  typeof codexEntries.$inferSelect,
  "id" | "name" | "type" | "aliases" | "version"
>;
type CodexEntryDefinition = Pick<
  CodexDetailDefinition,
  "id" | "name" | "includeInContext" | "version"
>;
type CodexEntryValue = Pick<
  CodexDetailValue,
  "id" | "definitionId" | "value" | "version"
>;
type CodexEntryChild = Pick<
  typeof codexEntries.$inferSelect,
  "id" | "name" | "type" | "summary"
> & { version?: number };

function entryNotFound(): CoreToolResult {
  return {
    name: "get_codex_entry",
    content: null,
    summary: "Entry not found",
    tokensUsed: 0,
  };
}

type DetailNode = {
  type?: unknown;
  text?: unknown;
  attrs?: { label?: unknown; base?: unknown } | null;
  content?: unknown;
};

function mentionText(label: unknown): string {
  return typeof label === "string" && label ? `@${label}` : "";
}

// 生の JSON に戻す前は、表示対象外の属性や配列でない content も調べる。
function hasDetailAtom(doc: DetailNode): boolean {
  const stack: unknown[] = [doc];
  while (stack.length) {
    const value = stack.pop();
    if (value === null || typeof value !== "object") continue;
    if (
      "type" in value &&
      (value.type === "mention" || value.type === "ruby")
    ) {
      return true;
    }
    for (const child of Object.values(value)) stack.push(child);
  }
  return false;
}

// 深い doc を再帰的な JSON.stringify や抽出器に渡さず、表示順の text だけにする。
function detailTextNodes(doc: DetailNode) {
  const stack: (DetailNode | null)[] = [doc];
  const content: { type: "text"; text: string }[] = [];
  const loneSurrogate = /[\uD800-\uDFFF]/u;
  let malformed = false;
  while (stack.length) {
    const node = stack.pop();
    if (node == null) {
      malformed = true;
      continue;
    }
    let text = node.text;
    if (node.type === "mention") {
      text = mentionText(node.attrs?.label);
    } else if (node.type === "ruby") {
      text = node.attrs?.base;
    } else if (Array.isArray(node.content)) {
      for (let i = node.content.length - 1; i >= 0; i--) {
        stack.push(node.content[i]);
      }
    } else if (node.content !== undefined) {
      malformed = true;
    }
    if (typeof text !== "string" || !text) continue;
    if (loneSurrogate.test(text)) malformed = true;
    content.push({ type: "text", text });
  }
  return { content, malformed };
}

function detailValueText(
  raw: string,
  ctx: Pick<CoreCodexEntryContext, "extractPlainText">,
): string {
  if (!raw.trim().startsWith("{")) return raw;
  let doc: DetailNode | undefined;
  try {
    // reviver も深い入れ子で再帰するため、復号後に走査する。
    doc = JSON.parse(raw) as DetailNode;
    if (doc.type !== "doc") return raw;
    const { content, malformed } = detailTextNodes(doc);
    if (malformed && !hasDetailAtom(doc)) return raw;
    return ctx.extractPlainText(JSON.stringify({ type: "doc", content }));
  } catch {
    return doc && hasDetailAtom(doc) ? "" : raw;
  }
}

/** legacy と同じ key 順・文字列で、可視性判定を通った値だけを組み立てる。 */
export function assembleCodexEntry(
  entry: CodexEntryIdentity,
  text: CodexTextForAi | undefined,
  definitions: readonly CodexEntryDefinition[],
  values: readonly CodexEntryValue[],
  children: readonly CodexEntryChild[],
  ctx: Pick<CoreCodexEntryContext, "countTokens" | "extractPlainText">,
  includeSourceBasis = false,
): CoreToolResult {
  if (!text) return entryNotFound();
  if (text.released && !text.detailValues) {
    throw new Error("released Codex entry is missing resolved detail values");
  }

  const sourceBasis: AnalysisReadBasisEntryV1[] | undefined = includeSourceBasis
    ? []
    : undefined;
  function recordSource(
    sourceKind: string,
    row: { id: string; version?: number },
  ) {
    if (!sourceBasis) return;
    if (row.version === undefined)
      throw new Error("Missing Codex source version");
    sourceBasis.push({
      sourceKind,
      sourceId: row.id,
      version: String(row.version),
    });
  }
  recordSource("codex_entry", entry);
  const details = definitions
    .filter((definition) => definition.includeInContext)
    .map((definition) => {
      recordSource("codex_detail_definition", definition);
      if (text.released) {
        const raw = text.detailValues!.get(definition.id);
        return {
          field: definition.name,
          value: raw == null ? null : detailValueText(raw, ctx),
        };
      }
      const value = values.find(
        (candidate) => candidate.definitionId === definition.id,
      );
      if (value) recordSource("codex_detail_value", value);
      return {
        field: definition.name,
        value: value?.value == null ? null : detailValueText(value.value, ctx),
      };
    });
  const result = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases ? (JSON.parse(entry.aliases) as string[]) : [],
    summary: text.summary ?? "",
    body: text.content ? ctx.extractPlainText(text.content) : "",
    details,
    children: children.map((child) => {
      recordSource("codex_entry", child);
      return {
        id: child.id,
        name: child.name,
        type: child.type,
        summary: child.summary ?? "",
      };
    }),
  };
  const json = JSON.stringify(result);
  return {
    name: "get_codex_entry",
    content: result,
    summary: `${entry.name} (${entry.type})`,
    tokensUsed: ctx.countTokens(json),
    ...(sourceBasis && { sourceBasis }),
  };
}

export async function getCodexEntry(
  ctx: CoreCodexEntryContext & CodexExposureContext,
  params: Record<string, unknown>,
  includeSourceBasis = false,
): Promise<CoreToolResult> {
  const id = String(params["id"] ?? "").trim();
  if (!id) {
    return {
      name: "get_codex_entry",
      content: null,
      summary: "No id provided",
      tokensUsed: 0,
    };
  }

  const projectId = requireCoreProjectId(ctx);
  const db = ctx.getDb();
  const entryScope = and(
    eq(codexEntries.id, id),
    eq(codexEntries.projectId, projectId),
  );
  const [entry] = await db.select().from(codexEntries).where(entryScope);
  if (!entry) return entryNotFound();
  ctx.exposure?.read([entry]);

  const sceneId = ctx.getTreeState().activeSceneId;
  const { texts } = await resolveCodexAiVisibilityWithDetails(ctx, {
    entryIds: [id],
    projectId,
    sceneId,
    withContent: true,
  });
  const text = texts.get(id);
  if (!text) return entryNotFound();

  const definitions = await db
    .select()
    .from(codexDetailDefinitions)
    .where(
      and(
        eq(codexDetailDefinitions.projectId, projectId),
        eq(codexDetailDefinitions.typeSlug, entry.type),
      ),
    );
  const values = await db
    .select()
    .from(codexDetailValues)
    .where(
      includeSourceBasis
        ? inArray(
            codexDetailValues.entryId,
            db
              .select({ id: codexEntries.id })
              .from(codexEntries)
              .where(entryScope),
          )
        : eq(codexDetailValues.entryId, id),
    );
  const references = new Map<string, string>();
  for (const definition of definitions) {
    if (
      !definition.includeInContext ||
      definition.fieldType !== "codex_reference"
    )
      continue;
    const target = text.released
      ? text.detailValues?.get(definition.id)
      : values.find((value) => value.definitionId === definition.id)?.value;
    if (target != null) references.set(definition.id, target);
  }
  const { texts: visibleReferences } = await resolveCodexAiVisibility(ctx, {
    entryIds: [...new Set(references.values())],
    projectId,
    sceneId,
  });
  const visibleDefinitions = definitions.filter((definition) => {
    if (definition.fieldType !== "codex_reference") return true;
    const target = references.get(definition.id);
    return target !== undefined && visibleReferences.has(target);
  });
  const childRows = await db
    .select({
      id: codexEntries.id,
      name: codexEntries.name,
      type: codexEntries.type,
      storedSummary: codexEntries.summary,
      ...(includeSourceBasis && { version: codexEntries.version }),
    })
    .from(codexEntries)
    .where(
      and(
        eq(codexEntries.parentId, id),
        includeSourceBasis ? eq(codexEntries.projectId, projectId) : undefined,
      ),
    );
  const children = await dropHiddenCodexRows(ctx, childRows.map(codexToolRow), {
    projectId,
    sceneId: ctx.getTreeState().activeSceneId,
  });

  return assembleCodexEntry(
    entry,
    text,
    visibleDefinitions,
    values,
    children,
    ctx,
    includeSourceBasis,
  );
}
