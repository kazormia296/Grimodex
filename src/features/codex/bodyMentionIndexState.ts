import { and, eq, inArray, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { projectSettings, treeNodes } from "@/db/schema";
import { parseAliases, type CodexMatchTarget } from "./codexMatcher";

// v2 adds source='semantic' rows derived from ProseMirror marks. Using a new
// marker key forces one complete backfill for projects indexed before the
// feature existed, even when their scene revisions have not changed.
// v3: 照合器を作り直す途中の走査が紐づけの行を消し得たので、本文の版が同じでも
// 全作品をもう 1 回走査し直す。
const BODY_MENTION_INDEX_STATE_KEY = "internal.codex.bodyMentionIndex.v3";
// 項目を入れ直す書込みが、同じ取引で変える値（grimodex-core の body_mention_index.rs）。
const BODY_MENTION_GENERATION_KEY = "internal.codex.bodyMentionGeneration";

export interface BodyMentionSceneRevision {
  sceneId: string;
  version: number;
  updatedAt: string;
}

interface StoredSceneRevision {
  version: number;
  updatedAt: string;
}

interface BodyMentionIndexState {
  format: 1;
  matcherHash: string;
  scenes: Record<string, StoredSceneRevision>;
}

const updateChains = new Map<string, Promise<void>>();

export async function matcherHash(
  entries: readonly CodexMatchTarget[],
  generation: string | null = null,
): Promise<string> {
  const canonical = [...entries]
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      type: entry.type,
      aliases: parseAliases(entry.aliases).sort(),
      excludedAliases: parseAliases(entry.excludedAliases).sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  // 世代の値が無い作品では、前に書いた印をそのまま使う。
  const bytes = new TextEncoder().encode(
    JSON.stringify(generation === null ? canonical : { canonical, generation }),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function parseState(raw: string | null): BodyMentionIndexState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value))
      return null;
    const candidate = value as Partial<BodyMentionIndexState>;
    if (
      candidate.format !== 1 ||
      typeof candidate.matcherHash !== "string" ||
      !candidate.scenes ||
      typeof candidate.scenes !== "object" ||
      Array.isArray(candidate.scenes)
    ) {
      return null;
    }
    for (const revision of Object.values(candidate.scenes)) {
      if (
        !revision ||
        typeof revision.version !== "number" ||
        typeof revision.updatedAt !== "string"
      ) {
        return null;
      }
    }
    return candidate as BodyMentionIndexState;
  } catch {
    return null;
  }
}

async function readSetting(
  projectId: string,
  key: string,
): Promise<string | null> {
  const rows = await db
    .select({ value: projectSettings.value })
    .from(projectSettings)
    .where(
      and(
        eq(projectSettings.projectId, projectId),
        eq(projectSettings.key, key),
      ),
    );
  return rows[0]?.value ?? null;
}

async function loadState(
  projectId: string,
): Promise<BodyMentionIndexState | null> {
  return parseState(await readSetting(projectId, BODY_MENTION_INDEX_STATE_KEY));
}

/**
 * 走査の前提（項目の組と、項目を入れ直した世代）の指紋。本文を走査する前に読み、
 * 印を書く時に渡す。走査の途中で項目が入れ直されたら、その印は今の指紋と合わない。
 * 項目の読みの Promise を渡すと、その返事を待たずに世代を読み始める。
 */
export async function readBodyMentionFingerprint(
  projectId: string,
  entries: readonly CodexMatchTarget[] | Promise<readonly CodexMatchTarget[]>,
): Promise<string> {
  const [targets, generation] = await Promise.all([
    entries,
    readSetting(projectId, BODY_MENTION_GENERATION_KEY),
  ]);
  return matcherHash(targets, generation);
}

async function saveState(
  projectId: string,
  state: BodyMentionIndexState,
): Promise<void> {
  const value = JSON.stringify(state);
  await db
    .insert(projectSettings)
    .values({ projectId, key: BODY_MENTION_INDEX_STATE_KEY, value })
    .onConflictDoUpdate({
      target: [projectSettings.projectId, projectSettings.key],
      set: { value },
    });
}

async function serializeStateUpdate(
  projectId: string,
  update: () => Promise<void>,
): Promise<void> {
  const previous = updateChains.get(projectId) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(update);
  updateChains.set(projectId, next);
  try {
    await next;
  } finally {
    if (updateChains.get(projectId) === next) updateChains.delete(projectId);
  }
}

/**
 * Record successful scans against the exact scene revisions and the fingerprint
 * (`readBodyMentionFingerprint`) read before they started. Scenes with zero matches are represented here even though
 * scene_codex_mentions intentionally has no sentinel row for them.
 * 行を書いた時の条件（rescanMatcherGuard）を渡すと、それが崩れた場面の印は書かない。
 * 全部の印を書けたかを返す。
 */
export async function recordBodyMentionScans(
  projectId: string,
  fingerprint: string,
  scans: readonly BodyMentionSceneRevision[],
  matcherGuard?: SQL,
): Promise<boolean> {
  if (scans.length === 0) return true;
  const ids = [...new Set(scans.map((scan) => scan.sceneId))];
  const currentRows = await db
    .select({
      sceneId: treeNodes.id,
      version: treeNodes.version,
      updatedAt: treeNodes.updatedAt,
    })
    .from(treeNodes)
    .where(
      and(
        eq(treeNodes.projectId, projectId),
        eq(treeNodes.nodeType, "scene"),
        inArray(treeNodes.id, ids),
        matcherGuard,
      ),
    );
  const currentById = new Map(currentRows.map((row) => [row.sceneId, row]));
  const currentScans = scans.filter((scan) => {
    const current = currentById.get(scan.sceneId);
    return (
      current?.version === scan.version && current.updatedAt === scan.updatedAt
    );
  });
  if (currentScans.length === 0) return false;

  await serializeStateUpdate(projectId, async () => {
    const previous = await loadState(projectId);
    const state: BodyMentionIndexState =
      previous?.matcherHash === fingerprint
        ? previous
        : { format: 1, matcherHash: fingerprint, scenes: {} };
    for (const scan of currentScans) {
      state.scenes[scan.sceneId] = {
        version: scan.version,
        updatedAt: scan.updatedAt,
      };
    }
    await saveState(projectId, state);
  });
  return currentScans.length === scans.length;
}

/** 本文を読まず、現在の版と項目の組が印にそろっていない場面を返す。 */
export async function listUnindexedBodyMentionScenes(
  projectId: string,
  fingerprint: string,
): Promise<BodyMentionSceneRevision[]> {
  const [state, scenes] = await Promise.all([
    loadState(projectId),
    db
      .select({
        sceneId: treeNodes.id,
        version: treeNodes.version,
        updatedAt: treeNodes.updatedAt,
      })
      .from(treeNodes)
      .where(
        and(
          eq(treeNodes.projectId, projectId),
          eq(treeNodes.nodeType, "scene"),
        ),
      ),
  ]);
  if (!state || state.matcherHash !== fingerprint) return scenes;
  return scenes.filter((scene) => {
    const indexed = state.scenes[scene.sceneId];
    return (
      indexed?.version !== scene.version ||
      indexed.updatedAt !== scene.updatedAt
    );
  });
}

/** Fail closed unless every current scene and matcher pattern is indexed. */
export async function isBodyMentionIndexReady(
  projectId: string,
  entries: readonly CodexMatchTarget[],
): Promise<boolean> {
  if (entries.length === 0) return true;
  const unindexed = await listUnindexedBodyMentionScenes(
    projectId,
    await readBodyMentionFingerprint(projectId, entries),
  );
  return unindexed.length === 0;
}
