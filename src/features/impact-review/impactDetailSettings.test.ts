// @vitest-environment happy-dom
import { eq } from "drizzle-orm";
import initSqlJs from "sql.js/dist/sql-asm.js";
import { beforeAll, expect, it, vi } from "vitest";
import { db } from "@/db/client";
import {
  codexDetailValues,
  codexEntries,
  codexEntryPhases,
  projects,
  treeNodes,
} from "@/db/schema";
import {
  createDefinition,
  deleteDefinition,
  getDefinition,
  updateDefinition,
  upsertValue,
} from "@/features/codex/detailApi";
import {
  createPhase,
  listDetailOverridesByPhase,
  listPhasesByEntry,
} from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { runPostEffectMulti } from "@/features/post-effect/api";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { getBaseline, saveBaseline } from "./baseline";
import { computeChangeId } from "./diff";
import type { CodexSnapshot } from "./diff";
import { buildCodexSnapshot } from "./snapshot";
import { narrowCandidateScenes } from "./narrowing";
import { readImpactPending } from "./readImpactPending";
import { runImpactReview } from "./runImpactReview";

vi.mock("./narrowing", () => ({ narrowCandidateScenes: vi.fn() }));
vi.mock("@/features/post-effect/api", () => ({ runPostEffectMulti: vi.fn() }));

const projectId = "default-project";
const value = "value-7731";
const narrow = vi.mocked(narrowCandidateScenes);
const start = vi.mocked(runPostEffectMulti);

beforeAll(async () => {
  // UNION ALL の同名の列には Native の execute.rs と同じ接尾辞を付ける。
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  const statement = database.prepare("SELECT 1");
  const prototype = Object.getPrototypeOf(statement);
  const original = prototype.getAsObject;
  database.close();
  prototype.getAsObject = function (this: {
    get(): unknown[];
    getColumnNames(): string[];
  }) {
    const values = this.get();
    const row: Record<string, unknown> = {};
    this.getColumnNames().forEach((name, index) => {
      row[Object.hasOwn(row, name) ? `${name}\u0000${index}` : name] =
        values[index];
    });
    return row;
  };
  setCurrentWorkspaceIdentity({
    path: "/workspace/impact.grimodex",
    openRevision: 1,
  });
  await db.insert(treeNodes).values({
    id: "scene-1",
    projectId,
    nodeType: "scene",
    title: "場面1",
    sortOrder: "a0",
    content: JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "人物A" }] },
      ],
    }),
  });
  return () => {
    prototype.getAsObject = original;
  };
});

async function arrange(phase = false) {
  const entryId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const name = `欄-${crypto.randomUUID()}`;
  await db.insert(codexEntries).values({
    id: entryId,
    projectId,
    type: "character",
    name: "人物A",
    summary: "summary-before",
    content: "{}",
    contextMode: "mentioned",
  });
  await createDefinition({
    id,
    projectId,
    typeSlug: "character",
    name,
    includeInContext: 1,
  });
  if (phase) {
    const row = await createPhase({
      id: crypto.randomUUID(),
      entryId,
      label: "後編",
      anchorNodeId: "scene-1",
    });
    await usePhaseStore.getState().loadPhasesForEntry(entryId);
    usePhaseStore.setState({
      sceneTimeIndex: {
        readingOrder: new Map([["scene-1", 0]]),
        explicitStoryOrder: new Map(),
        inheritedStoryOrder: new Map(),
        liveSceneCount: 1,
        scheduledSceneCount: 0,
        revision: 1,
      },
    });
    await usePhaseStore
      .getState()
      .upsertDetailOverride(row.id, id, value, { throwOnConflict: true });
  }
  if (!phase) await upsertValue(entryId, id, value);
  narrow.mockResolvedValue([]);
  expect((await runImpactReview(entryId)).status).toBe("no-candidates");
  const saved = (await getBaseline(entryId))!;
  expect(phase ? saved.phases?.[0].details : saved.details).toEqual([
    { definitionId: id, name, value, fieldType: "text" },
  ]);
  narrow
    .mockClear()
    .mockResolvedValue([
      { sceneId: "scene-1", score: 1, matchedBy: ["sparse"] },
    ]);
  start.mockClear().mockImplementation(async (_, callbacks) => {
    await callbacks?.beforeStart?.();
    return { runId: "run-1", cleanup: () => {} };
  });
  const update = async (data: { name?: string; includeInContext?: number }) => {
    const definition = (await getDefinition(id))!;
    await updateDefinition(id, data, { baseVersion: definition.version });
  };
  const setValue = async (next: string | null) => {
    const [current] = await db
      .select()
      .from(codexDetailValues)
      .where(eq(codexDetailValues.entryId, entryId));
    const currentValue = current?.definitionId === id ? current : undefined;
    return upsertValue(entryId, id, next, {
      baseVersion: currentValue!.version,
    });
  };
  return { entryId, id, name, saved, update, setValue };
}

