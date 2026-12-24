import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { codexDetailDefinitions, codexEntries } from "@/db/schema";
import { useCodexStore } from "@/features/codex/codexStore";
import {
  AiVisibilityUnconfirmedError,
  codexSettingsStamp,
  confirmCodexSummaries,
} from "@/features/codex/context/codexExclusionCheck";
import {
  listResumeLatestHiddenIds,
  visibleCodexForAi,
} from "@/features/codex/context/codexHiddenFromAi";
import type { PreparedChatContext } from "./chatContextPreparation";

type Scope = {
  projectId: string;
  sceneId: string | null;
  checkLatest?: boolean;
};

async function readIds(query: PromiseLike<{ id: string }[]>) {
  try {
    return new Set((await query).map(({ id }) => id));
  } catch {
    throw new AiVisibilityUnconfirmedError();
  }
}

function includedDefinitions(projectId: string) {
  const d = codexDetailDefinitions;
  return readIds(
    db
      .select({ id: d.id })
      .from(d)
      .where(and(eq(d.projectId, projectId), eq(d.includeInContext, 1))),
  );
}

export async function prepareResumeContext(
  { checkLatest, ...scope }: Scope,
  prepare: () => Promise<PreparedChatContext>,
  assertCurrent: () => void,
) {
  const { projectId } = scope;
  async function latestHidden(entryIds: string[]) {
    try {
      return await listResumeLatestHiddenIds({ projectId, entryIds });
    } catch {
      throw new AiVisibilityUnconfirmedError();
    }
  }
  async function visible(ids: string[]) {
    const result = await visibleCodexForAi(ids, scope);
    if (!checkLatest || !result.ids.length) return result;
    const hidden = await latestHidden(result.ids);
    return { ...result, ids: result.ids.filter((id) => !hidden.has(id)) };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    assertCurrent();
    const loadedIds = useCodexStore
      .getState()
      .completionTargets.map(({ id }) => id);
    const stamp = codexSettingsStamp(loadedIds);
    const settingsUnchanged = () =>
      stamp !== null && codexSettingsStamp(loadedIds) === stamp;
    const definitions = await includedDefinitions(projectId);
    const before = await visible(loadedIds);
    assertCurrent();
    let prepared: PreparedChatContext;
    try {
      prepared = await prepare();
    } catch (error) {
      assertCurrent();
      if (attempt === 0) throw error;
      throw new AiVisibilityUnconfirmedError();
    }
    assertCurrent();
    if (prepared.injectionExposure?.unrecorded) {
      const entryIds = await readIds(
        db
          .select({ id: codexEntries.id })
          .from(codexEntries)
          .where(eq(codexEntries.projectId, projectId)),
      );
      assertCurrent();
      const loaded = new Set(loadedIds);
      for (const id of entryIds) {
        if (!loaded.has(id)) throw new AiVisibilityUnconfirmedError();
      }
    }
    const itemIds =
      prepared.injectionExposure?.items.map(({ entryId }) => entryId) ?? [];
    const after = itemIds.length ? await visible(itemIds) : undefined;
    for (const id of await includedDefinitions(projectId)) definitions.add(id);
    assertCurrent();

    const summaries = new Map<string, string>();
    if (after) {
      const visibleBefore = new Set(before.ids);
      const visibleAfter = new Set(after.ids);
      const missing = itemIds.filter((id) => !visibleAfter.has(id));
      if (missing.length) {
        const rows = await readIds(
          db
            .select({ id: codexEntries.id })
            .from(codexEntries)
            .where(
              and(
                eq(codexEntries.projectId, projectId),
                inArray(codexEntries.id, missing),
              ),
            ),
        );
        // 前後とも見えず、行が残る項目は組み直しの対象にしない。
        if (missing.some((id) => rows.has(id) && !visibleBefore.has(id)))
          throw new AiVisibilityUnconfirmedError();
        continue;
      }
      for (const id of itemIds)
        summaries.set(id, (after.summaries.get(id) ?? "").trim());
      if (
        itemIds.some(
          (id) =>
            !visibleBefore.has(id) ||
            (before.summaries.get(id) ?? "").trim() !== summaries.get(id),
        )
      )
        continue;
    }
    const sources = {
      ...scope,
      summaries,
      released: new Set(after?.summaries.keys()),
    };
    async function confirm() {
      if (!settingsUnchanged()) throw new AiVisibilityUnconfirmedError();
      const current = await includedDefinitions(projectId);
      for (const id of definitions) {
        if (!current.has(id)) throw new AiVisibilityUnconfirmedError();
      }
      if (checkLatest && itemIds.length && (await latestHidden(itemIds)).size)
        throw new AiVisibilityUnconfirmedError();
      const unchanged = summaries.size
        ? await confirmCodexSummaries(sources)
        : undefined;
      const allow = () => settingsUnchanged() && (unchanged?.() ?? true);
      if (!allow()) throw new AiVisibilityUnconfirmedError();
      return allow;
    }
    await confirm();
    assertCurrent();
    return { prepared, confirm };
  }
  throw new AiVisibilityUnconfirmedError();
}
