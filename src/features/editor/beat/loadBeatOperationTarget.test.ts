import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackSceneContentWrite } from "@/features/tree/pendingSceneWrites";
import { applyBeatOperation } from "./applyBeatOperation";
import { loadBeatOperationTarget } from "./loadBeatOperationTarget";

const execute = vi.hoisted(() => vi.fn());
vi.mock("@/lib/tauri", () => ({ invoke: execute }));

let sqlite: DatabaseSync;

beforeEach(() => {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE tree_nodes (
      id TEXT PRIMARY KEY, project_id TEXT, version INTEGER, node_type TEXT,
      archived_at TEXT, source_uri TEXT, content TEXT, unplaced_beats_doc TEXT
    );
    CREATE TABLE narrative_scene_scope_bindings (
      project_id TEXT, scene_id TEXT, version INTEGER, scene_incarnation_id TEXT,
      PRIMARY KEY (project_id, scene_id)
    );
    INSERT INTO tree_nodes VALUES ('s', 'p', 7, 'scene', NULL, NULL, '{}', '[]');
    INSERT INTO narrative_scene_scope_bindings VALUES
      ('other', 's', 32, 'wrong-project'), ('p', 'other', 31, 'wrong-scene'), ('p', 's', 30, 'inc');
  `);
  execute
    .mockReset()
    .mockImplementation(
      async (
        command,
        { sql, params }: { sql: string; params: SQLInputValue[] },
      ) => {
        expect(command).toBe("db_execute");
        const rows = sqlite.prepare(sql).all(...params);
        // Native の db_execute は SQLite の BLOB を文字列に変換する。
        for (const row of rows) {
          for (const [key, value] of Object.entries(row)) {
            if (ArrayBuffer.isView(value))
              row[key] = `[blob ${value.byteLength} bytes]`;
          }
        }
        return { rows };
      },
    );
});

afterEach(() => sqlite.close());

describe("loadBeatOperationTarget", () => {
  it("保存待ちの後に1文で場面の版と作品、束縛、保存方式、本文と配列を読む", async () => {
    const content = JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph" },
        { type: "sceneBeat", attrs: { id: "X" } },
      ],
    });
    const beats = [
      { extra: true },
      { id: "Y", content: [{ type: "paragraph" }] },
    ];
    let finish!: () => void;
    const writing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    trackSceneContentWrite("s", writing);
    const reading = loadBeatOperationTarget("s");
    await Promise.resolve();
    expect(execute).not.toHaveBeenCalled();
    sqlite
      .prepare(
        `UPDATE tree_nodes SET version = 8, source_uri = 'external-root://r/s.md',
      content = ?, unplaced_beats_doc = ?`,
      )
      .run(content, JSON.stringify(beats));
    finish();
    expect(await reading).toStrictEqual({
      status: "loaded",
      content,
      beats,
      placedBeatIds: new Set(["X"]),
      version: 8,
      projectId: "p",
      expectedTarget: { liveSceneFileBacked: true, sceneIncarnationId: "inc" },
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  const quote = {
    type: "blockquote",
    content: [{ type: "sceneBeat", attrs: { id: "X" } }],
  };
  describe.each([
    ["引用内", quote],
    ["二重引用内", { type: "blockquote", content: [quote] }],
  ] as const)("%s の配置済みビート", (_, node) => {
    const before = {
      id: "X",
      beatType: "free" as const,
      pov: null,
      collapsed: false,
      content: [{ type: "text", text: "元" }],
    };
    const content = [{ type: "text", text: "新" }];
    const add = { kind: "add", beat: before } as const;
    const edit = { kind: "edit", before, content } as const;
    it.each([
      ["追加", [], add],
      ["編集", [before], edit],
      ["空で削除", [before], { kind: "delete", before }],
      ["追加済み", [before], add],
      ["編集済み", [{ ...before, content }], edit],
    ] as const)("%s を拒否する", async (_, beats, op) => {
      const doc = JSON.stringify({ type: "doc", content: [node] });
      sqlite
        .prepare("UPDATE tree_nodes SET content = ?, unplaced_beats_doc = ?")
        .run(doc, JSON.stringify(beats));
      const target = await loadBeatOperationTarget("s");
      if (target.status !== "loaded") throw new Error(target.reason);
      expect(
        applyBeatOperation(target.beats, target.placedBeatIds, op),
      ).toStrictEqual({ status: "rejected", reason: "placed" });
    });
  });

  it.each(["", "{}", '{"type":"doc","content":[]}'])(
    "空の本文 %j も読める",
    async (content) => {
      sqlite.prepare("UPDATE tree_nodes SET content = ?").run(content);
      expect(await loadBeatOperationTarget("s")).toStrictEqual({
        status: "loaded",
        content,
        beats: [],
        placedBeatIds: new Set(),
        version: 7,
        projectId: "p",
        expectedTarget: {
          liveSceneFileBacked: false,
          sceneIncarnationId: "inc",
        },
      });
    },
  );

  it("マウントの目印はファイル連携の本文と扱わない", async () => {
    sqlite.exec(
      "UPDATE tree_nodes SET source_uri = 'external-root://r/.mount'",
    );
    expect(await loadBeatOperationTarget("s")).toMatchObject({
      status: "loaded",
      expectedTarget: { liveSceneFileBacked: false },
    });
  });

  it.each([
    ["missing-scene", "UPDATE tree_nodes SET id = 'other'"],
    ["not-scene", "UPDATE tree_nodes SET node_type = 'note'"],
    ["archived", "UPDATE tree_nodes SET archived_at = 'time'"],
    [
      "missing-binding",
      "DELETE FROM narrative_scene_scope_bindings WHERE scene_incarnation_id = 'inc'",
    ],
    [
      "missing-binding",
      "UPDATE narrative_scene_scope_bindings SET scene_incarnation_id = x'ff'",
    ],
    ["invalid-content", "UPDATE tree_nodes SET content = '{'"],
    ["invalid-content", "UPDATE tree_nodes SET content = '[]'"],
    [
      "invalid-content",
      `UPDATE tree_nodes SET content = '{"type":"doc","content":{}}'`,
    ],
    [
      "invalid-content",
      `UPDATE tree_nodes SET content = '{"type":"doc","content":[null]}'`,
    ],
    ["invalid-beats", "UPDATE tree_nodes SET unplaced_beats_doc = '['"],
    ["invalid-beats", "UPDATE tree_nodes SET unplaced_beats_doc = '{}'"],
  ])("%s: %s", async (reason, sql) => {
    sqlite.exec(sql);
    expect(await loadBeatOperationTarget("s")).toStrictEqual({
      status: "rejected",
      reason,
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  // 壊れた要素（null や非オブジェクト）は飛ばして読む。置き場の読込みと同じ規則（W10a-1 D3）。
  it("null と非オブジェクトの要素は飛ばして読む", async () => {
    sqlite.exec(
      `UPDATE tree_nodes SET unplaced_beats_doc = '[null, 1, "x", {"id":"Y"}]'`,
    );
    expect(await loadBeatOperationTarget("s")).toMatchObject({
      status: "loaded",
      beats: [{ id: "Y" }],
    });
  });

  // 配列の要素の行は読み、書く時に applyBeatOperation が invalid-beats で拒む（W10a-1 D3）。
  it("配列の要素の行は読み、書く時に invalid-beats で拒む", async () => {
    sqlite.exec("UPDATE tree_nodes SET unplaced_beats_doc = '[[1]]'");
    const target = await loadBeatOperationTarget("s");
    expect(target).toMatchObject({ status: "loaded" });
    if (target.status !== "loaded") return;
    expect(
      applyBeatOperation(target.beats, target.placedBeatIds, {
        kind: "add",
        beat: {
          id: "n",
          beatType: "free",
          pov: null,
          collapsed: false,
          content: [{ type: "text", text: "N" }],
        },
      }),
    ).toMatchObject({ status: "rejected", reason: "invalid-beats" });
  });

  it("null だけの列は空の配列として読む", async () => {
    sqlite.exec("UPDATE tree_nodes SET unplaced_beats_doc = '[null]'");
    expect(await loadBeatOperationTarget("s")).toMatchObject({
      status: "loaded",
      beats: [],
    });
  });
});
