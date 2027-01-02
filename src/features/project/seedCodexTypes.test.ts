import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { db } from "@/db/client";
import {
  projects,
  codexTypes,
  codexEntries,
  codexDetailDefinitions,
  codexDetailValues,
  codexTags,
  codexEntryTags,
  narrativeChangeTransactions,
} from "@/db/schema";
import { eq, and } from "drizzle-orm";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { buildDuplicateCodexEntry } from "@/features/codex/buildDuplicateCodexEntry";
import { listCodexEntries } from "@/features/codex/api";
import * as codex from "@/features/codex/api";
import { captureImportDestination } from "@/features/import/importDestination";
import { importCodexEntries } from "@/features/import/importApi";
import { createScanImportOperations } from "@/features/import/scan/scanImportOperations";
import { restoreCodexEntry } from "@/features/trash-bin/restorers/codex";
import { seedCodexTypesFromProject } from "./seedCodexTypes";
import { PROJECT_ID } from "./constants";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { installBrowserMock } from "@/lib/tauri";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { waitEntryStageWrites } from "@/features/codex/phaseApi";

// 実装はそのまま動かし、呼ばれた項目だけを記録する。
vi.mock("@/features/codex/phaseApi", async (original) => {
  const actual = await original<typeof import("@/features/codex/phaseApi")>();
  return {
    ...actual,
    waitEntryStageWrites: vi.fn(actual.waitEntryStageWrites),
  };
});

const SOURCE = PROJECT_ID;
const TARGET = "seed-target-project";
let browser: PersistentBrowserMock;

beforeEach(async () => {
  publishCurrentProjectId(TARGET);
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installBrowserMock(browser);
  const now = new Date().toISOString();
  // This suite intentionally reuses the shared browser database. Clear the
  // fixture's dependent rows explicitly because canonical foreign keys now
  // match the desktop database and do not permit deleting referenced projects.
  await db.delete(codexEntryTags);
  await db.delete(codexDetailValues);
  await db.delete(codexDetailDefinitions);
  await db.delete(codexTags);
  await db.delete(codexEntries);
  await db.delete(codexTypes);
  await db.delete(projects);
  await db.insert(projects).values([
    { id: SOURCE, title: "Source", createdAt: now, updatedAt: now },
    { id: TARGET, title: "Target", createdAt: now, updatedAt: now },
  ]);
  // Project creation seeds the built-in types through the canonical DB
  // trigger. Customize those rows instead of inserting duplicate slugs.
  await db
    .update(codexTypes)
    .set({ label: "Characters", color: "#111111" })
    .where(
      and(eq(codexTypes.projectId, SOURCE), eq(codexTypes.slug, "character")),
    );
  await db
    .update(codexTypes)
    .set({ label: "キャラクター", color: "#333333" })
    .where(
      and(eq(codexTypes.projectId, TARGET), eq(codexTypes.slug, "character")),
    );
  await db.insert(codexTypes).values({
    id: "src-type-faction",
    projectId: SOURCE,
    slug: "faction",
    label: "Factions",
    color: "#222222",
    isBuiltin: 0,
    sortOrder: 5,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
  browser.close();
});

it("複製先だけ概要を正規化して作成する", async () => {
  const marked =
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"甲\\r\\n乙","marks":[{"type":"authorship","attrs":{"source":"ai","timestamp":"10:00","model":null,"chatMessageId":null,"traceId":null,"toolName":null,"toolVersion":null,"manualOverride":false,"originalLength":null}}]}]}]}';
  for (const [summary, expected] of [
    ['{"type": "doc"}', ""],
    [
      '{ "content": [{"type":"paragraph","content":[{"text":"文A","type":"text"}]}], "type":"doc" }',
      summaryDocFromPlain("文A"),
    ],
    [JSON.stringify(JSON.parse(marked), null, 2), marked],
    [
      '{"type":"doc","content":[{"type":"heading","content":[{"type":"text","text":"甲\\r\\n乙","marks":[{"type":"bold"},{"type":"authorship","attrs":{"source":"ai","timestamp":"10:00","originalLength":1.0}}]}]}]}',
      marked,
    ],
    ...["2", "9007199254740993"].map((length) => {
      const doc = marked.replace(
        '"originalLength":null',
        `"originalLength":${length}`,
      );
      return [` ${doc}`, doc];
    }),
  ]) {
    const id = crypto.randomUUID();
    await db.insert(codexEntries).values({
      id,
      projectId: TARGET,
      type: "character",
      name: "項目",
      content: "{}",
      summary,
    });
    const source = await codex.getCodexEntry(TARGET, id);
    const data = await buildDuplicateCodexEntry(TARGET, id);
    if (!data) throw new Error("複製元がありません");
    const copy = await codex.createCodexEntry(
      { ...data, projectId: TARGET, id: crypto.randomUUID() },
      { summaryForm: "stored" },
    );
    expect(copy.summary).toBe(expected);
    expect(await codex.getCodexEntry(TARGET, id)).toEqual(source);
  }
});

