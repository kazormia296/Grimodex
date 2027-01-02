import { describe, expect, it, vi } from "vitest";

import {
  CoreProjectRequiredError,
  type CoreNativeReads,
  type CoreReadContext,
  type CoreReadDbClient,
  type CoreTreeState,
} from "../../mastraRead/ports.js";
import { checkReadSql } from "../../mastraRead/sql.js";
import { MAIN_READ_TABLE_SET } from "../../mastraRead/tables.js";
import { createCoreReadDb } from "./readDb.js";
import { CORE_READ_TOOL_NAMES, createReadExecutors } from "./readExecutors.js";
import { createDbSceneBodyReader } from "./sceneBody.js";

interface Captured {
  readonly sql: string;
  readonly params: unknown[];
  readonly method: string;
}

/**
 * A statement client that records what it is given and answers by the table the
 * statement reads. Rows are positional, in the order of the select's columns.
 */
function scriptedClient(answers: Record<string, unknown[][]> = {}): {
  client: CoreReadDbClient;
  captured: Captured[];
} {
  const captured: Captured[] = [];
  const client: CoreReadDbClient = async (sql, params, method) => {
    captured.push({ sql, params, method });
    const table = /from "([a-z_]+)"/u.exec(sql)?.[1] ?? "";
    if (
      table === "foreshadows" &&
      sql.includes('left join "foreshadow_setups"')
    ) {
      return {
        rows: (answers[table] ?? []).map(([id]) => [
          id,
          null,
          null,
          null,
          null,
          null,
        ]),
      };
    }
    return { rows: answers[table] ?? [] };
  };
  return { client, captured };
}

function makeCtx(
  opts: {
    tree?: () => Partial<CoreTreeState>;
    answers?: Record<string, unknown[][]>;
    fts?: CoreNativeReads["fts"];
    foreshadowOpen?: CoreNativeReads["foreshadowOpen"];
    readSceneBody?: (id: string) => Promise<string>;
    readSceneBodies?: (ids: readonly string[]) => Promise<Map<string, string>>;
  } = {},
) {
  const { client, captured } = scriptedClient(opts.answers);
  const getDb = vi.fn(() => createCoreReadDb(client));
  const getTreeState = vi.fn(
    () =>
      ({
        projectId: "p1",
        nodes: [],
        activeSceneId: null,
        ...(opts.tree?.() ?? {}),
      }) as CoreTreeState,
  );
  const readSceneBody = vi.fn(opts.readSceneBody ?? (async () => ""));
  const readSceneBodies = vi.fn(
    opts.readSceneBodies ?? (async () => new Map<string, string>()),
  );
  const countTokens = vi.fn((text: string) => text.length);
  const fts = vi.fn(opts.fts ?? (async () => []));
  const foreshadowOpen = vi.fn(
    opts.foreshadowOpen ?? (async () => ({ foreshadows: [], setups: [] })),
  );
  const ctx: CoreReadContext = {
    getDb,
    getTreeState,
    body: { barrier: "none", readSceneBody, readSceneBodies },
    native: {
      fts,
      foreshadowOpen,
      foreshadowListWithLabels: async () => ({ foreshadows: [], setups: [] }),
    },
    countTokens,
  };
  return {
    ctx,
    captured,
    fts,
    foreshadowOpen,
    getDb,
    getTreeState,
    readSceneBody,
    readSceneBodies,
    countTokens,
  };
}

/**
 * The timeline neighbors read `tree_nodes` twice: the target first, then the
 * candidates. `scriptedClient` answers by table, so this one answers by the
 * order of the statements. Rows are positional, in the order of each select:
 * the target is id, projectId, storyTimeOrder, storyTimeLabel, nodeType,
 * contextMode; a candidate is id, title, synopsis, storyTimeOrder, storyTimeLabel.
 */
function timelineCtx(target: unknown[][], candidates: unknown[][]) {
  const captured: Captured[] = [];
  const client: CoreReadDbClient = async (sql, params, method) => {
    captured.push({ sql, params, method });
    return { rows: captured.length === 1 ? target : candidates };
  };
  const { ctx } = makeCtx();
  return {
    captured,
    ctx: { ...ctx, getDb: () => createCoreReadDb(client) },
  };
}