function payload() {
  expect(start).toHaveBeenCalledTimes(1);
  return JSON.parse(start.mock.calls[0][0].scenes[0].codex_payload_json);
}

/** 定義の番号を持たない形の基準。 */
const withoutIds = (saved: CodexSnapshot): CodexSnapshot => ({
  ...saved,
  details: saved.details.map(({ definitionId: _, ...detail }) => detail),
  phases: saved.phases?.map((phase) => ({
    ...phase,
    details: phase.details.map(({ definitionId: _, ...detail }) => detail),
  })),
});

function expectNotSent(...texts: string[]) {
  for (const text of texts) {
    expect(JSON.stringify(start.mock.calls[0][0])).not.toContain(text);
    for (const [, , query] of narrow.mock.calls)
      expect(query).not.toContain(text);
  }
}

/** 同じ欄名の欄を location に作り、項目の種類を location にする。 */
async function changeKind(entryId: string, name: string) {
  const definition = await createDefinition({
    id: crypto.randomUUID(),
    projectId,
    typeSlug: "location",
    name,
    includeInContext: 1,
  });
  await setKind(entryId, "location");
  return definition.id;
}

async function setKind(entryId: string, type: string) {
  await db
    .update(codexEntries)
    .set({ type })
    .where(eq(codexEntries.id, entryId));
}

/** 時期を、表示できた状態で消した形にする。 */
async function removePhase(entryId: string, saved: CodexSnapshot) {
  const phaseId = saved.phases![0].phaseId;
  await saveBaseline(projectId, entryId, {
    ...saved,
    visibleDeletedPhaseIds: [phaseId],
  });
  await db.delete(codexEntryPhases).where(eq(codexEntryPhases.id, phaseId));
}

async function setPhaseDetail(
  entryId: string,
  definitionId: string,
  next: string,
) {
  const [phase] = await listPhasesByEntry(entryId);
  await usePhaseStore.getState().loadPhasesForEntry(entryId);
  await usePhaseStore
    .getState()
    .upsertDetailOverride(phase.id, definitionId, next, {
      throwOnConflict: true,
    });
}

it("詳細欄は項目の種類の定義から読む", async () => {
  const { entryId, name } = await arrange();
  await changeKind(entryId, name);
  expect((await buildCodexSnapshot(entryId))?.snapshot.details).toEqual([]);
});

it("時期の詳細欄も項目の種類の定義から読む", async () => {
  const { entryId, name } = await arrange(true);
  await changeKind(entryId, name);
  expect((await buildCodexSnapshot(entryId))?.snapshot.phases).toEqual([]);
});

it("同じ欄名の欄が別の種類にある時は、項目の種類の値を読む", async () => {
  const { entryId, name } = await arrange();
  const definitionId = await changeKind(entryId, name);
  await upsertValue(entryId, definitionId, "new-value");
  expect((await buildCodexSnapshot(entryId))?.snapshot.details).toEqual([
    { definitionId, name, value: "new-value", fieldType: "text" },
  ]);
});

it("別の種類にも同じ欄名がある欄は、今の値と違う基準の値を比べない", async () => {
  const { entryId, name } = await arrange();
  const definitionId = await changeKind(entryId, name);
  await upsertValue(entryId, definitionId, "new-value");
  expect(await readImpactPending(entryId)).toEqual({
    state: "pending",
    changeCount: 1,
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: "new-value" },
  ]);
  expect(JSON.stringify(start.mock.calls[0][0])).not.toContain(value);
  for (const [, , query] of narrow.mock.calls)
    expect(query).not.toContain(value);
});

