import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  importChatSessionsBatch,
  importCodexEntries,
  importSnippets,
  importTree,
  importMemoNote,
  importProjectMetadata,
} from "./importApi";
import {
  captureImportDestination,
  type ImportDestination,
} from "./importDestination";
import source from "./importApi.ts?raw";

const h = vi.hoisted(() => ({
  type: vi.fn(),
  tag: vi.fn(),
  definition: vi.fn(),
  entry: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  tags: vi.fn(),
  value: vi.fn(),
  updateNode: vi.fn(),
  snippet: vi.fn(),
  node: vi.fn(),
  values: vi.fn(),
  entities: vi.fn(),
  scenes: vi.fn(),
  icon: vi.fn(),
  metadata: vi.fn(),
  roots: vi.fn(),
}));
vi.mock("@/features/project/projectStore", async () => ({
  ...(await import("@/application/project/currentProjectAuthority")),
  getCurrentProjectLanguage: () => "en",
  useProjectStore: {
    getState: () => ({ projects: [{ id: "A", title: "作品A" }] }),
  },
}));
vi.mock("@/features/project/api", () => ({ updateProject: h.metadata }));
vi.mock("@/features/codex/api", () => ({
  createCodexEntry: h.entry,
  updateCodexEntry: h.update,
  deleteCodexEntry: h.remove,
}));
vi.mock("@/features/codex/iconUtils", () => ({
  resizeAndConvertToWebP: h.icon,
}));
vi.mock("@/features/codex/typeApi", () => ({
  ensureBuiltinTypes: vi.fn(),
  listCodexTypes: async () => [],
  createCodexType: h.type,
}));
vi.mock("@/features/codex/tagApi", () => ({
  listCodexTags: async () => [],
  createCodexTag: h.tag,
  setEntryTags: h.tags,
}));
vi.mock("@/features/codex/detailApi", () => ({
  listDefinitionsByType: async () => [],
  createDefinition: h.definition,
  upsertValue: h.value,
}));
vi.mock("@/features/snippets/api", () => ({ createSnippet: h.snippet }));
vi.mock("@/features/tree/api", () => ({
  listNodes: h.roots,
  createNode: h.node,
  updateNode: h.updateNode,
}));
vi.mock("@/db/client", () => ({
  db: { insert: () => ({ values: h.values }) },
}));
vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineEntitiesAtTail: h.entities,
  rebaselineScenesAtTail: h.scenes,
}));

