/**
 * Bulk-import parsed Novelcrafter data into the Grimodex database.
 */

import {
  createCodexEntry,
  updateCodexEntry,
  deleteCodexEntry,
} from "@/features/codex/api";
import { createSnippet } from "@/features/snippets/api";
import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { resizeAndConvertToWebP } from "@/features/codex/iconUtils";
import {
  listCodexTags,
  createCodexTag,
  setEntryTags,
} from "@/features/codex/tagApi";
import {
  listDefinitionsByType,
  createDefinition,
  upsertValue,
} from "@/features/codex/detailApi";
import {
  ensureBuiltinTypes,
  listCodexTypes,
  createCodexType,
} from "@/features/codex/typeApi";
import { createNode, listNodes, updateNode } from "@/features/tree/api";
import { isSameWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  assertImportDestinationCurrent,
  assertImportWorkspaceCurrent,
  rethrowIfDestinationChanged,
  type ImportDestination,
} from "./importDestination";
import {
  rebaselineEntitiesAtTail,
  rebaselineScenesAtTail,
} from "@/features/timelapse/rebaseline";
import { generateNKeysBetween } from "@/features/tree/fractionalIndex";
import { db } from "@/db/client";
import { isD2aEgressDenied } from "@/lib/tauri";
import { chatSessions, chatMessages } from "@/db/schema";
import { updateProject } from "@/features/project/api";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import type {
  ParsedCodexEntry,
  ParsedSnippet,
  ParsedChapter,
  ParsedChatSession,
} from "./novelcrafterParser";
import {
  chaptersToImportedNodes,
  type ImportedNode,
  type ParsedScene,
} from "./importTypes";

/**
 * How a tag maps to a CodexType during import.
 * - "none": tag is not used for type assignment
 * - "new": a new CodexType is created using the tag name as label
 * - "existing": the entry is assigned an existing CodexType by slug
 */
export type TagMappingAction =
  | { mode: "none" }
  | { mode: "new" }
  | { mode: "existing"; typeSlug: string };

export interface TagImportOptions {
  /** Per-tag type assignment configuration */
  tagTypeMap: Map<string, TagMappingAction>;
  /** entryId → tag name to use when multiple mapped tags conflict */
  conflictResolutions: Map<string, string>;
}

export interface ImportProgress {
  total: number;
  done: number;
  currentName: string;
}

/** Convert a tag name to a safe CodexType slug. */
function tagNameToSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, "_")
    .replace(/_{2,}/g, "_")
    .replace(/^_|_$/g, "");
  return slug || "custom_type";
}

/** Resolve the effective type slug for an entry, applying tag-based overrides. */
function resolveEntryType(
  entry: ParsedCodexEntry,
  tagNameToTypeSlug: Map<string, string>,
  conflictResolutions: Map<string, string>,
): string {
  const tags = JSON.parse(entry.tagsCache) as {
    name: string;
    color: string | null;
  }[];
  const mappedTags = tags
    .map((t) => t.name)
    .filter(Boolean)
    .filter((name) => tagNameToTypeSlug.has(name));

  if (mappedTags.length === 0) return entry.type;
  if (mappedTags.length === 1) return tagNameToTypeSlug.get(mappedTags[0])!;

  const selectedTag = conflictResolutions.get(entry.id);
  if (selectedTag && tagNameToTypeSlug.has(selectedTag)) {
    return tagNameToTypeSlug.get(selectedTag)!;
  }
  return tagNameToTypeSlug.get(mappedTags[0])!;
}

/**
 * Topologically sort entries so that every parent appears before its children.
 * Entries whose parentId refers to an entry outside the batch (already in DB)
 * are treated as root-level and inserted in their original relative order.
 */
function topoSortEntries(entries: ParsedCodexEntry[]): ParsedCodexEntry[] {
  const idSet = new Set(entries.map((e) => e.id));
  const idToEntry = new Map(entries.map((e) => [e.id, e]));
  const visited = new Set<string>();
  const result: ParsedCodexEntry[] = [];

  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    const entry = idToEntry.get(id);
    if (!entry) return;
    if (entry.parentId && idSet.has(entry.parentId)) {
      visit(entry.parentId);
    }
    result.push(entry);
  }

  for (const entry of entries) {
    visit(entry.id);
  }

  return result;
}

/**
 * Convert plain text to a minimal ProseMirror paragraph document.
 * Blank lines create paragraph breaks.
 *
 * Exported for tests that need to reproduce the production conversion path
 * (e.g. .novel round-trip: charbook description → summary → codex content).
 */
