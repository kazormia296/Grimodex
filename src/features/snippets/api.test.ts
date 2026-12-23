import { beforeEach, describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { eq } from "drizzle-orm";
import { snippets } from "@/db/schema";
import * as schema from "@/db/schema";

const snippetApiHarness = vi.hoisted(() => ({
  db: {
    select: vi.fn(),
  },
  invoke: vi.fn(),
  runOrdinaryTimelapseBodyReplacement: vi.fn(),
  runTimelapseBodyWrite: vi.fn(),
  runTimelapseEditorBodyWrite: vi.fn(),
  runOrdinaryTimelapseMutation: vi.fn(),
  persisted: undefined as Record<string, unknown> | undefined,
}));

const currentProject = vi.hoisted(() => ({ value: "project-1" }));
vi.mock(
  "@/application/project/currentProjectAuthority",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getCurrentProjectId: () => currentProject.value,
  }),
);
vi.mock("@/db/client", () => ({ db: snippetApiHarness.db }));
vi.mock("@/lib/tauri", () => ({ invoke: snippetApiHarness.invoke }));
vi.mock("@/features/timelapse/bodyWriteMode", () => ({
  runOrdinaryTimelapseBodyReplacement:
    snippetApiHarness.runOrdinaryTimelapseBodyReplacement,
  runTimelapseBodyWrite: snippetApiHarness.runTimelapseBodyWrite,
  runTimelapseEditorBodyWrite: snippetApiHarness.runTimelapseEditorBodyWrite,
  runOrdinaryTimelapseMutation: snippetApiHarness.runOrdinaryTimelapseMutation,
}));

import { createCanonicalWriteContext } from "@/features/native-writes/writeContext";
import { createSnippet, updateSnippet } from "./api";

function createQueryCapture() {
  const queries: { sql: string; params: unknown[]; method: string }[] = [];
  const db = drizzle<typeof schema>(
    async (sql, params, method) => {
      queries.push({ sql, params, method });
      return { rows: [] };
    },
    { schema },
  );
  return { db, queries };
}

describe("createSnippet", () => {
  const data = {
    id: "snippet-1",
    projectId: "project-1",
    title: "メモ",
    content: "内容",
  };
  const receipt = {
    changeEventUid: "event-1",
    maintenanceTransactionId: "transaction-1",
    undoJournalId: "journal-1",
  };
  const readError = new Error("read failed");

  beforeEach(() => {
    vi.clearAllMocks();
    currentProject.value = data.projectId;
    const db = drizzle<typeof schema>(
      async () => {
        throw readError;
      },
      { schema },
    );
    snippetApiHarness.db.select.mockImplementation(() => db.select());
    snippetApiHarness.invoke.mockResolvedValue({
      entityId: data.id,
      version: 1,
      ...receipt,
    });
    snippetApiHarness.runOrdinaryTimelapseBodyReplacement.mockImplementation(
      async (_, { commit, project }) => project(await commit()),
    );
  });

  it("手動の作成で、確定の後に行を読めなくても、作成は成功として返る", async () => {
    const created = await createSnippet(data);
    expect(created).toEqual({
      id: data.id,
      projectId: data.projectId,
      title: data.title,
      readBack: "unavailable",
    });
    expect(created.__writeReceipt).toEqual(receipt);
    expect(Object.keys(created)).not.toContain("__writeReceipt");
  });

  it("題を省いた作成で、確定の後に行を読めなければ、題の欄を含めずに成功として返る", async () => {
    const { id, projectId, content } = data;
    const created = await createSnippet({ id, projectId, content });
    expect(created).toStrictEqual({ id, projectId, readBack: "unavailable" });
    expect(created.__writeReceipt).toEqual(receipt);
  });

  it("手動の作成で、確定の後に行が無ければ、作成は失敗として返る", async () => {
    const { db } = createQueryCapture();
    snippetApiHarness.db.select.mockImplementation(() => db.select());
    await expect(createSnippet(data)).rejects.toThrow(
      "Snippet snippet-1 was not created",
    );
  });

  it("取り込みの作成は、確定の後に行を読めなければ失敗として返る", async () => {
    await expect(
      createSnippet(data, {
        writeContext: createCanonicalWriteContext("import"),
      }),
    ).rejects.toMatchObject({ cause: readError });
  });

  it("作成の確定後に作品が変わっていたら、行を読めなければ失敗として返る", async () => {
    const select = snippetApiHarness.db.select.getMockImplementation()!;
    snippetApiHarness.db.select.mockImplementationOnce(() => {
      currentProject.value = "project-2";
      return select();
    });
    await expect(createSnippet(data)).rejects.toMatchObject({
      cause: readError,
    });
  });

  it("作成の書込みが失敗したら、作成は失敗として返る", async () => {
    const error = new Error("write failed");
    snippetApiHarness.invoke.mockRejectedValueOnce(error);
    await expect(createSnippet(data)).rejects.toBe(error);
    expect(snippetApiHarness.db.select).not.toHaveBeenCalled();
  });

  it("読み直しの失敗を失敗として返す指定の時は、確定の後に行を読めなければ失敗として返る", async () => {
    await expect(
      createSnippet(data, { strictReadBack: true }),
    ).rejects.toMatchObject({ cause: readError });
  });
});

