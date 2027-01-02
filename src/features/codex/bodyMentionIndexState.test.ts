import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import {
  codexEntries,
  projectSettings,
  projects,
  treeNodes,
} from "@/db/schema";
import {
  isBodyMentionIndexReady,
  matcherHash,
  readBodyMentionFingerprint,
  recordBodyMentionScans,
} from "./bodyMentionIndexState";
import { rescanMatcherGuard } from "./mentionRescanSource";

const PROJECT_ID = "body-mention-index-state-test";
const entries = [
  {
    id: "entry-1",
    name: "太郎",
    type: "character",
    aliases: null,
    excludedAliases: null,
  },
];

async function record(
  scans: Parameters<typeof recordBodyMentionScans>[2],
): Promise<void> {
  const fingerprint = await readBodyMentionFingerprint(PROJECT_ID, entries);
  await recordBodyMentionScans(PROJECT_ID, fingerprint, scans);
}

async function insertScene(id: string, version = 1): Promise<void> {
  const updatedAt = `2026-07-13T00:00:0${version}.000Z`;
  await db.insert(treeNodes).values({
    id,
    projectId: PROJECT_ID,
    nodeType: "scene",
    title: id,
    sortOrder: id,
    content: "{}",
    version,
    createdAt: updatedAt,
    updatedAt,
  });
}

beforeEach(async () => {
  await db
    .delete(projectSettings)
    .where(eq(projectSettings.projectId, PROJECT_ID));
  await db.delete(treeNodes).where(eq(treeNodes.projectId, PROJECT_ID));
  await db
    .insert(projects)
    .values({
      id: PROJECT_ID,
      title: PROJECT_ID,
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:00:00.000Z",
    })
    .onConflictDoNothing();
});

afterAll(async () => {
  await db.delete(projects).where(eq(projects.id, PROJECT_ID));
});

describe("body mention index state", () => {
  it("treats scanned scenes with zero mention rows as ready", async () => {
    await insertScene("scene-1");
    await insertScene("scene-2");

    await record([
      {
        sceneId: "scene-1",
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      },
      {
        sceneId: "scene-2",
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      },
    ]);

    await expect(isBodyMentionIndexReady(PROJECT_ID, entries)).resolves.toBe(
      true,
    );
  });

  it("走査の途中で項目が入れ直されたら、その走査の印は有効にならない", async () => {
    await insertScene("scene-1");
    const scans = [
      {
        sceneId: "scene-1",
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      },
    ];
    const key = "internal.codex.bodyMentionGeneration";
    // 世代の値が無い作品では、前に書いた印と同じ指紋になる。
    const first = await readBodyMentionFingerprint(PROJECT_ID, entries);
    expect(first).toBe(await matcherHash(entries));

    let before = first;
    for (const value of ["first", "second"]) {
      await db
        .insert(projectSettings)
        .values({ projectId: PROJECT_ID, key, value })
        .onConflictDoUpdate({
          target: [projectSettings.projectId, projectSettings.key],
          set: { value },
        });
      await recordBodyMentionScans(PROJECT_ID, before, scans);
      expect(await isBodyMentionIndexReady(PROJECT_ID, entries)).toBe(false);

      before = await readBodyMentionFingerprint(PROJECT_ID, entries);
      await recordBodyMentionScans(PROJECT_ID, before, scans);
      expect(await isBodyMentionIndexReady(PROJECT_ID, entries)).toBe(true);
    }
  });

  it("版か項目の組が走査の時と違えば、印を書かずに false を返す", async () => {
    await insertScene("scene-1");
    await db
      .insert(codexEntries)
      .values({ ...entries[0]!, projectId: PROJECT_ID, aliases: "[]" });
    const [target] = await db
      .select()
      .from(codexEntries)
      .where(eq(codexEntries.projectId, PROJECT_ID));
    const scanned = [target!];
    const guard = rescanMatcherGuard(PROJECT_ID, scanned);
    const fingerprint = await readBodyMentionFingerprint(PROJECT_ID, scanned);
    const scan = (version: number) => ({
      sceneId: "scene-1",
      version,
      updatedAt: "2026-07-13T00:00:01.000Z",
    });
    const write = (version: number) =>
      recordBodyMentionScans(PROJECT_ID, fingerprint, [scan(version)], guard);
    const ready = () => isBodyMentionIndexReady(PROJECT_ID, scanned);
    try {
      expect(await write(2)).toBe(false);
      const rename = (name: string) =>
        db
          .update(codexEntries)
          .set({ name })
          .where(eq(codexEntries.id, target!.id));
      await rename("次郎");
      expect(await write(1)).toBe(false);
      expect(await ready()).toBe(false);
      await rename(target!.name);
      expect(await write(1)).toBe(true);
      expect(await ready()).toBe(true);
    } finally {
      await db
        .delete(codexEntries)
        .where(eq(codexEntries.projectId, PROJECT_ID));
    }
  });

  it("項目の読みを渡すと、その返事より前の世代で指紋を作る", async () => {
    const key = "internal.codex.bodyMentionGeneration";
    await db
      .insert(projectSettings)
      .values({ projectId: PROJECT_ID, key, value: "first" });
    let reply!: () => void;
    const reading = new Promise<typeof entries>((resolve) => {
      reply = () => resolve(entries);
    });
    const fingerprint = readBodyMentionFingerprint(PROJECT_ID, reading);
    await db
      .update(projectSettings)
      .set({ value: "second" })
      .where(eq(projectSettings.key, key));
    reply();

    expect(await fingerprint).toBe(await matcherHash(entries, "first"));
  });

  it("does not accept an eighty-percent partial scan as complete", async () => {
    for (let i = 1; i <= 5; i += 1) await insertScene(`scene-${i}`);

    await record(
      [1, 2, 3, 4].map((i) => ({
        sceneId: `scene-${i}`,
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      })),
    );

    await expect(isBodyMentionIndexReady(PROJECT_ID, entries)).resolves.toBe(
      false,
    );
  });

  it("invalidates the marker when scene content revision changes", async () => {
    await insertScene("scene-1");
    await record([
      {
        sceneId: "scene-1",
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      },
    ]);

    await db
      .update(treeNodes)
      .set({ version: 2, updatedAt: "2026-07-13T00:00:02.000Z" })
      .where(eq(treeNodes.id, "scene-1"));

    await expect(isBodyMentionIndexReady(PROJECT_ID, entries)).resolves.toBe(
      false,
    );
  });

  it("invalidates the marker when matcher patterns change", async () => {
    await insertScene("scene-1");
    await record([
      {
        sceneId: "scene-1",
        version: 1,
        updatedAt: "2026-07-13T00:00:01.000Z",
      },
    ]);

    await expect(
      isBodyMentionIndexReady(PROJECT_ID, [
        { ...entries[0], aliases: JSON.stringify(["タロウ"]) },
      ]),
    ).resolves.toBe(false);
  });
});