export function fieldValueToProseMirror(text: string): string {
  if (!text.trim()) return "{}";
  const paragraphs: unknown[] = [];
  let paraLines: string[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") {
      if (paraLines.length > 0) {
        paragraphs.push({
          type: "paragraph",
          content: [{ type: "text", text: paraLines.join("\n") }],
        });
        paraLines = [];
      }
    } else {
      paraLines.push(line);
    }
  }
  if (paraLines.length > 0) {
    paragraphs.push({
      type: "paragraph",
      content: [{ type: "text", text: paraLines.join("\n") }],
    });
  }
  return JSON.stringify({ type: "doc", content: paragraphs });
}

type SceneContentSource =
  | ParsedScene
  | Extract<ImportedNode, { kind: "scene" }>;

async function resolveSceneContent(scene: SceneContentSource): Promise<string> {
  if (scene.bodyProseMirror) return scene.bodyProseMirror;
  if (scene.bodyMarkdown) {
    return JSON.stringify(markdownToPmJson(scene.bodyMarkdown));
  }
  if (scene.body) {
    return fieldValueToProseMirror(scene.body);
  }
  return "{}";
}

/** 中断時も同じ DB なら、書けた本文を編集記録の末尾につなぐ。 */
async function withImportBaseline(
  destination: ImportDestination,
  write: () => Promise<void>,
  rebaseline: () => Promise<void>,
): Promise<void> {
  try {
    await write();
    assertImportDestinationCurrent(destination);
  } catch (error) {
    if (isSameWorkspaceIdentity(destination.workspace)) {
      try {
        await rebaseline();
      } catch {
        // 基準の付け直しの失敗で中断の理由を隠さない。
      }
    }
    throw error;
  }
  await rebaseline();
}

export async function importProjectMetadata(
  destination: ImportDestination,
  meta: {
    title?: string;
    outline?: string;
    genre?: string;
    aiInstructions?: string;
  },
): Promise<void> {
  const patch: {
    title?: string;
    outline?: string;
    genre?: string;
    aiInstructions?: string;
  } = {};
  if (meta.title) patch.title = meta.title;
  if (meta.outline) patch.outline = meta.outline;
  if (meta.genre) patch.genre = meta.genre;
  if (meta.aiInstructions) patch.aiInstructions = meta.aiInstructions;
  if (Object.keys(patch).length === 0) return;
  assertImportDestinationCurrent(destination);
  await updateProject(destination.projectId, patch);
  if (patch.title) destination.title = patch.title;
  assertImportDestinationCurrent(destination);
}

/**
 * Append a memo note node at the end of the root level.
 *
 * 既存プロジェクトへの追記インポートで、上書きできないメタ情報
 * （.novel のメモリ/脚注など）の退避先。AI 文脈に勝手に注入されない
 * よう contextMode は suppress にする。
 */
export async function importMemoNote(
  destination: ImportDestination,
  title: string,
  body: string,
): Promise<void> {
  const allRoots = (await listNodes(destination.projectId, null)).slice();
  allRoots.sort((a, b) =>
    a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0,
  );
  const sortOrder = generateNKeysBetween(
    allRoots.at(-1)?.sortOrder ?? null,
    null,
    1,
  )[0]!;

  const content = fieldValueToProseMirror(body);
  assertImportDestinationCurrent(destination);
  const node = await createNode(
    {
      id: crypto.randomUUID(),
      projectId: destination.projectId,
      nodeType: "note",
      title,
      sortOrder,
      content,
    },
    { writeContext: createCanonicalWriteContext("import") },
  );
  assertImportWorkspaceCurrent(destination);
  await updateNode(
    node.id,
    { contextMode: "suppress" },
    { writeContext: createCanonicalWriteContext("import") },
  );
  assertImportDestinationCurrent(destination);
}

/**
 * Insert all parsed codex entries into the DB.
 * Thumbnails are resized/converted to WebP data URLs if present.
 * Tags and custom detail values are created/linked as needed.
 * Pass tagOptions to override entry types based on tag mappings.
 */
