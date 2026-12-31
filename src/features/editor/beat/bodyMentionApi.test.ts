import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));
vi.mock("@/db/client", () => ({ db: { insert: vi.fn(), delete: vi.fn() } }));
vi.mock("@/db/schema", () => ({
  sceneCodexMentions: {
    sceneId: "sceneId",
    codexEntryId: "codexEntryId",
    source: "source",
    role: "role",
  },
}));
vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col: unknown, val: unknown) => ({ eq: [col, val] })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
  notInArray: vi.fn((col: unknown, vals: unknown) => ({
    notInArray: [col, vals],
  })),
  sql: Object.assign(
    vi.fn((strings: TemplateStringsArray) => ({ sql: strings.raw[0] })),
    {},
  ),
}));
vi.mock("@/features/codex/rustMatcher", () => ({
  findMentionedEntriesAsync: vi.fn(),
}));

import { db } from "@/db/client";
const mockDb = vi.mocked(db);

import { findMentionedEntriesAsync } from "@/features/codex/rustMatcher";
const mockFindMentioned = vi.mocked(findMentionedEntriesAsync);

import { upsertSceneBodyMentions } from "./bodyMentionApi";

interface InsertChain {
  values: ReturnType<typeof vi.fn>;
  onConflictDoUpdate: ReturnType<typeof vi.fn>;
}
interface DeleteChain {
  where: ReturnType<typeof vi.fn>;
}

function mockInsertChain(): InsertChain {
  const chain: InsertChain = {
    values: vi.fn().mockReturnThis(),
    onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
  };
  mockDb.insert.mockReturnValue(chain as never);
  return chain;
}
function mockDeleteChain(): DeleteChain {
  const chain: DeleteChain = { where: vi.fn().mockResolvedValue(undefined) };
  mockDb.delete.mockReturnValue(chain as never);
  return chain;
}