it("時期の欄でも、今の値と違う基準の値を比べない", async () => {
  const { entryId, id, name } = await arrange(true);
  const definitionId = await changeKind(entryId, name);
  await setPhaseDetail(entryId, definitionId, "new-value");
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "phase_detail", name, phase: "後編", old: "", new: "new-value" },
  ]);
  expect(JSON.stringify(start.mock.calls)).not.toContain(value);
  for (const [, , query] of narrow.mock.calls)
    expect(query).not.toContain(value);
  const [phase] = await listPhasesByEntry(entryId);
  expect(
    (await listDetailOverridesByPhase(phase.id))
      .map((row) => row.definitionId)
      .sort(),
  ).toEqual([id, definitionId].sort());
});

it("別の種類にも同じ欄名がある欄が空なら、差分にしない", async () => {
  const { entryId, name, saved } = await arrange();
  await changeKind(entryId, name);
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(await getBaseline(entryId)).toEqual(saved);
});

it("番号の違う基準の欄は、値が同じでも使わない", async () => {
  const { entryId, name } = await arrange();
  const definitionId = await changeKind(entryId, name);
  await upsertValue(entryId, definitionId, value);
  expect(await readImpactPending(entryId)).toEqual({
    state: "pending",
    changeCount: 1,
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: value },
  ]);
});

it("種類を変えて元の種類にした項目は、今の種類の欄だけを読む", async () => {
  const { entryId, id, name } = await arrange();
  const definitionId = await changeKind(entryId, name);
  await upsertValue(entryId, definitionId, "new-value");
  await setKind(entryId, "character");
  expect((await buildCodexSnapshot(entryId))?.snapshot.details).toEqual([
    { definitionId: id, name, value, fieldType: "text" },
  ]);
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
});

it("種類を変えている間の基準の値は、元の種類にした後に比べない", async () => {
  const { entryId, name, saved } = await arrange();
  const foreignDefinitionId = await changeKind(entryId, name);
  await upsertValue(entryId, foreignDefinitionId, "new-value");
  await setKind(entryId, "character");
  await saveBaseline(projectId, entryId, {
    ...saved,
    details: [
      {
        definitionId: foreignDefinitionId,
        name,
        value: "new-value",
        fieldType: "text",
      },
    ],
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: value },
  ]);
  expect(JSON.stringify(start.mock.calls[0][0])).not.toContain("new-value");
});

it("同じ名前の欄が両方の種類にあり、今の種類の値だけを直した場合に差分が出る", async () => {
  const { entryId, name, setValue } = await arrange();
  const definitionId = await changeKind(entryId, name);
  await upsertValue(entryId, definitionId, "new-value");
  await setKind(entryId, "character");
  await setValue("next-value");
  expect(await readImpactPending(entryId)).toEqual({
    state: "pending",
    changeCount: 1,
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: value, new: "next-value" },
  ]);
  expectNotSent("new-value");
});

it("今は無い時期の欄名が別の種類に無ければ値を比べる", async () => {
  const { entryId, name, saved } = await arrange(true);
  await removePhase(entryId, saved);
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "phase_detail", name, phase: "後編", old: value, new: "" },
  ]);
});

it.each([0, 1])(
  "消えた時期の欄は、番号が合えば比べる（別種類の欄の含める=%i）",
  async (includeInContext) => {
    const { entryId, name, saved } = await arrange(true);
    await createDefinition({
      id: crypto.randomUUID(),
      projectId,
      typeSlug: "location",
      name,
      includeInContext,
    });
    await removePhase(entryId, saved);
    expect((await runImpactReview(entryId)).status).toBe("started");
    expect(payload().changes).toEqual([
      { field: "phase_detail", name, phase: "後編", old: value, new: "" },
    ]);
  },
);

it("種類を変えていない項目の時期詳細は、旧値を通常どおり比べる", async () => {
  const { entryId, id, name } = await arrange(true);
  await createDefinition({
    id: crypto.randomUUID(),
    projectId,
    typeSlug: "location",
    name,
    includeInContext: 1,
  });
  await setPhaseDetail(entryId, id, "phase-after");
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    {
      field: "phase_detail",
      name,
      phase: "後編",
      old: value,
      new: "phase-after",
    },
  ]);
});