export async function importCodexEntries(
  destination: ImportDestination,
  entries: ParsedCodexEntry[],
  onProgress?: (p: ImportProgress) => void,
  tagOptions?: TagImportOptions,
): Promise<{ imported: number; errors: string[] }> {
  let imported = 0;
  const errors: string[] = [];

  const sorted = topoSortEntries(entries);

  // ── Phase 0: ensure builtin types exist ───────────────────────────────────
  assertImportDestinationCurrent(destination);
  await ensureBuiltinTypes(destination.projectId, destination.language, {
    origin: "import",
  });

  // ── Phase 0.5: resolve tag→type mappings ─────────────────────────────────
  const tagNameToTypeSlug = new Map<string, string>();
  if (tagOptions && tagOptions.tagTypeMap.size > 0) {
    const allTypes = await listCodexTypes(destination.projectId);
    const existingSlugSet = new Set(allTypes.map((t) => t.slug));
    const createdSlugs = new Set(existingSlugSet);

    for (const [tagName, action] of tagOptions.tagTypeMap) {
      if (action.mode === "none") continue;
      if (action.mode === "existing") {
        tagNameToTypeSlug.set(tagName, action.typeSlug);
      } else {
        // mode === "new"
        const slug = tagNameToSlug(tagName);
        if (createdSlugs.has(slug)) {
          tagNameToTypeSlug.set(tagName, slug);
        } else {
          assertImportDestinationCurrent(destination);
          const newType = await createCodexType(
            {
              projectId: destination.projectId,
              slug,
              label: tagName,
            },
            { writeContext: createCanonicalWriteContext("import") },
          );
          tagNameToTypeSlug.set(tagName, newType.slug);
          createdSlugs.add(slug);
        }
      }
    }
  }

  // Pre-compute effective type for each entry
  const resolvedTypeMap = new Map<string, string>();
  const conflicts =
    tagOptions?.conflictResolutions ?? new Map<string, string>();
  for (const entry of sorted) {
    resolvedTypeMap.set(
      entry.id,
      resolveEntryType(entry, tagNameToTypeSlug, conflicts),
    );
  }

  // ── Phase 1: resolve tags ─────────────────────────────────────────────────
  // Collect all unique tag names from the batch
  const allTagNames = new Set<string>();
  for (const entry of sorted) {
    const tags = JSON.parse(entry.tagsCache) as {
      name: string;
      color: string | null;
    }[];
    for (const tag of tags) {
      if (tag.name) allTagNames.add(tag.name);
    }
  }
  // Load existing tags and create any that are missing
  const existingTags = await listCodexTags(destination.projectId);
  const tagNameToId = new Map(existingTags.map((t) => [t.name, t.id]));
  for (const name of allTagNames) {
    if (!tagNameToId.has(name)) {
      assertImportDestinationCurrent(destination);
      const tag = await createCodexTag(
        {
          id: crypto.randomUUID(),
          projectId: destination.projectId,
          name,
        },
        { writeContext: createCanonicalWriteContext("import") },
      );
      tagNameToId.set(name, tag.id);
    }
  }

  // ── Phase 2: resolve custom detail definitions ────────────────────────────
  // Map: typeSlug → Map<fieldName, definitionId>
  const typeDefMap = new Map<string, Map<string, string>>();
  const typeSlugSet = new Set(
    sorted.map((e) => resolvedTypeMap.get(e.id) ?? e.type),
  );
  for (const typeSlug of typeSlugSet) {
    const defs = await listDefinitionsByType(destination.projectId, typeSlug);
    typeDefMap.set(typeSlug, new Map(defs.map((d) => [d.name, d.id])));
  }
  // Track next sort order per type (starting after any existing definitions)
  const typeNextSortOrder = new Map<string, number>();
  for (const [typeSlug, defMap] of typeDefMap) {
    typeNextSortOrder.set(typeSlug, defMap.size);
  }
  // Create missing definitions for fields that appear in this batch
  for (const entry of sorted) {
    if (!entry.fields) continue;
    const effectiveType = resolvedTypeMap.get(entry.id) ?? entry.type;
    const defMap = typeDefMap.get(effectiveType)!;
    for (const fieldName of Object.keys(entry.fields)) {
      if (!defMap.has(fieldName)) {
        const sortOrder = typeNextSortOrder.get(effectiveType) ?? 0;
        assertImportDestinationCurrent(destination);
        const def = await createDefinition(
          {
            id: crypto.randomUUID(),
            projectId: destination.projectId,
            typeSlug: effectiveType,
            name: fieldName,
            fieldType: "text",
            sortOrder,
            includeInContext: 1,
          },
          { writeContext: createCanonicalWriteContext("import") },
        );
        defMap.set(fieldName, def.id);
        typeNextSortOrder.set(effectiveType, sortOrder + 1);
      }
    }
  }

  // ── Phase 3: insert entries ───────────────────────────────────────────────
  const createdCodexIds: string[] = [];
  await withImportBaseline(
    destination,
    async () => {
      for (let i = 0; i < sorted.length; i++) {
        const e = sorted[i];
        onProgress?.({ total: sorted.length, done: i, currentName: e.name });

        try {
          let icon: string | undefined;
          if (e.thumbnail) {
            try {
              const file = new File(
                [e.thumbnail as Uint8Array<ArrayBuffer>],
                "thumbnail.jpg",
                { type: "image/jpeg" },
              );
              icon = await resizeAndConvertToWebP(file);
            } catch (error) {
              rethrowIfDestinationChanged(destination, error);
              // thumbnail conversion is best-effort
            }
          }

          const effectiveType = resolvedTypeMap.get(e.id) ?? e.type;

          assertImportDestinationCurrent(destination);
          await createCodexEntry(
            {
              id: e.id,
              projectId: destination.projectId,
              type: effectiveType,
              name: e.name,
              aliases: JSON.stringify(e.aliases),
              parentId: e.parentId,
            },
            { writeContext: createCanonicalWriteContext("import") },
          );

          try {
            assertImportWorkspaceCurrent(destination);
            await updateCodexEntry(
              destination.projectId,
              e.id,
              {
                content: fieldValueToProseMirror(e.summary),
                icon: icon ?? null,
                contextMode: e.contextMode,
                // tagsCache is set authoritatively by setEntryTags below
              },
              { writeContext: createCanonicalWriteContext("import") },
            );

            // Set real tag associations (also updates tagsCache on the entry)
            const tagNames = (
              JSON.parse(e.tagsCache) as {
                name: string;
                color: string | null;
              }[]
            )
              .map((t) => t.name)
              .filter((n): n is string => Boolean(n));
            const tagIds = tagNames
              .map((name) => tagNameToId.get(name))
              .filter((id): id is string => id !== undefined);
            assertImportWorkspaceCurrent(destination);
            await setEntryTags(e.id, tagIds, {
              projectId: destination.projectId,
              writeContext: createCanonicalWriteContext("import"),
            });

            // Upsert custom detail values
            if (e.fields) {
              const defMap = typeDefMap.get(effectiveType)!;
              for (const [fieldName, value] of Object.entries(e.fields)) {
                const defId = defMap.get(fieldName);
                if (defId) {
                  assertImportWorkspaceCurrent(destination);
                  await upsertValue(
                    e.id,
                    defId,
                    fieldValueToProseMirror(value),
                    {
                      writeContext: createCanonicalWriteContext("import"),
                    },
                  );
                }
              }
            }
          } catch (updateErr) {
            // Roll back the created entry to avoid leaving partial data in the DB.
            // ON DELETE CASCADE removes codex_entry_tags and codex_detail_values.
            try {
              assertImportWorkspaceCurrent(destination);
              await deleteCodexEntry(destination.projectId, e.id, {
                writeContext: createCanonicalWriteContext("import"),
              });
            } catch {
              // best-effort rollback
            }
            throw updateErr;
          }

          createdCodexIds.push(e.id);
          imported++;
        } catch (err) {
          rethrowIfDestinationChanged(destination, err);
          errors.push(`${e.name}: ${String(err)}`);
        }
      }

      onProgress?.({
        total: sorted.length,
        done: sorted.length,
        currentName: "",
      });
    },
    async () => {
      // Timelapse: imported codex bodies are written out of band (no doc.step), so a
      // later center-tab edit would replay from an empty seed and throw. Re-anchor
      // each imported entry's baseline at the current chain tail (no-op when
      // recording is off). Import is past-genesis, so a tail anchor is correct.
      if (createdCodexIds.length > 0) {
        await rebaselineEntitiesAtTail(
          destination.projectId,
          createdCodexIds.map((id) => ({ kind: "codex" as const, id })),
        );
      }
    },
  );

  return { imported, errors };
}

