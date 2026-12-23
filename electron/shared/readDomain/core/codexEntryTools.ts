import { and, eq, inArray, isNull } from "drizzle-orm";

import type { AnalysisReadBasisEntryV1 } from "../../agentRunTypes.js";
import type {
  CoreCodexEntryContext,
  CoreCodexVisibilityPorts,
} from "../../mastraRead/ports.js";
import {
  codexDetailDefinitions,
  codexDetailValues,
  codexEntries,
  treeNodes,
  type CodexDetailDefinition,
  type CodexDetailValue,
} from "../db/schema.js";
import type { CodexTextForAi } from "../features/codex/context/codexAiVisibility.js";
import { isNoteHiddenFromAi } from "../features/codex/context/codexVisibilityPolicy.js";
import {
  collectMentionRefs,
  mentionText,
  type MentionNames,
} from "../features/codex/mentionText.js";
import { extractText, type StoredNode } from "../lib/prosemirror.js";
import {
  EMPTY_MENTION_NAMES,
  hasDetailAtom,
  parseStoredBody,
} from "../lib/storedBodyText.js";
import {
  codexToolRow,
  dropHiddenCodexRows,
  resolveCodexAiVisibility,
  resolveCodexAiVisibilityWithDetails,
  resolveCodexMentions,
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

type DetailMentions = {
  docs: ReadonlyMap<string, StoredNode | string>;
  names: MentionNames;
  sources: readonly { id: string; version?: number }[];
  /** 場面の言及に題を渡した節点。基点には tree_node の版として残す。 */
  sceneSources: readonly { id: string; version?: number }[];
};

// 深い doc を再帰的な JSON.stringify や抽出器に渡さず、表示順の text だけにする。
function detailTextNodes(doc: StoredNode, names: MentionNames) {
  const stack: unknown[] = [doc];
  const content: { type: "text"; text: string }[] = [];
  const loneSurrogate = /[\uD800-\uDFFF]/u;
  let malformed = false;
  while (stack.length) {
    const node = stack.pop() as StoredNode | null;
    if (node == null) {
      malformed = true;
      continue;
    }
    let text: unknown = node.text;
    if (node.type === "mention") {
      text = mentionText(node.attrs, names);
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
  mentions?: DetailMentions,
): string {
  const doc = mentions?.docs.get(raw) ?? parseStoredBody(raw);
  if (typeof doc === "string") return doc;
  const names = mentions?.names ?? EMPTY_MENTION_NAMES;
  if (doc.type === "html") return extractText(doc, names).replace(/\n$/u, "");
  try {
    const { content, malformed } = detailTextNodes(doc, names);
    if (malformed && !hasDetailAtom(doc)) return raw;
    return ctx.extractPlainText(JSON.stringify({ type: "doc", content }));
  } catch {
    return hasDetailAtom(doc) ? "" : raw;
  }
}

/**
 * 項目の本文（基点の content）を平文にする。MCP の entry_text と同じく、文書でない JSON と壊れた doc
 * （doc の形が残るもの）は空にし、読めない節（null の子、配列でない content）は飛ばして本文の文字だけを返す。
 */
function bodyText(
  raw: string,
  ctx: Pick<CoreCodexEntryContext, "extractPlainText">,
  mentions?: DetailMentions,
): string {
  // cache は詳細値と同じ既定の読みで保存されるので、文字列の結果は本文の読みで読み直す。
  const cached = mentions?.docs.get(raw);
  const doc = typeof cached === "object" ? cached : parseStoredBody(raw, true);
  if (typeof doc === "string") return doc;
  const names = mentions?.names ?? EMPTY_MENTION_NAMES;
  if (doc.type === "html") return extractText(doc, names).replace(/\n$/u, "");
  try {
    const { content } = detailTextNodes(doc, names);
    return ctx.extractPlainText(JSON.stringify({ type: "doc", content }));
  } catch {
    return "";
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
  mentions?: DetailMentions,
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
          value: raw == null ? null : detailValueText(raw, ctx, mentions),
        };
      }
      const value = values.find(
        (candidate) => candidate.definitionId === definition.id,
      );
      if (value) recordSource("codex_detail_value", value);
      return {
        field: definition.name,
        value:
          value?.value == null
            ? null
            : detailValueText(value.value, ctx, mentions),
      };
    });
  // 解除の上書き（段階の本文）は詳細値と同じ読みのまま。基点の本文は項目の本文の読みで読む。
  const phaseBody = text.contentFromPhase === true;
  const result = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    aliases: entry.aliases ? (JSON.parse(entry.aliases) as string[]) : [],
    summary: text.summary ?? "",
    body:
      text.content && text.content !== "{}"
        ? phaseBody
          ? detailValueText(text.content, ctx, mentions)
          : bodyText(text.content, ctx, mentions)
        : "",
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
  if (sourceBasis && mentions?.sources.length) {
    const recorded = new Set([entry.id, ...children.map((child) => child.id)]);
    for (const source of mentions.sources) {
      if (!recorded.has(source.id)) recordSource("codex_entry", source);
    }
  }
  if (sourceBasis && mentions?.sceneSources.length) {
    for (const source of mentions.sceneSources) {
      recordSource("tree_node", source);
    }
  }
  const json = JSON.stringify(result);
  return {
    name: "get_codex_entry",
    content: result,
    summary: `${entry.name} (${entry.type})`,
    tokensUsed: ctx.countTokens(json),
    ...(sourceBasis && { sourceBasis }),
  };
}