it("実行中に関係ない欄を変えても送り直さない", async () => {
  const { entryId, id, name, setValue } = await arrange();
  await setValue("after-start");
  start.mockImplementationOnce(async (_, callbacks) => {
    await callbacks?.beforeStart?.();
    await createDefinition({
      id: crypto.randomUUID(),
      projectId,
      typeSlug: "location",
      name,
      includeInContext: 1,
    });
    await callbacks?.onDone?.({ run_id: "run-1", annotation_count: 1 });
    return { runId: "run-1", cleanup: () => {} };
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect((await getBaseline(entryId))?.details).toEqual([
    { definitionId: id, name, value: "after-start", fieldType: "text" },
  ]);
});

it.each(["値", "改名", "含めない"])(
  "実行中に比べる対象が変わったら再実行する (%s)",
  async (change) => {
    const { entryId, saved, setValue } = await arrange();
    const extraId = crypto.randomUUID();
    await createDefinition({
      id: extraId,
      projectId,
      typeSlug: "character",
      name: `対象-${extraId}`,
      includeInContext: 1,
    });
    await setValue("after-start");
    start.mockImplementationOnce(async (_, callbacks) => {
      await callbacks?.beforeStart?.();
      if (change === "値") await setValue("during-run");
      else {
        const definition = (await getDefinition(extraId))!;
        await updateDefinition(
          extraId,
          change === "改名"
            ? { name: `変更-${extraId}` }
            : { includeInContext: 0 },
          { baseVersion: definition.version },
        );
      }
      await callbacks?.onDone?.({ run_id: "run-1", annotation_count: 1 });
      return { runId: "run-1", cleanup: () => {} };
    });
    expect((await runImpactReview(entryId)).status).toBe("started");
    expect(await getBaseline(entryId)).toEqual(saved);
    expect((await runImpactReview(entryId)).status).toBe("started");
  },
);

it("今は無い時期の欄は、番号が一致すれば値を比べる", async () => {
  const { entryId, name, saved } = await arrange(true);
  await createDefinition({
    id: crypto.randomUUID(),
    projectId,
    typeSlug: "location",
    name,
    includeInContext: 1,
  });
  await removePhase(entryId, saved);
  expect(await readImpactPending(entryId)).toEqual({
    state: "pending",
    changeCount: 1,
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "phase_detail", name, phase: "後編", old: value, new: "" },
  ]);
});

it.each(["base", "Phase", "削除", "改名"])(
  "%s: 今の欄名で要約と詳細の差分・検索語を組む",
  async (kind) => {
    const { entryId, id, saved, update, setValue } = await arrange(
      kind === "Phase",
    );
    if (kind === "削除") await deleteDefinition(id);
    else if (kind === "改名") {
      await update({ name: "新名称" });
      await setValue("new-value");
    } else await update({ includeInContext: 0 });
    expect(await getBaseline(entryId)).toEqual(saved);
    await db
      .update(codexEntries)
      .set({ summary: "summary-after" })
      .where(eq(codexEntries.id, entryId));
    expect((await runImpactReview(entryId)).status).toBe("started");
    const diff = payload();
    const changes = [
      {
        field: "summary" as const,
        name: null,
        old: "summary-before",
        new: "summary-after",
      },
      ...(kind === "改名"
        ? [
            {
              field: "detail" as const,
              name: "新名称",
              old: value,
              new: "new-value",
            },
          ]
        : []),
    ];
    expect.soft(diff.changes).toEqual(changes);
    if (kind !== "改名") expect.soft(diff.change_summary).not.toContain(value);
    else expectNotSent(id);
    expect.soft(diff.change_id).toBe(computeChangeId(entryId, changes));
    for (const [, , query] of narrow.mock.calls) {
      if (kind !== "改名") expect.soft(query).not.toContain(value);
      expect(query).toContain("summary-after");
    }
  },
);

it.each([null, "new-value"] as const)(
  "作り直した同名の欄は、前の値を使わない (%s)",
  async (next) => {
    const { entryId, name, update } = await arrange();
    await update({ name: `${name}（旧）`, includeInContext: 0 });
    const replacementId = crypto.randomUUID();
    await createDefinition({
      id: replacementId,
      projectId,
      typeSlug: "character",
      name,
      includeInContext: 1,
    });
    if (next !== null) await upsertValue(entryId, replacementId, next);
    const result = await runImpactReview(entryId);
    expect(result.status).toBe(next === null ? "no-change" : "started");
    if (next !== null) {
      expect(payload().changes).toEqual([
        { field: "detail", name, old: "", new: next },
      ]);
      expectNotSent(value);
    }
  },
);

it.each([false, true])(
  "番号の無い基準の同じ値は差分にせず、番号を付けて保存する（時期=%s）",
  async (phase) => {
    const { entryId, saved } = await arrange(phase);
    const legacy = withoutIds(saved);
    await saveBaseline(projectId, entryId, legacy);
    expect(await readImpactPending(entryId)).toEqual({ state: "none" });
    expect(await getBaseline(entryId)).toEqual(legacy);
    expect((await runImpactReview(entryId)).status).toBe("no-change");
    expect(narrow).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(await getBaseline(entryId)).toEqual(saved);
  },
);

it("番号の無い基準の変えていない時期の欄は、変更として送らない", async () => {
  const { entryId, saved } = await arrange(true);
  await saveBaseline(projectId, entryId, withoutIds(saved));
  await db
    .update(codexEntries)
    .set({ summary: "summary-after" })
    .where(eq(codexEntries.id, entryId));
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    {
      field: "summary",
      name: null,
      old: "summary-before",
      new: "summary-after",
    },
  ]);
});