/**
 * Insert all parsed snippets into the DB.
 */
export async function importSnippets(
  destination: ImportDestination,
  snippets: ParsedSnippet[],
  onProgress?: (p: ImportProgress) => void,
): Promise<{ imported: number; errors: string[] }> {
  let imported = 0;
  const errors: string[] = [];
  const createdSnippetIds: string[] = [];

  await withImportBaseline(
    destination,
    async () => {
      for (let i = 0; i < snippets.length; i++) {
        const s = snippets[i];
        onProgress?.({ total: snippets.length, done: i, currentName: s.title });

        try {
          assertImportDestinationCurrent(destination);
          await createSnippet(
            {
              id: s.id,
              projectId: destination.projectId,
              title: s.title,
              content: s.content,
              contentSource: "human",
            },
            { writeContext: createCanonicalWriteContext("import") },
          );
          createdSnippetIds.push(s.id);
          imported++;
        } catch (err) {
          rethrowIfDestinationChanged(destination, err);
          errors.push(`${s.title}: ${String(err)}`);
        }
      }

      onProgress?.({
        total: snippets.length,
        done: snippets.length,
        currentName: "",
      });
    },
    async () => {
      // Timelapse: same out-of-band body concern as imported codex — anchor each
      // imported snippet's baseline at the tail so a later center-tab edit replays.
      if (createdSnippetIds.length > 0) {
        await rebaselineEntitiesAtTail(
          destination.projectId,
          createdSnippetIds.map((id) => ({ kind: "snippet" as const, id })),
        );
      }
    },
  );

  return { imported, errors };
}

