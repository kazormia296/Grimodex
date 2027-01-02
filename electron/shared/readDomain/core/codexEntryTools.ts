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
  detailValueToPlainText,
  isDetailDocument,
} from "../features/codex/detailValueText.js";
import {
  codexToolRow,
  toolSummary,
  dropHiddenCodexRows,
  resolveCodexAiVisibility,
  resolveCodexAiVisibilityWithDetails,
  type CodexExposureContext,
} from "./codexVisibility.js";
import { prosemirrorToSceneText } from "../lib/prosemirror.js";
import { isStoredBodyHtml } from "../lib/storedBodyText.js";
import { codexEntryBody, resolveMentions } from "./codexEntryBody.js";
import { requireCoreProjectId } from "./readContext.js";
import { readDocMentionNames } from "./searchHelpers.js";
import type { CoreToolResult } from "./toolResult.js";

type CodexEntryIdentity = Pick<
  typeof codexEntries.$inferSelect,
  "id" | "name" | "type" | "aliases" | "version"
>;
type CodexEntryDefinition = Pick<
  CodexDetailDefinition,
  "id" | "name" | "fieldType" | "includeInContext" | "version"
>;
type CodexEntryValue = Pick<
  CodexDetailValue,
  "id" | "definitionId" | "value" | "version"
>;
type CodexEntryChild = Pick<
  typeof codexEntries.$inferSelect,
  "id" | "name" | "type" | "summary"
> & { version?: number; summaryUnreadable?: true };

function entryNotFound(): CoreToolResult {
  return {
    name: "get_codex_entry",
    content: null,
    summary: "Entry not found",
    tokensUsed: 0,
  };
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
  names: ReadonlyMap<string, string> = new Map(),
  richDetails: ReadonlyMap<string, string> = new Map(),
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
      // 文字欄の値は文書で保存され、欄の型を変えても残る。本文と同じく、平文だけを渡す。
      const readable = (stored: string | null) =>
        stored !== null &&
        (definition.fieldType === "text" || isDetailDocument(stored))
          ? detailValueToPlainText(stored)
          : stored;
      const row = text.released
        ? undefined
        : values.find((candidate) => candidate.definitionId === definition.id);
      if (row) recordSource("codex_detail_value", row);
      // 保存の文書・HTML は、名前を解決してから平文にする（古い名前を出さない）。
      const rich = richDetails.get(definition.id);
      if (rich !== undefined && isDetailDocument(rich)) {
        // 文書は、言及を今の名前にしてから、master の詳細値の平文にする（段落・改行の区切りを保つ）。
        const doc = resolveMentions(JSON.parse(rich.trim()), names);
        return {
          field: definition.name,
          value: detailValueToPlainText(JSON.stringify(doc)),
        };
      }
      if (rich !== undefined) {
        // HTML の値。文字欄は空白をまとめて渡す。
        const text = prosemirrorToSceneText(rich, names);
        return {
          field: definition.name,
          value:
            definition.fieldType === "text"
              ? text.replace(/\s+/g, " ").trim()
              : text.replace(/\n$/, ""),
        };
      }
      const stored = text.released
        ? (text.detailValues!.get(definition.id) ?? null)
        : (row?.value ?? null);
      return { field: definition.name, value: readable(stored) };
    });
  const result = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases ? (JSON.parse(entry.aliases) as string[]) : [],
    ...toolSummary(text),
    body: codexEntryBody(text.content, names, ctx.extractPlainText),
    details,
    children: children.map((child) => {
      recordSource("codex_entry", child);
      return {
        id: child.id,
        name: child.name,
        type: child.type,
        ...toolSummary(child),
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
  const richDetails = new Map<string, string>();
  for (const definition of definitions) {
    if (!definition.includeInContext) continue;
    const target = text.released
      ? text.detailValues?.get(definition.id)
      : values.find((value) => value.definitionId === definition.id)?.value;
    if (target == null) continue;
    if (definition.fieldType === "codex_reference") {
      references.set(definition.id, target);
    } else if (isStoredBodyHtml(target) || isDetailDocument(target)) {
      richDetails.set(definition.id, target);
    }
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

  const names = await readDocMentionNames(ctx, projectId, [
    text.content,
    ...richDetails.values(),
  ]);
  // 名前を見せた言及先も、参照先と同じく露出に残し、再開の照合に入れる。
  const linkedIds = [...names.keys()].filter((linked) => linked !== id);
  if (ctx.exposure && linkedIds.length > 0) {
    const { texts: shownLinks } = await resolveCodexAiVisibility(ctx, {
      entryIds: linkedIds,
      projectId,
      sceneId,
    });
    // 名前を見せた言及先の露出が欠けたら、露出を返さない（再開は照合できないとして扱う）。
    if (linkedIds.some((linked) => !shownLinks.has(linked))) {
      ctx.exposure.invalidate();
    }
  }
  return assembleCodexEntry(
    entry,
    text,
    visibleDefinitions,
    values,
    children,
    ctx,
    includeSourceBasis,
    names,
    richDetails,
  );
}