it("番号の無い基準の変更値を旧値にしない", async () => {
  const { entryId, name, saved, setValue } = await arrange();
  await saveBaseline(projectId, entryId, withoutIds(saved));
  await setValue("next-value");
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: "next-value" },
  ]);
  expectNotSent(value);
});

it("番号の無い基準の時期の欄の変更を拾い、旧値は空にする", async () => {
  const { entryId, id, name, saved } = await arrange(true);
  await saveBaseline(projectId, entryId, withoutIds(saved));
  await setPhaseDetail(entryId, id, "phase-after");
  expect(await readImpactPending(entryId)).toEqual({
    state: "pending",
    changeCount: 1,
  });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    {
      field: "phase_detail",
      name,
      phase: "後編",
      old: "",
      new: "phase-after",
    },
  ]);
  expectNotSent(value);
});

it.each([false, true])(
  "番号の無い基準の除外後の旧値を送らない（時期=%s）",
  async (phase) => {
    const { entryId, saved, update } = await arrange(phase);
    await saveBaseline(projectId, entryId, withoutIds(saved));
    await update({ includeInContext: 0 });
    await db
      .update(codexEntries)
      .set({ summary: "summary-after" })
      .where(eq(codexEntries.id, entryId));
    expect((await runImpactReview(entryId)).status).toBe("started");
    expect(payload().changes).toEqual([
      {
        field: "summary",
        name: null,
        old: "summary-before",
        new: "summary-after",
      },
    ]);
    expectNotSent(value);
  },
);

it("未確認の変更がある時は基準を保存し直さない", async () => {
  const { entryId, saved, setValue } = await arrange();
  const legacy = withoutIds(saved);
  await saveBaseline(projectId, entryId, legacy);
  await setValue("next-value");
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(await getBaseline(entryId)).toEqual(legacy);
});

it.each(["削除", "種類変更"])(
  "番号の無い基準の欄は %s 後の旧値を送らない",
  async (mode) => {
    const { entryId, name, saved } = await arrange();
    await saveBaseline(projectId, entryId, withoutIds(saved));
    if (mode === "削除") await deleteDefinition(saved.details[0].definitionId!);
    else await changeKind(entryId, name);
    await db
      .update(codexEntries)
      .set({ summary: "summary-after" })
      .where(eq(codexEntries.id, entryId));
    expect((await runImpactReview(entryId)).status).toBe("started");
    expect(payload().changes).toEqual([
      {
        field: "summary",
        name: null,
        old: "summary-before",
        new: "summary-after",
      },
    ]);
    expectNotSent(value);
  },
);

it("AI に渡せない項目では基準を保存し直さない", async () => {
  const { entryId, saved } = await arrange();
  const legacy = withoutIds(saved);
  await saveBaseline(projectId, entryId, legacy);
  await db
    .update(codexEntries)
    .set({ contextMode: "hidden" })
    .where(eq(codexEntries.id, entryId));
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(await getBaseline(entryId)).toEqual(legacy);
});

it("改名して含めない欄の旧値は送らない", async () => {
  const { entryId, id, name, update } = await arrange();
  const loc = await changeKind(entryId, name);
  await upsertValue(entryId, loc, "new-value");
  await update({ name: `${name}（旧）`, includeInContext: 0 });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: "new-value" },
  ]);
  expectNotSent(value, id, loc);
});