const entry = {
  id: "e1",
  ncId: "nc",
  name: "E",
  type: "character",
  aliases: [],
  summary: "",
  content: "{}",
  contextMode: "mentioned" as const,
  tagsCache: "[]",
};
const snippets = ["s1", "s2"].map((id) => ({
  id,
  ncId: id,
  title: id,
  content: "text",
}));
const switchProject = () => publishCurrentProjectId("B");
let destination: ImportDestination;
const changed = { name: "ImportDestinationChangedError" };
beforeEach(() => {
  vi.resetAllMocks();
  publishCurrentProjectId("A");
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 1 });
  destination = captureImportDestination();
  h.roots.mockResolvedValue([]);
});
afterEach(() => {
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

it("importApi は表示中の作品を読み直さない", () => {
  expect(source).not.toMatch(
    /getCurrentProjectId|getCurrentProjectLanguage|currentProject/,
  );
});

it.each(["type", "tag", "definition"] as const)(
  "%s の途中で切り替わると次を作らない",
  async (kind) => {
    h[kind].mockImplementation(async (data) => {
      switchProject();
      return data;
    });
    const names = ["one", "two"];
    await expect(
      importCodexEntries(
        destination,
        [
          {
            ...entry,
            tagsCache:
              kind === "tag"
                ? JSON.stringify(names.map((name) => ({ name })))
                : "[]",
            fields: { one: "1", two: "2" },
          },
        ],
        undefined,
        kind === "type"
          ? {
              tagTypeMap: new Map(names.map((name) => [name, { mode: "new" }])),
              conflictResolutions: new Map(),
            }
          : undefined,
      ),
    ).rejects.toMatchObject(changed);
    expect(h[kind]).toHaveBeenCalledTimes(1);
    expect(h[kind].mock.calls[0][0].projectId).toBe("A");
    expect(h.entry).not.toHaveBeenCalled();
  },
);

it("サムネイルの変換後に照合する", async () => {
  h.icon.mockImplementation(switchProject);
  await expect(
    importCodexEntries(destination, [
      { ...entry, thumbnail: new Uint8Array([1]) },
    ]),
  ).rejects.toMatchObject(changed);
  expect(h.entry).not.toHaveBeenCalled();
});
it("Codex の本文とタグは A のまま書き、切替後は基準を付け直さない", async () => {
  h.entry.mockImplementationOnce(switchProject);
  await expect(
    importCodexEntries(destination, [entry, { ...entry, id: "e2" }]),
  ).rejects.toMatchObject(changed);
  expect(h.entry).toHaveBeenCalledTimes(1);
  expect(h.update.mock.calls[0][0]).toBe("A");
  expect(h.tags.mock.calls[0][2].projectId).toBe("A");
  expect(h.entities).not.toHaveBeenCalled();
});
it.each(["hidden", "suppress"] as const)(
  "AI への渡し方の設定は、項目の作成と 1 回で書く: %s",
  async (contextMode) => {
    await importCodexEntries(destination, [{ ...entry, contextMode }]);
    expect(h.entry.mock.calls[0][0]).toMatchObject({ contextMode });
    expect(h.update.mock.calls[0][2]).not.toHaveProperty("contextMode");
  },
);
it("最後の Codex 更新が断られた時も A で取り消して止める", async () => {
  h.update.mockImplementationOnce(async () => {
    switchProject();
    throw new Error("denied");
  });
  await expect(importCodexEntries(destination, [entry])).rejects.toMatchObject(
    changed,
  );
  expect(h.remove.mock.calls[0].slice(0, 2)).toEqual(["A", "e1"]);
  expect(h.entities).not.toHaveBeenCalled();
});
it("全部書き終えた後の切替では止めない", async () => {
  h.snippet.mockResolvedValueOnce({}).mockImplementationOnce(switchProject);
  await expect(importSnippets(destination, snippets)).resolves.toEqual({
    imported: 2,
    errors: [],
  });
  expect(h.entities).not.toHaveBeenCalled();
  await expect(importChatSessionsBatch(destination, [])).resolves.toEqual({
    imported: 0,
    errors: [],
    notImported: 0,
  });
});
it.each([
  ["切替で失敗した時は、取り込みの失敗にしない", true],
  ["切替でない失敗は、取り込みの失敗のまま", false],
])("基準の付け直し: %s", async (_name, switched) => {
  h.entities.mockImplementation(async () => {
    if (switched) switchProject();
    throw new Error("baseline");
  });
  const result = importSnippets(destination, snippets);
  if (switched) await expect(result).resolves.toMatchObject({ imported: 2 });
  else await expect(result).rejects.toThrow("baseline");
});
const replaceWorkspace = () =>
  setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 });