// IN 句の変数の上限に合わせ、場面の id を分けて読む（codexVisibility.ts の ID_CHUNK と同じ）。
const SCENE_ID_CHUNK = 500;

/**
 * 場面の言及が指す題。同じ作品の、削除されていない場面とノートだけを読む。
 * AI から除外したノート、題が空の節点、別の作品の節点は返さない
 * （ほかの AI への出口の条件と同じ）。
 */
async function resolveSceneMentionTitles(
  ctx: Pick<CoreCodexEntryContext, "getDb">,
  request: { readonly projectId: string; readonly ids: readonly string[] },
): Promise<{
  names: Map<string, string>;
  sources: { id: string; version: number }[];
}> {
  const names = new Map<string, string>();
  const sources: { id: string; version: number }[] = [];
  if (request.ids.length === 0) return { names, sources };
  const db = ctx.getDb();
  for (let i = 0; i < request.ids.length; i += SCENE_ID_CHUNK) {
    const rows = await db
      .select({
        id: treeNodes.id,
        title: treeNodes.title,
        nodeType: treeNodes.nodeType,
        contextMode: treeNodes.contextMode,
        version: treeNodes.version,
      })
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, request.projectId),
          inArray(treeNodes.id, request.ids.slice(i, i + SCENE_ID_CHUNK)),
          isNull(treeNodes.archivedAt),
        ),
      );
    for (const row of rows) {
      if (row.nodeType !== "scene" && row.nodeType !== "note") continue;
      if (isNoteHiddenFromAi(row) || !row.title) continue;
      names.set(row.id, row.title);
      sources.push({ id: row.id, version: row.version });
    }
  }
  return { names, sources };
}

export async function resolveBodyMentions(
  ctx: CoreCodexVisibilityPorts & CodexExposureContext,
  projectId: string,
  sceneId: string | null | undefined,
  bodies: Iterable<string>,
): Promise<DetailMentions> {
  const docs = new Map<string, StoredNode | string>();
  const mentionIds = new Set<string>();
  const sceneMentionIds = new Set<string>();
  for (const raw of bodies) {
    if (docs.has(raw)) continue;
    const doc = parseStoredBody(raw);
    docs.set(raw, doc);
    if (typeof doc === "string") continue;
    const refs = collectMentionRefs(doc);
    for (const id of refs.codex) mentionIds.add(id);
    for (const id of refs.scene) sceneMentionIds.add(id);
  }
  const mentions = await resolveCodexMentions(ctx, {
    entryIds: [...mentionIds],
    projectId,
    sceneId,
  });
  const scenes = await resolveSceneMentionTitles(ctx, {
    projectId,
    ids: [...sceneMentionIds],
  });
  return {
    docs,
    names: { codex: mentions.names, scene: scenes.names },
    sources: mentions.sources,
    sceneSources: scenes.sources,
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
  const bodies = text.content ? [text.content] : [];
  for (const definition of definitions) {
    if (!definition.includeInContext) continue;
    const raw = text.released
      ? text.detailValues?.get(definition.id)
      : values.find((value) => value.definitionId === definition.id)?.value;
    if (raw == null) continue;
    if (definition.fieldType === "codex_reference") {
      references.set(definition.id, raw);
    } else {
      bodies.push(raw);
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
  const mentions = await resolveBodyMentions(ctx, projectId, sceneId, bodies);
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
    mentions,
  );
}