// ─────────────────────────────────────────────────────────────────
// Novel body (chapters / scenes from novel.md)
// ─────────────────────────────────────────────────────────────────

export interface ImportTreeResult {
  imported: number;
  errors: string[];
  /** The Scenes this import created (SDEF/1 R14: the targets of the loop). */
  sceneIds: string[];
}

/**
 * Insert a recursive folder/scene tree, appended after existing top-level nodes.
 */
export async function importTree(
  destination: ImportDestination,
  roots: ImportedNode[],
  onProgress?: (p: ImportProgress) => void,
): Promise<ImportTreeResult> {
  let imported = 0;
  const errors: string[] = [];
  // Imported scenes get their content via the Native scene writer, outside the
  // editor's doc.step recording. Collect them so we can re-anchor
  // their editor baselines at the chain tail (like a restore) — otherwise a
  // later edit to an imported scene replays from an empty genesis doc and
  // throws RangeError.
  const createdSceneIds: string[] = [];

  const total = countTreeNodes(roots);
  if (total === 0) {
    onProgress?.({ total: 0, done: 0, currentName: "" });
    return { imported: 0, errors, sceneIds: [] };
  }

  const allRoots = (await listNodes(destination.projectId, null)).slice();
  allRoots.sort((a, b) =>
    a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : 0,
  );
  let lastSiblingKey = allRoots.at(-1)?.sortOrder ?? null;

  let done = 0;

  async function insertNodes(
    nodes: ImportedNode[],
    parentId: string | null,
  ): Promise<void> {
    const keys = generateNKeysBetween(null, null, nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.kind === "folder") {
        onProgress?.({ total, done, currentName: node.title });
        try {
          const sortOrder =
            parentId === null
              ? (() => {
                  const key = generateNKeysBetween(lastSiblingKey, null, 1)[0]!;
                  lastSiblingKey = key;
                  return key;
                })()
              : keys[i]!;
          assertImportDestinationCurrent(destination);
          await createNode(
            {
              id: node.id,
              projectId: destination.projectId,
              parentId: parentId ?? undefined,
              nodeType: "folder",
              title: node.title || "Untitled",
              sortOrder,
            },
            { writeContext: createCanonicalWriteContext("import") },
          );
          imported++;
          done++;
          await insertNodes(node.children, node.id);
        } catch (err) {
          rethrowIfDestinationChanged(destination, err);
          errors.push(`${node.title}: ${String(err)}`);
          done += countTreeNodes(node.children);
        }
      } else {
        onProgress?.({ total, done, currentName: node.title });
        try {
          const sortOrder =
            parentId === null
              ? (() => {
                  const key = generateNKeysBetween(lastSiblingKey, null, 1)[0]!;
                  lastSiblingKey = key;
                  return key;
                })()
              : keys[i]!;
          const content = await resolveSceneContent(node);
          assertImportDestinationCurrent(destination);
          await createNode(
            {
              id: node.id,
              projectId: destination.projectId,
              parentId: parentId ?? undefined,
              nodeType: "scene",
              title: node.title || "Untitled",
              sortOrder,
              content,
            },
            { writeContext: createCanonicalWriteContext("import") },
          );
          createdSceneIds.push(node.id);
          imported++;
        } catch (err) {
          rethrowIfDestinationChanged(destination, err);
          errors.push(`${node.title}: ${String(err)}`);
        }
        done++;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  await withImportBaseline(
    destination,
    () => insertNodes(roots, null),
    async () => {
      if (imported > 0) {
        await rebaselineScenesAtTail(destination.projectId, createdSceneIds);
      }
    },
  );

  onProgress?.({ total, done: total, currentName: "" });
  return { imported, errors, sceneIds: createdSceneIds };
}

function countTreeNodes(nodes: ImportedNode[]): number {
  let count = 0;
  for (const n of nodes) {
    count++;
    if (n.kind === "folder") count += countTreeNodes(n.children);
  }
  return count;
}

/**
 * Insert chapters (folders) and their scenes into the tree, appended after any
 * existing top-level nodes.
 */
export async function importChapters(
  destination: ImportDestination,
  chapters: ParsedChapter[],
  onProgress?: (p: ImportProgress) => void,
): Promise<ImportTreeResult> {
  return importTree(destination, chaptersToImportedNodes(chapters), onProgress);
}

// ─────────────────────────────────────────────────────────────────
// Chat sessions (chats/*.md)
// ─────────────────────────────────────────────────────────────────

/**
 * Insert parsed chat sessions and their messages directly via Drizzle so we
 * can preserve the original session createdAt and produce a deterministic
 * createdAt sequence for messages within a session.
 *
 * The conversation part of an import adds rows to the open workspace, so it
 * stays closed while restricted (D, RW-1: K3/2 "chat の書込みの入口" 9). The
 * first D2a refusal ends it without trying the rest: `notImported` counts
 * the conversations not taken in (that one and the rest) so the flow shows
 * the count and the reason; the other items ran before it, with their own
 * errors listed apart (DR-DA2B-R7). A refusal that starts between a session
 * row and its messages (the activation beginning mid-import) leaves that row
 * and the messages written so far, though it is counted as not taken in (a
 * narrow window, recorded in DR-DA2B-R7). Unrestricted, nothing changes.
 */
export async function importChatSessionsBatch(
  destination: ImportDestination,
  sessionsToImport: ParsedChatSession[],
  onProgress?: (p: ImportProgress) => void,
): Promise<{ imported: number; errors: string[]; notImported: number }> {
  let imported = 0;
  let notImported = 0;
  const errors: string[] = [];

  for (let i = 0; i < sessionsToImport.length; i++) {
    const s = sessionsToImport[i];
    onProgress?.({
      total: sessionsToImport.length,
      done: i,
      currentName: s.title,
    });

    try {
      const sessionCreated = s.createdAt;
      assertImportDestinationCurrent(destination);
      await db.insert(chatSessions).values({
        id: s.id,
        projectId: destination.projectId,
        nodeId: null,
        title: s.title || "Imported chat",
        titleManual: s.titleFromFrontmatter ? 1 : 0,
        createdAt: sessionCreated,
        updatedAt: sessionCreated,
      });

      // Generate strictly-increasing createdAt timestamps for messages so they
      // sort in the order they appeared in the chat file. Add one millisecond
      // per message to the session timestamp.
      //
      // Batch the inserts: a malicious export can pack a single chat file with
      // hundreds of thousands of tiny messages, and one `db.insert` per message
      // means one IPC round-trip + one implicit (WAL-fsync'd) transaction each —
      // a DB-write-amplification DoS that hangs the renderer and holds the DB
      // lock. Chunked multi-row inserts collapse that to one IPC per chunk.
      const baseMs = Date.parse(sessionCreated);
      const rows = s.messages.map((msg, mi) => ({
        id: crypto.randomUUID(),
        sessionId: s.id,
        role: msg.role,
        content: msg.content,
        createdAt: new Date(baseMs + mi).toISOString(),
      }));
      // Stay well under SQLite's bound-variable limit (5 cols × 100 = 500).
      const CHUNK = 100;
      for (let off = 0; off < rows.length; off += CHUNK) {
        assertImportWorkspaceCurrent(destination);
        await db.insert(chatMessages).values(rows.slice(off, off + CHUNK));
      }
      imported++;
    } catch (err) {
      rethrowIfDestinationChanged(destination, err);
      if (isD2aEgressDenied(err)) {
        notImported = sessionsToImport.length - i;
        break;
      }
      errors.push(`${s.title}: ${String(err)}`);
    }
  }

  onProgress?.({
    total: sessionsToImport.length,
    done: sessionsToImport.length,
    currentName: "",
  });
  assertImportDestinationCurrent(destination);
  return { imported, errors, notImported };
}