describe("upsertSceneBodyMentions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("inserts body mentions BEFORE deleting stale rows (fail-safe ordering)", async () => {
    const ops: string[] = [];
    mockDb.insert.mockReturnValue({
      values: vi.fn().mockReturnThis(),
      onConflictDoUpdate: vi.fn(async () => {
        ops.push("insert");
      }),
    } as never);
    mockDb.delete.mockReturnValue({
      where: vi.fn(async () => {
        ops.push("delete");
      }),
    } as never);

    mockFindMentioned.mockResolvedValue([
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);

    await upsertSceneBodyMentions("s1", '{"type":"doc","content":[]}', [
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);

    expect(ops).toEqual(["insert", "delete", "delete"]);
  });

  it("inserts one row per matched entry with source='body' and role='mentioned'", async () => {
    const insertChain = mockInsertChain();
    mockDeleteChain();

    mockFindMentioned.mockResolvedValue([
      { id: "e1", name: "太郎", type: "character" } as never,
      { id: "e2", name: "花子", type: "character" } as never,
    ]);

    await upsertSceneBodyMentions("s1", '{"type":"doc"}', [
      { id: "e1", name: "太郎", type: "character" } as never,
      { id: "e2", name: "花子", type: "character" } as never,
    ]);

    expect(insertChain.values).toHaveBeenCalledWith([
      { sceneId: "s1", codexEntryId: "e1", source: "body", role: "mentioned" },
      { sceneId: "s1", codexEntryId: "e2", source: "body", role: "mentioned" },
    ]);
  });

  it("skips insert when no entries matched", async () => {
    mockInsertChain();
    mockDeleteChain();
    mockFindMentioned.mockResolvedValue([]);

    await upsertSceneBodyMentions("s1", '{"type":"doc"}', [
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);

    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.delete).toHaveBeenCalledTimes(2);
  });

  it("本文の言及索引はルビを含めず従来の text 間の空白で照合する", async () => {
    mockDeleteChain();
    mockFindMentioned.mockResolvedValue([]);
    const entries = [{ id: "e1", name: "東京", type: "place" }];
    const body = JSON.stringify({
      type: "paragraph",
      content: [
        { type: "text", text: "新" },
        { type: "ruby", attrs: { base: "東京", annotation: "とうきょう" } },
        { type: "text", text: "駅" },
      ],
    });
    await upsertSceneBodyMentions("s1", body, entries);
    expect(mockFindMentioned).toHaveBeenCalledWith("新 駅", entries);
  });

  it("does nothing when entries array is empty", async () => {
    await upsertSceneBodyMentions("s1", '{"type":"doc"}', []);

    expect(mockFindMentioned).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.delete).not.toHaveBeenCalled();
  });

  it("prunes stale body and semantic rows (not in each new match set)", async () => {
    mockInsertChain();
    const deleteChain = mockDeleteChain();
    mockFindMentioned.mockResolvedValue([
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);

    await upsertSceneBodyMentions("s1", '{"type":"doc"}', [
      { id: "e1", name: "太郎", type: "character" } as never,
      { id: "e2", name: "花子", type: "character" } as never,
    ]);

    expect(deleteChain.where).toHaveBeenCalledTimes(2);
  });

  it("indexes semantic links independently from automatic body matches", async () => {
    const insertChain = mockInsertChain();
    mockDeleteChain();
    mockFindMentioned.mockResolvedValue([
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);
    const document = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "彼女",
              marks: [
                {
                  type: "codexSemanticLink",
                  attrs: { entryId: "e2", label: "花子" },
                },
              ],
            },
          ],
        },
      ],
    });

    await upsertSceneBodyMentions("s1", document, [
      { id: "e1", name: "太郎", type: "character" } as never,
      { id: "e2", name: "花子", type: "character" } as never,
    ]);

    expect(insertChain.values).toHaveBeenCalledWith([
      { sceneId: "s1", codexEntryId: "e1", source: "body", role: "mentioned" },
      {
        sceneId: "s1",
        codexEntryId: "e2",
        source: "semantic",
        role: "mentioned",
      },
    ]);
  });

  it("ignores dangling semantic-link ids that are not in the project", async () => {
    const insertChain = mockInsertChain();
    mockDeleteChain();
    mockFindMentioned.mockResolvedValue([]);
    const document = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "失われた参照",
              marks: [
                {
                  type: "codexSemanticLink",
                  attrs: { entryId: "deleted-entry", label: "削除済み" },
                },
              ],
            },
          ],
        },
      ],
    });

    await upsertSceneBodyMentions("s1", document, [
      { id: "e1", name: "太郎", type: "character" } as never,
    ]);

    expect(insertChain.values).not.toHaveBeenCalled();
    expect(mockDb.insert).not.toHaveBeenCalled();
  });

  it("writes and deletes nothing when the text cannot be matched", async () => {
    mockInsertChain();
    mockDeleteChain();
    mockFindMentioned.mockRejectedValueOnce(new Error("matcher unavailable"));

    await expect(
      upsertSceneBodyMentions(
        "s1",
        JSON.stringify({
          type: "doc",
          content: [
            { type: "paragraph", content: [{ type: "text", text: "太郎" }] },
          ],
        }),
        [{ id: "e1", name: "太郎", type: "character" } as never],
      ),
    ).rejects.toThrow("matcher unavailable");

    expect(mockDb.insert).not.toHaveBeenCalled();
    expect(mockDb.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["挿入前", 1, 0, 0],
    ["本文の削除前", 2, 1, 0],
    ["意味リンクの削除前", 3, 1, 1],
  ] as const)(
    "%sに持ち主が変わると残りを書かない",
    async (_stage, denied, insertCount, deleteCount) => {
      const insert = mockInsertChain();
      const prune = mockDeleteChain();
      const entries = [{ id: "e1", name: "太郎", type: "character" }];
      mockFindMentioned.mockResolvedValue(entries);
      let checks = 0;
      const assertCanWrite = () => {
        if (++checks === denied) throw new Error("持ち主が変わりました");
      };

      await expect(
        upsertSceneBodyMentions(
          "s1",
          '{"type":"doc"}',
          entries,
          assertCanWrite,
        ),
      ).rejects.toThrow("持ち主が変わりました");
      expect(insert.onConflictDoUpdate).toHaveBeenCalledTimes(insertCount);
      expect(prune.where).toHaveBeenCalledTimes(deleteCount);
    },
  );
});