describe("snippet API query generation", () => {
  it("lists all snippets", async () => {
    const { db, queries } = createQueryCapture();
    await db.select().from(snippets);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("snippets");
  });

  it("lists snippets filtered by scene_id", async () => {
    const { db, queries } = createQueryCapture();
    await db
      .select()
      .from(snippets)
      .where(eq(snippets.sceneId, "scene-uuid-1"));
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("snippets");
    expect(queries[0].sql).toContain("scene_id");
  });

  it("creates a snippet with required fields", async () => {
    const { db, queries } = createQueryCapture();
    await db
      .insert(snippets)
      .values({
        id: "snippet-1",
        projectId: "project-1",
        title: "伏線メモ",
        content: "第3章で回収する伏線の詳細。",
        tagsCache: '["伏線","第3章"]',
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      })
      .returning();
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("insert");
    expect(queries[0].params).toContain("伏線メモ");
  });

  it("creates a snippet with optional scene_id and sourceChatMessageId", async () => {
    const { db, queries } = createQueryCapture();
    await db
      .insert(snippets)
      .values({
        id: "snippet-2",
        projectId: "project-1",
        title: "シーン固有メモ",
        content: "このシーンの雰囲気について。",
        tagsCache: '["雰囲気"]',
        sceneId: "scene-uuid-2",
        sourceChatMessageId: "chat-msg-002",
        createdAt: "2025-01-01T00:00:00Z",
        updatedAt: "2025-01-01T00:00:00Z",
      })
      .returning();
    expect(queries[0].params).toContain("scene-uuid-2");
    expect(queries[0].params).toContain("chat-msg-002");
  });

  it("updates a snippet", async () => {
    const { db, queries } = createQueryCapture();
    await db
      .update(snippets)
      .set({ title: "更新されたタイトル", content: "更新された内容" })
      .where(eq(snippets.id, "snippet-1"))
      .returning();
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("update");
    expect(queries[0].params).toContain("更新されたタイトル");
  });

  it("deletes a snippet by id", async () => {
    const { db, queries } = createQueryCapture();
    await db.delete(snippets).where(eq(snippets.id, "snippet-1"));
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain("delete");
    expect(queries[0].sql).toContain("snippets");
  });
});

function configureSnippetUpdateHarness(): void {
  snippetApiHarness.persisted = {
    id: "snippet-1",
    projectId: "project-1",
    title: "元のタイトル",
    content: "元の内容",
    tagsCache: null,
    contentSource: null,
    sceneId: null,
    sourceChatMessageId: null,
    usageCount: 0,
    version: 4,
    createdAt: "2025-01-01T00:00:00Z",
    updatedAt: "2025-01-01T00:00:00Z",
  };
  snippetApiHarness.db.select.mockImplementation(() => ({
    from: () => ({
      where: async () =>
        snippetApiHarness.persisted ? [snippetApiHarness.persisted] : [],
    }),
  }));
  snippetApiHarness.invoke.mockImplementation(
    async (_command: string, request: { payload: Record<string, unknown> }) => {
      const payload = request.payload;
      const current = snippetApiHarness.persisted;
      if (!current) throw new Error("missing snippet fixture");
      const version = Number(payload.baseVersion) + 1;
      snippetApiHarness.persisted = {
        ...current,
        ...(typeof payload.title === "string" ? { title: payload.title } : {}),
        ...(typeof payload.content === "string"
          ? { content: payload.content }
          : {}),
        version,
      };
      return {
        entityId: payload.snippetId,
        version,
        changeEventUid: "snippet-change-event-1",
        maintenanceTransactionId: "snippet-maintenance-transaction-1",
        undoJournalId: "snippet-undo-journal-1",
      };
    },
  );
  snippetApiHarness.runOrdinaryTimelapseBodyReplacement.mockImplementation(
    async (
      _input: unknown,
      callbacks: {
        commit: () => Promise<unknown>;
        project: (committed: unknown) => Promise<unknown>;
      },
    ) => callbacks.project(await callbacks.commit()),
  );
  snippetApiHarness.runTimelapseBodyWrite.mockImplementation(
    async (
      _input: unknown,
      callbacks: {
        commit: (coverage: unknown) => Promise<unknown>;
        project: (committed: unknown) => Promise<unknown>;
      },
    ) => callbacks.project(await callbacks.commit(undefined)),
  );
  snippetApiHarness.runTimelapseEditorBodyWrite.mockImplementation(
    async (
      _input: unknown,
      callbacks: {
        commit: () => Promise<unknown>;
        project: (committed: unknown) => Promise<unknown>;
      },
    ) => callbacks.project(await callbacks.commit()),
  );
  snippetApiHarness.runOrdinaryTimelapseMutation.mockImplementation(
    async (_projectId: string, operation: () => Promise<unknown>) =>
      operation(),
  );
}