it("消した欄の旧値は送らない", async () => {
  const { entryId, id, name } = await arrange();
  const loc = await changeKind(entryId, name);
  await upsertValue(entryId, loc, "new-value");
  await deleteDefinition(id);
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: "", new: "new-value" },
  ]);
  expectNotSent(value, id, loc);
});

it("含めない欄の時期の値を解除した後は比べない", async () => {
  const { entryId, id, name, saved, update } = await arrange(true);
  await update({ includeInContext: 0 });
  await usePhaseStore.getState().loadPhasesForEntry(entryId);
  const phaseId = saved.phases![0].phaseId;
  await usePhaseStore.getState().deleteDetailOverride(phaseId, id);
  expect(await listDetailOverridesByPhase(phaseId)).toEqual([]);
  await changeKind(entryId, name);
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("消した欄と消した時期の旧値は比べない", async () => {
  const { entryId, id, name, saved } = await arrange(true);
  await changeKind(entryId, name);
  await deleteDefinition(id);
  await removePhase(entryId, saved);
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("改名した時期の欄は今の欄名で比べる", async () => {
  const { entryId, id, update } = await arrange(true);
  const currentName = `名称-${crypto.randomUUID()}`;
  await update({ name: currentName });
  await setPhaseDetail(entryId, id, "phase-after");
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    {
      field: "phase_detail",
      name: currentName,
      phase: "後編",
      old: value,
      new: "phase-after",
    },
  ]);
  expectNotSent(id);
});

it("欄名だけを変えても差分にしない", async () => {
  const { entryId, update } = await arrange();
  await update({ name: `新名称-${crypto.randomUUID()}` });
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("含める欄だけで知らせと実行の要否を決める", async () => {
  const { entryId, update, saved } = await arrange();
  await update({ includeInContext: 0 });
  expect.soft(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect.soft((await runImpactReview(entryId)).status).toBe("no-change");
  expect.soft(narrow).not.toHaveBeenCalled();
  expect.soft(start).not.toHaveBeenCalled();
  expect(await getBaseline(entryId)).toEqual(saved);
});

it("別作品の同じ種類・同名の欄が含まれても、この作品で外した旧値を送らない", async () => {
  const { entryId, name, update } = await arrange();
  const other = crypto.randomUUID();
  await db.insert(projects).values({ id: other, title: "別作品" });
  const definition = await createDefinition({
    id: crypto.randomUUID(),
    projectId: other,
    typeSlug: "character",
    name,
    includeInContext: 1,
  });
  expect(definition.projectId).toBe(other);
  await update({ includeInContext: 0 });
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("項目の種類に合わせて欄を選ぶ", async () => {
  const { entryId, setValue } = await arrange();
  await setValue("new-value");
  await db
    .update(codexEntries)
    .set({ type: "location" })
    .where(eq(codexEntries.id, entryId));
  expect(await readImpactPending(entryId)).toEqual({ state: "none" });
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
});

it("空の欄も開始前に含める指定を照合する", async () => {
  const { entryId, setValue, update } = await arrange();
  await setValue(null);
  const result = await runImpactReview(entryId, {
    beforeStart: async () => update({ includeInContext: 0 }),
  });
  expect(result.status).toBe("source-changed");
  expect(narrow).toHaveBeenCalledTimes(1);
});

it("含める欄の値を空にした差分を送る", async () => {
  const { entryId, name, setValue } = await arrange();
  await setValue(null);
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: value, new: "" },
  ]);
});

it("値を空にした欄は型が確かめられるときだけ比べる", async () => {
  const { entryId, id, name, saved, setValue } = await arrange();
  await saveBaseline(projectId, entryId, {
    ...saved,
    details: [{ definitionId: id, name, value }],
  });
  await setValue(null);
  expect((await runImpactReview(entryId)).status).toBe("no-change");
  expect(narrow).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
});

it("再び含める指定にした欄を比べる", async () => {
  const { entryId, name, setValue, update } = await arrange();
  await update({ includeInContext: 0 });
  await setValue("new-value");
  await update({ includeInContext: 1 });
  expect((await runImpactReview(entryId)).status).toBe("started");
  expect(payload().changes).toEqual([
    { field: "detail", name, old: value, new: "new-value" },
  ]);
});