const timelineCandidates = [
  ["n-prev", "前の場面", "", "a0", "第二年の冬"],
  ["n-scene", "対象の場面", "", "a1", "第三年の春"],
  ["n-next", "次の場面", "", "a2", "第四年の夏"],
];

describe("createReadExecutors", () => {
  it("builds the ten tools of groups B1, B2, B3 and B4, in a frozen table, and reads no port", () => {
    const { ctx, getDb, getTreeState, countTokens, fts, foreshadowOpen } =
      makeCtx();
    const executors = createReadExecutors(ctx);
    expect(Object.keys(executors).sort()).toEqual(
      [...CORE_READ_TOOL_NAMES].sort(),
    );
    expect(CORE_READ_TOOL_NAMES).toHaveLength(10);
    expect(Object.isFrozen(executors)).toBe(true);
    expect(fts).not.toHaveBeenCalled();
    expect(foreshadowOpen).not.toHaveBeenCalled();
    expect(getDb).not.toHaveBeenCalled();
    expect(getTreeState).not.toHaveBeenCalled();
    expect(countTokens).not.toHaveBeenCalled();
  });

  it.each(CORE_READ_TOOL_NAMES)(
    "%s: with no project it throws CoreProjectRequiredError before it reads anything",
    async (tool) => {
      for (const projectId of ["", "   ", undefined, null]) {
        const {
          ctx,
          captured,
          fts,
          foreshadowOpen,
          getDb,
          readSceneBody,
          readSceneBodies,
        } = makeCtx({
          tree: () => ({ projectId: projectId as unknown as string }),
        });
        await expect(
          createReadExecutors(ctx)[tool]({
            id: "x",
            sceneId: "x",
            threadId: "x",
            query: "x",
          }),
        ).rejects.toBeInstanceOf(CoreProjectRequiredError);
        expect(getDb).not.toHaveBeenCalled();
        expect(fts).not.toHaveBeenCalled();
        expect(foreshadowOpen).not.toHaveBeenCalled();
        expect(captured).toEqual([]);
        expect(readSceneBody).not.toHaveBeenCalled();
        expect(readSceneBodies).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    ["get_scene", "id", "No id provided"],
    ["get_scene_timeline_neighbors", "sceneId", "No sceneId provided"],
    ["get_thread_scenes", "threadId", "No threadId provided"],
    ["search_scenes", "query", "0 scenes found"],
    ["search_snippets", "query", "0 snippets found"],
    ["get_foreshadow_detail", "id", "No id provided"],
  ] as const)(
    "%s: an empty %s is answered before the project is looked at",
    async (tool, key, summary) => {
      const { ctx, getTreeState } = makeCtx({
        tree: () => ({ projectId: "" }),
      });
      const result = await createReadExecutors(ctx)[tool]({ [key]: "  " });
      expect(result.summary).toBe(summary);
      expect(result.tokensUsed).toBe(0);
      expect(getTreeState).not.toHaveBeenCalled();
    },
  );

  it("takes the project when a tool runs, not when the executors are made (getter form)", async () => {
    let projectId = "p-first";
    const { ctx, captured } = makeCtx({ tree: () => ({ projectId }) });
    const executors = createReadExecutors(ctx);
    await executors.list_chapters({});
    projectId = "p-second";
    await executors.list_chapters({});
    expect(captured.map((c) => c.params)).toEqual([
      ["p-first", "folder", "scene"],
      ["p-second", "folder", "scene"],
    ]);
  });

  it("スレッドの件数と段階、リンクとは独立した分岐も同じ設定で絞る", async () => {
    const { ctx } = makeCtx({
      answers: {
        plot_threads: [["t1", "Thread", null, "a0"]],
        plot_thread_scene_links: [
          ["t1", "n1", "introduce", "note", "hidden"],
          ["t1", "n2", "develop", "scene", "hidden"],
        ],
      },
    });
    expect(
      (await createReadExecutors(ctx).list_plot_threads({})).content,
    ).toMatchObject([{ sceneCount: 1, phases: ["develop"] }]);
    const branch = makeCtx({
      answers: {
        plot_threads: [["t1", "Thread", null]],
        plot_thread_branches: [
          ["t1", "t2", "note1", "branch", "note", "hidden"],
          ["t1", "t2", "note2", "branch", "note", "suppress"],
        ],
      },
    });
    const result = await createReadExecutors(branch.ctx).get_thread_scenes({
      threadId: "t1",
    });
    expect((result.content as { branches: unknown[] }).branches).toEqual([
      {
        fromThreadId: "t1",
        toThreadId: "t2",
        atNodeId: "note2",
        kind: "branch",
      },
    ]);
  });

  it.each(["visible", "failed", "absent", "none", "HTML"])(
    "場面の三つの道具は本文の項目だけを一括で読み、doc のノートのルビは落とす (%s)",
    async (mode) => {
      const body = (id: string) => {
        if (mode === "HTML") {
          const spans = [id, "hidden", "foreign", "deleted", id]
            .map(
              (key) => `<span data-type='mention' data-id='${key}'>旧名</span>`,
            )
            .join("");
          return `<p>${spans}旅立ち<ruby>港<rt>みなと</rt></ruby></p>`;
        }
        return JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [
                ...(mode === "none"
                  ? []
                  : [id, "hidden", "foreign", "deleted", id].map((key) => ({
                      type: "mention",
                      attrs: { id: key, label: "旧名", kind: "codex" },
                    }))),
                { type: "mention", attrs: { id: "other", kind: "scene" } },
                { type: "text", text: "旅立ち" },
                { type: "ruby", attrs: { base: "港", annotation: "みなと" } },
              ],
            },
          ],
        });
      };
      const visibleCodexNames = vi.fn(async () => {
        if (mode === "failed") throw new Error("unavailable");
        return new Map([
          ["v", "紺"],
          ["w", "茜"],
        ]);
      });
      const { ctx } = makeCtx({
        answers: {
          tree_nodes: [
            ["a", "場面", "scene", null],
            ["b", "ノート", "note", "mentioned"],
          ],
          plot_threads: [["t", "航路", null]],
          plot_thread_scene_links: [
            ["a", "develop", null, "a0"],
            ["b", "develop", null, "a1"],
          ],
        },
        readSceneBody: async () => body("v"),
        readSceneBodies: async () =>
          new Map([
            ["a", body("v")],
            ["b", body("w")],
          ]),
      });
      const port = mode === "absent" ? undefined : visibleCodexNames;
      const tools = createReadExecutors({ ...ctx, visibleCodexNames: port });
      const named = mode === "visible" || mode === "HTML";
      const scene = `${named ? "@紺@紺" : ""}旅立ち港`;
      const note = `${named ? "@茜@茜" : ""}旅立ち`;
      const ids = ["v", "hidden", "foreign", "deleted"];
      const checkReads = (expected: string[]) => {
        if (mode === "none" || !port) {
          expect(visibleCodexNames).not.toHaveBeenCalled();
        } else {
          expect.soft(port).toHaveBeenCalledExactlyOnceWith("p1", expected);
        }
        visibleCodexNames.mockClear();
      };
      expect.soft((await tools.get_scene({ id: "a" })).content).toEqual({
        id: "a",
        title: "場面",
        content: `${scene}\n`,
      });
      checkReads(ids);
      expect
        .soft((await tools.get_thread_scenes({ threadId: "t" })).content)
        .toMatchObject({
          scenes: [
            { excerpt: `${scene}\n` },
            { excerpt: `${note}${mode === "HTML" ? "港" : ""}\n` },
          ],
        });
      checkReads([...ids, "w"]);
      const search = makeCtx({
        fts: async () => ["b", "a"].map((id) => ({ id, sourceType: "scene" })),
        answers: {
          tree_nodes: [
            ["a", "甲", body("v")],
            ["b", "乙", body("w")],
          ],
        },
      });
      const result = await createReadExecutors({
        ...search.ctx,
        visibleCodexNames: port,
      }).search_scenes({ query: "旅立ち" });
      expect(result.content).toEqual([
        { id: "b", title: "乙", excerpt: `${note}港` },
        { id: "a", title: "甲", excerpt: scene },
      ]);
      checkReads(["w", "hidden", "foreign", "deleted", "v"]);
    },
  );

  it("get_thread_scenes は AI に見せる節点だけ本文と題を読む", async () => {
    const ruby = (base: string) =>
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "ruby", attrs: { base, annotation: "よみ" } }],
          },
        ],
      });
    const { ctx, readSceneBodies } = makeCtx({
      readSceneBodies: async () =>
        new Map([
          ["n1", ruby("秘密の親文字")],
          ["n2", ruby("ノートの親文字")],
          ["n3", ruby("東京")],
        ]),
      answers: {
        plot_threads: [["t1", "Thread", null]],
        plot_thread_scene_links: [
          ["n1", "develop", null, "a0"],
          ["n2", "develop", null, "a1"],
          ["n3", "develop", null, "a2"],
        ],
        tree_nodes: [
          ["n1", "非公開", "note", "hidden"],
          ["n2", "手動", "note", "suppress"],
          ["n3", "場面", "scene", null],
        ],
      },
    });
    const result = await createReadExecutors(ctx).get_thread_scenes({
      threadId: "t1",
    });
    expect(readSceneBodies).toHaveBeenCalledWith(["n2", "n3"]);
    expect(JSON.stringify(result)).not.toMatch(/秘密の親文字|よみ/u);
    expect(result.content).toMatchObject({
      sceneCount: 2,
      scenes: [
        { title: "手動", excerpt: "\n" },
        { title: "場面", excerpt: "東京\n" },
      ],
    });
  });

  it("get_scene_timeline_neighbors は AI に見せない節点を対象にすると見つからない応答を返す", async () => {
    const { ctx, captured } = timelineCtx(
      [["n-note", "p1", "a1", "第三年の春", "note", "hidden"]],
      timelineCandidates,
    );
    const result = await createReadExecutors(ctx).get_scene_timeline_neighbors({
      sceneId: "n-note",
    });
    expect(result).toEqual({
      name: "get_scene_timeline_neighbors",
      content: { previous: [], next: [], currentSceneStoryTimeLabel: null },
      summary: "Scene not found",
      tokensUsed: 0,
    });
    expect(captured).toHaveLength(1);
  });

  it("get_scene_timeline_neighbors は場面を対象にすると AI に見せる近傍を返す", async () => {
    const { ctx } = timelineCtx(
      [["n-scene", "p1", "a1", "第三年の春", "scene", "mentioned"]],
      timelineCandidates,
    );
    const result = await createReadExecutors(ctx).get_scene_timeline_neighbors({
      sceneId: "n-scene",
    });
    expect(result.content).toEqual({
      currentSceneStoryTimeLabel: "第三年の春",
      previous: [
        {
          id: "n-prev",
          title: "前の場面",
          storyTimeLabel: "第二年の冬",
          synopsis: "",
        },
      ],
      next: [
        {
          id: "n-next",
          title: "次の場面",
          storyTimeLabel: "第四年の夏",
          synopsis: "",
        },
      ],
    });
    expect(result.summary).toBe("previous: 1, next: 1");
  });

  it("get_scene_timeline_neighbors は AI に見せるノートを対象にすると時期の表示を返す", async () => {
    const { ctx } = timelineCtx(
      [["n-note", "p1", "a1", "第三年の春", "note", "mentioned"]],
      timelineCandidates,
    );
    const result = await createReadExecutors(ctx).get_scene_timeline_neighbors({
      sceneId: "n-note",
    });
    expect(result.content).toMatchObject({
      currentSceneStoryTimeLabel: "第三年の春",
    });
  });

  it("takes the project once per call and uses it for every statement of get_thread_scenes", async () => {
    let calls = 0;
    const { ctx, captured, getTreeState } = makeCtx({
      tree: () => ({ projectId: `p-${++calls}` }),
      answers: {
        plot_threads: [["t1", "Thread", "desc"]],
        plot_thread_scene_links: [["n1", "develop", "note", "a0"]],
        tree_nodes: [["n1", "Scene 1"]],
        plot_thread_branches: [],
      },
    });
    const result = await createReadExecutors(ctx).get_thread_scenes({
      threadId: "t1",
    });
    expect(getTreeState).toHaveBeenCalledTimes(1);
    expect(result.summary).toBe("Thread 'Thread': 1/1 scene(s)");
    const projectParams = captured
      .flatMap((c) => c.params)
      .filter((p) => typeof p === "string" && p.startsWith("p-"));
    expect(new Set(projectParams)).toEqual(new Set(["p-1"]));
  });

  it("get_thread_scenes: a failed body batch is not swallowed by the core (the legacy port does that), and an unknown phase is normalized", async () => {
    const answers = {
      plot_threads: [["t1", "Thread", null]],
      plot_thread_scene_links: [["n1", "not-a-phase", null, "a0"]],
      tree_nodes: [["n1", "Scene 1"]],
    };
    const failing = makeCtx({
      answers,
      readSceneBodies: async () => {
        throw new Error("body store down");
      },
    });
    await expect(
      createReadExecutors(failing.ctx).get_thread_scenes({ threadId: "t1" }),
    ).rejects.toThrow("body store down");
    expect(failing.readSceneBodies).toHaveBeenCalledWith(["n1"]);

    // A port that already turned its failure into an empty map (the legacy port)
    // gives empty excerpts, and the unknown phase is normalized.
    const swallowed = makeCtx({
      answers,
      readSceneBodies: async () => new Map<string, string>(),
    });
    const result = await createReadExecutors(swallowed.ctx).get_thread_scenes({
      threadId: "t1",
    });
    expect(result.content).toMatchObject({
      sceneCount: 1,
      scenes: [
        { id: "n1", title: "Scene 1", phaseType: "develop", excerpt: "" },
      ],
    });
  });

  describe("archived scenes (DR-MP4-36)", () => {
    // The scripted client does not evaluate SQL: these fix what is asked (the join and the
    // condition, in the statement the tool sends). What the rows then are is fixed on a real
    // SQLite by the golden (`toolExecutors.legacyGolden.test.ts`, `readCore.mainAdapter.test.ts`)
    // and on the real addon (`mastraReadParity.pipeline.spec.ts`).
    const archivedOf = (table: string) =>
      new RegExp(
        `left join "tree_nodes" on "${table}"\\."[a-z_]+" = "tree_nodes"\\."id"[^]*"tree_nodes"\\."archived_at" is null`,
        "u",
      );

    it("list_plot_threads: the links that give sceneCount and phases leave out the archived scenes", async () => {
      const { ctx, captured } = makeCtx({
        answers: {
          plot_threads: [["t1", "Thread", "d", "a0"]],
          plot_thread_scene_links: [["t1", "n1", "develop"]],
        },
      });
      const result = await createReadExecutors(ctx).list_plot_threads({});
      expect(result.content).toEqual([
        {
          id: "t1",
          name: "Thread",
          description: "d",
          sceneCount: 1,
          phases: ["develop"],
        },
      ]);
      const links = captured.find((c) =>
        c.sql.includes('from "plot_thread_scene_links"'),
      )!;
      expect(links.sql).toMatch(archivedOf("plot_thread_scene_links"));
      // A link whose node has no row stays (left join, like get_thread_scenes).
      expect(links.sql).not.toMatch(/inner join/u);
      expect(links.params).toEqual(["t1"]);
    });

    it("get_thread_scenes: the branches leave out the ones at an archived scene, and the other statements are as before", async () => {
      const { ctx, captured } = makeCtx({
        answers: {
          plot_threads: [["t1", "Thread", null]],
          plot_thread_branches: [
            ["t1", "t2", "n1", "branch"],
            ["t3", "t4", "n1", "merge"],
          ],
        },
      });
      const result = await createReadExecutors(ctx).get_thread_scenes({
        threadId: "t1",
      });
      // Only the branch of this thread is kept (the filter by thread is in the tool).
      expect((result.content as { branches: unknown[] }).branches).toEqual([
        {
          fromThreadId: "t1",
          toThreadId: "t2",
          atNodeId: "n1",
          kind: "branch",
        },
      ]);
      const branches = captured.find((c) =>
        c.sql.includes('from "plot_thread_branches"'),
      )!;
      expect(branches.sql).toMatch(archivedOf("plot_thread_branches"));
      expect(branches.sql).not.toMatch(/inner join/u);
      expect(branches.params).toEqual(["p1"]);
      const links = captured.find((c) =>
        c.sql.includes('from "plot_thread_scene_links"'),
      )!;
      expect(links.sql).toMatch(archivedOf("plot_thread_scene_links"));
    });

    it("get_foreshadow_detail: the payoff scene is asked for by id with the archived condition; no row there means payoffScene null", async () => {
      const { ctx, captured } = makeCtx({
        answers: {
          // A foreshadow (every column, in the schema's order) whose payoff scene is "n1".
          foreshadows: [
            [
              "f1",
              "p1",
              "F",
              null,
              null,
              "n1",
              null,
              null,
              0,
              0,
              1,
              null,
              null,
              0,
              null,
              0,
              0,
            ],
          ],
          // The statement leaves the archived scene out, so there is no row for it.
          tree_nodes: [],
        },
      });
      const result = await createReadExecutors(ctx).get_foreshadow_detail({
        id: "f1",
      });
      expect(
        (result.content as { payoffScene: unknown }).payoffScene,
      ).toBeNull();
      expect(result.summary).toBe("F: 0 setup(s), payoff unset");
      const payoff = captured.find((c) => c.sql.includes('from "tree_nodes"'))!;
      expect(payoff.sql).toMatch(
        /"tree_nodes"\."id" = \? and "tree_nodes"\."archived_at" is null/u,
      );
      expect(payoff.sql).not.toMatch(/join/u);
      expect(payoff.params).toEqual(["n1"]);
    });
  });

  it("get_scene: reads the body through the body port, after the node is checked", async () => {
    const { ctx, readSceneBody } = makeCtx({
      answers: { tree_nodes: [["n1", "Scene 1", "scene"]] },
      readSceneBody: async () =>
        JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
          ],
        }),
    });
    const result = await createReadExecutors(ctx).get_scene({ id: " n1 " });
    expect(readSceneBody).toHaveBeenCalledWith("n1");
    expect(result.content).toEqual({
      id: "n1",
      title: "Scene 1",
      content: "Hello\n",
    });
    expect(result.summary).toBe("Scene 'Scene 1' (6 chars)");
  });

  it("reads the durable scene body and its source version in one project-scoped statement", async () => {
    const doc = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    const { ctx, readSceneBody, captured } = makeCtx({
      answers: { tree_nodes: [["n1", "Scene 1", "scene", doc, 23]] },
    });
    const result = await createReadExecutors(ctx).get_scene({ id: "n1" }, true);
    expect(result.content).toEqual({
      id: "n1",
      title: "Scene 1",
      content: "Hello\n",
    });
    expect(result.sourceBasis).toEqual([
      { sourceKind: "tree_node", sourceId: "n1", version: "23" },
    ]);
    expect(readSceneBody).not.toHaveBeenCalled();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.params).toEqual(["n1", "p1", "scene"]);
    expect(captured[0]!.sql).toContain('"tree_nodes"."archived_at" is null');
  });

  it.each([false, true])(
    "版を読めない本文の口は従来の読みを使う（method あり: %s）",
    async (hasMethod) => {
      const { ctx, readSceneBody } = makeCtx({
        answers: { tree_nodes: [["n1", "Scene 1", "scene"]] },
      });
      const result = await createReadExecutors({
        ...ctx,
        body: {
          ...ctx.body,
          barrier: "pending-writes-awaited",
          ...(hasMethod && { readSceneWithVersion: async () => undefined }),
        },
      }).get_scene({ id: "n1" }, true);
      expect(readSceneBody).toHaveBeenCalledWith("n1");
      expect(result).not.toHaveProperty("sourceBasis");
    },
  );

  it("get_scene: an archived or non-scene node is not found and its body is not read", async () => {
    const { ctx, readSceneBody } = makeCtx({
      answers: { tree_nodes: [["n1", "Folder", "folder"]] },
    });
    const result = await createReadExecutors(ctx).get_scene({ id: "n1" });
    expect(result.summary).toBe("Scene not found");
    expect(readSceneBody).not.toHaveBeenCalled();
  });

  it("every statement of every tool passes main's checker and is a plain select", async () => {
    const all: Captured[] = [];
    for (const tool of CORE_READ_TOOL_NAMES) {
      const { ctx, captured } = makeCtx({
        answers: {
          tree_nodes: [
            ["n1", "n0", "scene", "T", "outline", "a0", "syn", "k1", "L"],
          ],
          plot_threads: [["t1", "Thread", "d", "a0"]],
          plot_thread_scene_links: [["n1", "develop", "", "a0"]],
          // get_foreshadow_detail: a foreshadow (every column, in the schema's order) with a
          // payoff scene, so that its four statements (the foreshadow, its setups joined to
          // the scenes, the payoff scene, the placements of its setups) are all sent.
          foreshadows: [
            [
              "n1",
              "p1",
              "F",
              null,
              null,
              "n1",
              null,
              null,
              0,
              0,
              1,
              null,
              null,
              0,
              null,
              0,
              0,
            ],
          ],
          foreshadow_setups: [
            ["n1", "designated_existing", null, null, "human", null, 0, "T"],
          ],
        },
      });
      await createReadExecutors(ctx)[tool]({
        id: "n1",
        sceneId: "n1",
        threadId: "t1",
        type: "character",
        // 3 字未満の語：search 2 本は fts を呼ばず LIKE-OR の文を出す。
        query: "魔法",
      });
      all.push(...captured);
    }
    expect(all.length).toBeGreaterThan(CORE_READ_TOOL_NAMES.length);
    for (const { sql, method } of all) {
      expect(method, sql).toBe("all");
      expect(checkReadSql(sql, MAIN_READ_TABLE_SET), sql).toMatchObject({
        ok: true,
      });
    }
    const tables = new Set(
      all.flatMap(({ sql }) =>
        [...sql.matchAll(/(?:from|join) "([a-z_]+)"/gu)].map((m) => m[1]!),
      ),
    );
    expect([...tables].sort()).toEqual([
      "foreshadow_setups",
      "foreshadows",
      "plot_thread_branches",
      "plot_thread_scene_links",
      "plot_threads",
      "snippets",
      "tree_nodes",
    ]);
  });
});