describe("snippet update timelapse admission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configureSnippetUpdateHarness();
  });

  it("forwards a preexisting-draft permit for body-content updates", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { content: "本文の更新" },
      { baseVersion: 4, preexistingDraft: true },
    );

    expect(
      snippetApiHarness.runOrdinaryTimelapseBodyReplacement,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        preexistingDraft: true,
      }),
      expect.any(Object),
    );
  });

  it("forwards a preexisting-draft permit for title-only mutations", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { title: "タイトルの更新" },
      { baseVersion: 4, preexistingDraft: true },
    );

    expect(snippetApiHarness.runOrdinaryTimelapseMutation).toHaveBeenCalledWith(
      "project-1",
      expect.any(Function),
      { preexistingDraft: true, didCommit: expect.any(Function) },
    );
  });

  it("does not add a permit when body-content updates are ordinary saves", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { content: "通常の本文更新" },
      { baseVersion: 4 },
    );

    const [input] =
      snippetApiHarness.runOrdinaryTimelapseBodyReplacement.mock.calls[0];
    expect(input).not.toHaveProperty("preexistingDraft");
  });

  it("does not add a permit when title-only mutations are ordinary saves", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { title: "通常のタイトル更新" },
      { baseVersion: 4 },
    );

    expect(snippetApiHarness.runOrdinaryTimelapseMutation).toHaveBeenCalledWith(
      "project-1",
      expect.any(Function),
      { didCommit: expect.any(Function) },
    );
  });
});

describe("snippet update の自分の autosave（EAR-12）", () => {
  const capture = { commit: vi.fn(), release: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    configureSnippetUpdateHarness();
  });

  it("ownSaveCapture と content があれば replacement fence でなく editor の hold を使う", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { content: "本文の更新" },
      { baseVersion: 4, ownSaveCapture: capture },
    );

    expect(
      snippetApiHarness.runOrdinaryTimelapseBodyReplacement,
    ).not.toHaveBeenCalled();
    expect(snippetApiHarness.runTimelapseBodyWrite).not.toHaveBeenCalled();
    expect(snippetApiHarness.runTimelapseEditorBodyWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        documentIdentity: {
          projectId: "project-1",
          domain: "snippet",
          entityType: "snippet",
          entityId: "snippet-1",
        },
        capture,
      }),
      expect.any(Object),
    );
  });

  it("timelapseDocument があっても ownSaveCapture を優先する", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { content: "本文の更新" },
      {
        baseVersion: 4,
        ownSaveCapture: capture,
        timelapseDocument: {} as never,
      },
    );

    expect(snippetApiHarness.runTimelapseBodyWrite).not.toHaveBeenCalled();
    expect(snippetApiHarness.runTimelapseEditorBodyWrite).toHaveBeenCalledTimes(
      1,
    );
  });

  it("ownSaveCapture が無ければ従来の fence のまま（外部の書き換えの既定）", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { content: "本文の更新" },
      { baseVersion: 4 },
    );

    expect(
      snippetApiHarness.runTimelapseEditorBodyWrite,
    ).not.toHaveBeenCalled();
    expect(
      snippetApiHarness.runOrdinaryTimelapseBodyReplacement,
    ).toHaveBeenCalledTimes(1);
  });

  it("title だけの更新は ownSaveCapture があっても hold を使わない", async () => {
    await updateSnippet(
      "project-1",
      "snippet-1",
      { title: "タイトルの更新" },
      { baseVersion: 4, ownSaveCapture: capture },
    );

    expect(
      snippetApiHarness.runTimelapseEditorBodyWrite,
    ).not.toHaveBeenCalled();
    expect(
      snippetApiHarness.runOrdinaryTimelapseMutation,
    ).toHaveBeenCalledTimes(1);
  });
});