describe("seedCodexTypesFromProject", () => {
  it.each([null, "", summaryDocFromPlain('{"type": "doc"}')])(
    "複写と復元は文字列の概要だけを保存値として渡す（%j）",
    async (summary) => {
      const create = vi.spyOn(codex, "createCodexEntry");
      await db.insert(codexEntries).values({
        id: "source",
        projectId: SOURCE,
        type: "character",
        name: "項目",
        content: "{}",
        summary,
      });
      await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);
      const restored = await restoreCodexEntry(
        {
          id: "trash",
          projectId: TARGET,
          kind: "structure-item",
          subKind: "codex-entry",
          originSceneId: null,
          originCodexId: null,
          previewText: "",
          previewMeta: null,
          charCount: 0,
          isInteresting: false,
          deletedAt: "2026-01-01",
          payload: {
            originalId: "entry",
            category: "character",
            name: "復元",
            body: "{}",
            summary,
            aliases: null,
            excludedAliases: null,
            icon: null,
            notes: null,
            contextMode: "mentioned",
            childrenBudget: "compact",
            parentId: null,
            fields: [],
            links: [],
            imageRefs: [],
          },
        },
        { projectId: TARGET },
      );
      expect(restored.ok).toBe(true);
      if (!restored.ok) throw new Error(restored.message);
      expect(await codex.getCodexEntry(TARGET, restored.newId)).toMatchObject({
        name: "復元",
        summary: summary ?? "",
      });
      expect(create).toHaveBeenCalledTimes(2);
      for (const [data, opts] of create.mock.calls) {
        expect(await codex.getCodexEntry(TARGET, data.id)).toMatchObject({
          summary: summary ?? "",
        });
        expect(data.summary ?? null).toBe(summary);
        expect(data).not.toHaveProperty("summaryForm");
        if (summary === null)
          expect(opts ?? {}).not.toHaveProperty("summaryForm");
        else expect(opts?.summaryForm).toBe("stored");
      }
    },
  );

  it.each(['{"type": "doc"}', "", null])(
    "複写する概要が文字列の時だけ保存値を指定する: %j",
    async (summary) => {
      await db.insert(codexEntries).values({
        id: "entry-summary",
        projectId: SOURCE,
        type: "character",
        name: "Source",
        summary,
      });
      const invoke = vi.spyOn(browser, "invoke");
      await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);
      const payload = invoke.mock.calls.find(
        ([command]) => command === "codex_create",
      )?.[1]?.payload;
      expect(payload).toMatchObject({ summary });
      if (summary === null) expect(payload).not.toHaveProperty("summaryForm");
      else expect(payload).toHaveProperty("summaryForm", "stored");
    },
  );

  it("通常の取込みと原稿の取込みは保存値の指定を付けない", async () => {
    const create = vi.spyOn(codex, "createCodexEntry");
    const invoke = vi.spyOn(browser, "invoke");
    const update = vi.spyOn(codex, "updateCodexEntry");
    const entry = {
      id: "entry",
      type: "character" as const,
      name: "人物",
      summary: '{"type":"doc"}',
      aliases: [],
    };
    const result = await importCodexEntries(captureImportDestination(), [
      {
        ...entry,
        ncId: "source",
        content: "{}",
        contextMode: "mentioned",
        tagsCache: "[]",
      },
    ]);
    expect(result.errors).toEqual([]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    await createScanImportOperations().importCodexEntries(TARGET, [
      {
        ...entry,
        id: "scan",
        sourceEntityId: "source",
        parentId: entry.id,
        evidence: [{ sectionId: "section", paragraphId: "paragraph" }],
        confidence: 1,
      },
    ]);
    expect(create).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].summary).toBe(entry.summary);
    for (const [data, opts] of create.mock.calls) {
      expect(data).not.toHaveProperty("summaryForm");
      expect(opts).not.toHaveProperty("summaryForm");
    }
    for (const [, , data, opts] of update.mock.calls) {
      expect(data).not.toHaveProperty("summaryForm");
      expect(opts).not.toHaveProperty("summaryForm");
    }
    const writes = invoke.mock.calls.filter(
      ([command]) => command === "codex_create" || command === "codex_update",
    );
    expect(writes).toHaveLength(4);
    for (const [, args] of writes)
      expect(args?.payload).not.toHaveProperty("summaryForm");
  });

  it("copies entries and detail values for selected types with remapped ids", async () => {
    await db.insert(codexDetailDefinitions).values({
      id: "def-age",
      projectId: SOURCE,
      typeSlug: "character",
      name: "Age",
      fieldType: "text",
      sortOrder: 0,
      includeInContext: 1,
    });
    await db.insert(codexEntries).values([
      {
        id: "entry-parent",
        projectId: SOURCE,
        type: "character",
        name: "Parent Hero",
        content: "{}",
      },
      {
        id: "entry-child",
        projectId: SOURCE,
        type: "character",
        parentId: "entry-parent",
        name: "Child Hero",
        content: "{}",
      },
    ]);
    await db.insert(codexDetailValues).values({
      id: "val-age",
      entryId: "entry-parent",
      definitionId: "def-age",
      value: "20",
    });

    await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);

    const targetEntries = await listCodexEntries(TARGET, "character");
    expect(targetEntries).toHaveLength(2);
    expect(targetEntries.map((e) => e.name).sort()).toEqual([
      "Child Hero",
      "Parent Hero",
    ]);
    expect(targetEntries.every((e) => e.projectId === TARGET)).toBe(true);
    expect(
      targetEntries.every(
        (e) => !["entry-parent", "entry-child"].includes(e.id),
      ),
    ).toBe(true);

    const child = targetEntries.find((e) => e.name === "Child Hero");
    const parent = targetEntries.find((e) => e.name === "Parent Hero");
    expect(child?.parentId).toBe(parent?.id);

    const targetDefs = await db
      .select()
      .from(codexDetailDefinitions)
      .where(eq(codexDetailDefinitions.projectId, TARGET));
    expect(targetDefs.some((d) => d.name === "Age")).toBe(true);

    const targetValues = await db
      .select()
      .from(codexDetailValues)
      .where(eq(codexDetailValues.entryId, parent!.id));
    expect(targetValues).toHaveLength(1);
    expect(targetValues[0].value).toBe("20");

    const importTransactions = await db
      .select({ origin: narrativeChangeTransactions.origin })
      .from(narrativeChangeTransactions)
      .where(eq(narrativeChangeTransactions.projectId, TARGET));
    expect(importTransactions.length).toBeGreaterThan(0);
    expect(importTransactions.every(({ origin }) => origin === "import")).toBe(
      true,
    );
  });

  it("waits for each copied source entry's stage writes before reading its stages", async () => {
    await db.insert(codexEntries).values([
      {
        id: "wait-entry-a",
        projectId: SOURCE,
        type: "character",
        name: "Wait A",
        content: "{}",
      },
      {
        id: "wait-entry-b",
        projectId: SOURCE,
        type: "character",
        name: "Wait B",
        content: "{}",
      },
    ]);
    vi.mocked(waitEntryStageWrites).mockClear();

    await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);

    expect(waitEntryStageWrites).toHaveBeenCalledWith("wait-entry-a");
    expect(waitEntryStageWrites).toHaveBeenCalledWith("wait-entry-b");
  });

  it("copies custom codex types that do not exist on the target project", async () => {
    await db.insert(codexEntries).values({
      id: "entry-faction",
      projectId: SOURCE,
      type: "faction",
      name: "Rebels",
      content: "{}",
    });

    await seedCodexTypesFromProject(SOURCE, TARGET, ["faction"]);

    const targetTypes = await db
      .select()
      .from(codexTypes)
      .where(eq(codexTypes.projectId, TARGET));
    expect(targetTypes.some((t) => t.slug === "faction")).toBe(true);

    const targetEntries = await listCodexEntries(TARGET, "faction");
    expect(targetEntries).toHaveLength(1);
    expect(targetEntries[0].name).toBe("Rebels");
  });

  it("does not copy entries from unselected types", async () => {
    await db.insert(codexEntries).values({
      id: "entry-faction-only",
      projectId: SOURCE,
      type: "faction",
      name: "Hidden Faction",
      content: "{}",
    });

    await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);

    const factionEntries = await listCodexEntries(TARGET, "faction");
    expect(factionEntries).toHaveLength(0);
  });

  it("copies codex tags and entry-tag links for seeded entries", async () => {
    await db.insert(codexEntries).values({
      id: "entry-tagged",
      projectId: SOURCE,
      type: "character",
      name: "Tagged Hero",
      content: "{}",
    });
    await db.insert(codexTags).values({
      id: "src-tag-pro",
      projectId: SOURCE,
      name: "protagonist",
      color: "#abcabc",
    });
    await db.insert(codexEntryTags).values({
      entryId: "entry-tagged",
      tagId: "src-tag-pro",
    });

    await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);

    const targetTags = await db
      .select()
      .from(codexTags)
      .where(eq(codexTags.projectId, TARGET));
    const newTag = targetTags.find((t) => t.name === "protagonist");
    expect(newTag).toBeDefined();
    expect(newTag!.id).not.toBe("src-tag-pro");

    const tagged = (await listCodexEntries(TARGET, "character")).find(
      (e) => e.name === "Tagged Hero",
    );
    expect(tagged).toBeDefined();
    const links = await db
      .select()
      .from(codexEntryTags)
      .where(eq(codexEntryTags.entryId, tagged!.id));
    expect(links).toHaveLength(1);
    expect(links[0].tagId).toBe(newTag!.id);
  });

  it("updates an existing target type's appearance from the source", async () => {
    await db.insert(codexEntries).values({
      id: "entry-appearance",
      projectId: SOURCE,
      type: "character",
      name: "Appearance Probe",
      content: "{}",
    });

    await seedCodexTypesFromProject(SOURCE, TARGET, ["character"]);

    const [targetChar] = await db
      .select()
      .from(codexTypes)
      .where(
        and(eq(codexTypes.projectId, TARGET), eq(codexTypes.slug, "character")),
      );
    expect(targetChar.label).toBe("Characters");
    expect(targetChar.color).toBe("#111111");
  });
});