describe("createDbSceneBodyReader", () => {
  it("states that it has no barrier", () => {
    const reader = createDbSceneBodyReader(() =>
      createCoreReadDb(scriptedClient().client),
    );
    expect(reader.barrier).toBe("none");
  });

  it("reads one body, and gives an empty string for an id with no row", async () => {
    const { client, captured } = scriptedClient({ tree_nodes: [["BODY"]] });
    const reader = createDbSceneBodyReader(() => createCoreReadDb(client));
    await expect(reader.readSceneBody("n1")).resolves.toBe("BODY");
    expect(captured[0]!.params).toEqual(["n1"]);
    const none = createDbSceneBodyReader(() =>
      createCoreReadDb(scriptedClient().client),
    );
    await expect(none.readSceneBody("n2")).resolves.toBe("");
  });

  it("reads many bodies in statements of at most 500 ids, and leaves out an id with no row", async () => {
    const { client, captured } = scriptedClient({
      tree_nodes: [
        ["a", "A"],
        ["b", null],
      ],
    });
    const reader = createDbSceneBodyReader(() => createCoreReadDb(client));
    const ids = Array.from({ length: 1001 }, (_, i) => `n${i}`);
    const map = await reader.readSceneBodies(ids);
    expect(captured.map((c) => c.params.length)).toEqual([500, 500, 1]);
    expect(map.get("a")).toBe("A");
    expect(map.get("b")).toBe("");
    expect(map.has("n0")).toBe(false);
    const empty = await reader.readSceneBodies([]);
    expect(empty.size).toBe(0);
    expect(captured).toHaveLength(3);
  });
});