it.each(["entry", "update", "tags", "value"] as const)(
  "Codex の %s を書く間に作業場が替わったら、続きも取り消しも書かない",
  async (kind) => {
    h.definition.mockImplementation(async (data) => data);
    h[kind].mockImplementationOnce(async () => {
      replaceWorkspace();
      if (kind === "value") throw new Error("stale");
    });
    await expect(
      importCodexEntries(destination, [
        { ...entry, fields: { one: "1", two: "2" } },
      ]),
    ).rejects.toMatchObject(changed);
    const order = ["entry", "update", "tags", "value"] as const;
    expect(order.map((name) => h[name].mock.calls.length)).toEqual(
      order.map((name) => (order.indexOf(name) <= order.indexOf(kind) ? 1 : 0)),
    );
    expect(h.remove).not.toHaveBeenCalled();
  },
);
it("会話とメモの途中で作業場が替わったら、続きを書かない", async () => {
  h.values.mockImplementationOnce(replaceWorkspace);
  const session = {
    id: "s1",
    title: "s1",
    titleFromFrontmatter: false,
    createdAt: "2026-01-01",
    messages: [{ role: "user" as const, content: "hello" }],
  };
  await expect(
    importChatSessionsBatch(destination, [session]),
  ).rejects.toMatchObject(changed);
  expect(h.values).toHaveBeenCalledTimes(1);
  destination = captureImportDestination();
  h.node.mockImplementationOnce(async () => {
    setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 3 });
    return { id: "memo" };
  });
  await expect(
    importMemoNote(destination, "title", "body"),
  ).rejects.toMatchObject(changed);
  expect(h.updateNode).not.toHaveBeenCalled();
});
it("作品の id が同じでも作業場が替わったら次の書込みも基準の付け直しもしない", async () => {
  h.snippet.mockImplementationOnce(() =>
    setCurrentWorkspaceIdentity({ path: "workspace", openRevision: 2 }),
  );
  await expect(importSnippets(destination, snippets)).rejects.toMatchObject(
    changed,
  );
  expect(h.snippet).toHaveBeenCalledTimes(1);
  expect(h.entities).not.toHaveBeenCalled();
});
it("入れ子の場面で止まり、親も続けず、基準も付け直さない", async () => {
  h.node.mockImplementation(({ id }) => {
    if (id === "s1") switchProject();
  });
  const children = snippets.map(({ id, title }) => ({
    kind: "scene" as const,
    id,
    title,
  }));
  await expect(
    importTree(destination, [
      {
        kind: "folder",
        id: "outer",
        title: "outer",
        children: [{ kind: "folder", id: "inner", title: "inner", children }],
      },
      ...children,
    ]),
  ).rejects.toMatchObject(changed);
  expect(h.node.mock.calls.map(([n]) => n.id)).toEqual([
    "outer",
    "inner",
    "s1",
  ]);
  expect(h.scenes).not.toHaveBeenCalled();
});
it.each([
  [
    "作品情報",
    h.metadata,
    () => importProjectMetadata(destination, { title: "title" }),
  ],
  ["メモ", h.updateNode, () => importMemoNote(destination, "title", "body")],
  ["Codex", h.tags, () => importCodexEntries(destination, [entry])],
] as const)(
  "%s: 最後の書込みと同時に切り替わっても止めない",
  async (_name, last, run) => {
    h.node.mockResolvedValue({ id: "memo" });
    last.mockImplementationOnce(async () => switchProject());
    await run();
    expect(last).toHaveBeenCalledOnce();
  },
);
it("会話の途中で切り替わると次の会話を作らない", async () => {
  h.values.mockImplementationOnce(switchProject);
  await expect(
    importChatSessionsBatch(
      destination,
      snippets.map(({ id, title }) => ({
        id,
        title,
        titleFromFrontmatter: false,
        createdAt: "2026-01-01",
        messages: [{ role: "user", content: "hello" }],
      })),
    ),
  ).rejects.toMatchObject(changed);
  expect(h.values).toHaveBeenCalledTimes(2);
  expect(h.values.mock.calls[0][0].projectId).toBe("A");
  expect(h.values.mock.calls[1][0][0].sessionId).toBe("s1");
});
it("メモの並びを読む間の切替後はメモも作品情報も書かない", async () => {
  h.roots.mockImplementationOnce(async () => {
    switchProject();
    return [];
  });
  await expect(
    importMemoNote(destination, "title", "body"),
  ).rejects.toMatchObject(changed);
  await expect(
    importProjectMetadata(destination, { title: "title" }),
  ).rejects.toMatchObject(changed);
  expect(h.node).not.toHaveBeenCalled();
  expect(h.metadata).not.toHaveBeenCalled();
});
