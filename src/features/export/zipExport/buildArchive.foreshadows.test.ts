// @vitest-environment happy-dom
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import contract from "@/db/generated/schema-contract.json";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive } from "./buildArchive";
import * as codexSerializer from "./codexSerializer";
import * as mapSerializer from "./mapSerializer";
import * as sceneIndex from "./scenePathIndex";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: Awaited<ReturnType<typeof createBrowserMock>>;
const run = (sql: string, params: unknown[] = []) =>
  browser.invoke("db_execute", { sql, params, method: "run" });
const zip = () =>
  buildArchive({
    projectId: "p",
    settings: {
      ...DEFAULT_ZIP_EXPORT_SETTINGS,
      includeMaps: false,
      includeChats: false,
    },
  });

beforeEach(async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  await run("INSERT INTO projects (id, title) VALUES ('p', 'Project')");
});

afterEach(() => {
  browser.close();
  vi.mocked(invoke).mockReset();
  vi.restoreAllMocks();
});

it("ZIP: 同名の伏線でカスタム種別の Codex を上書きしない", async () => {
  await run(`INSERT INTO codex_types (id, project_id, slug, label)
    VALUES ('ty', 'p', 'foreshadows', 'Hints')`);
  await run(
    `INSERT INTO codex_entries (id, project_id, type, name, content)
     VALUES ('cx', 'p', 'foreshadows', 'Key', ?)`,
    [JSON.stringify(markdownToPmJson("CODEX-ONLY"))],
  );
  const path = "codex/foreshadows/Key.md";
  const before = unzipSync(await zip());
  expect(strFromU8(before[path])).toContain("CODEX-ONLY");

  await run(`INSERT INTO foreshadows (id, project_id, title, notes, created_at, updated_at)
    VALUES ('f', 'p', 'Key', 'HINT-ONLY', 1, 1)`);
  const files = unzipSync(await zip());
  expect(files[path]).toEqual(before[path]);
  expect(strFromU8(files["codex/foreshadows/Key-2.md"])).toContain("HINT-ONLY");

  await run(`INSERT INTO codex_entries (id, project_id, type, name)
    VALUES ('cx2', 'p', 'foreshadows', 'Key-2')`);
  const numbered = unzipSync(await zip());
  expect(strFromU8(numbered["codex/foreshadows/Key-2.md"])).toContain(
    "id: cx2",
  );
  expect(strFromU8(numbered["codex/foreshadows/Key-3.md"])).toContain(
    "HINT-ONLY",
  );
});

it.each([false, true])(
  "連番より元の名前を優先し、同名なら種類と ID で決める (逆順: %s)",
  async (reverse) => {
    await run(`INSERT INTO codex_types (id, project_id, slug, label)
      VALUES ('ty', 'p', 'foreshadows', 'Hints')`);
    await run(`INSERT INTO codex_entries (id, project_id, type, name)
      VALUES ('cx', 'p', 'foreshadows', 'Key')`);
    await run(`INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
      VALUES ('f', 'p', 'Key', 1, 1), ('numbered', 'p', 'Key-2', 1, 1)`);
    if (reverse) await run("PRAGMA reverse_unordered_selects = ON");

    async function check(ids: string[]) {
      const files = unzipSync(await zip());
      expect(Object.keys(files)).toHaveLength(ids.length + 1);
      expect(files["manifest.json"]).toBeDefined();
      ids.forEach((id, i) => {
        const path = `codex/foreshadows/Key${i ? `-${i + 1}` : ""}.md`;
        expect(strFromU8(files[path]).split("\n")[1]).toBe(`id: ${id}`);
      });
    }
    await check(["cx", "numbered", "f"]);
    await run(`INSERT INTO codex_entries (id, project_id, type, name)
      VALUES ('aa', 'p', 'foreshadows', 'Key.')`);
    await run(`INSERT INTO foreshadows (id, project_id, title, created_at, updated_at)
      VALUES ('ab', 'p', 'Key.', 1, 1)`);
    await check(["aa", "numbered", "cx", "ab", "f"]);
  },
);

it("同名の章とルートがあっても元の章名と章ごとの場面名を残す", async () => {
  await run(`INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order) VALUES
    ('b', 'p', 'folder', 'root', 'a0'), ('a', 'p', 'folder', 'root', 'a0'),
    ('c', 'p', 'folder', 'root-2', 'a1'), ('s', 'p', 'scene', 'Key', 'a0')`);
  await run(`INSERT INTO tree_nodes (id, project_id, parent_id, node_type, title) VALUES
    ('sa', 'p', 'a', 'scene', 'First'), ('sb', 'p', 'b', 'scene', 'Key'),
    ('sc', 'p', 'c', 'scene', 'Key')`);
  expect(Object.keys(unzipSync(await zip())).sort()).toEqual([
    "chapters/01-root-4/01-Key.md",
    "chapters/02-root/01-First.md",
    "chapters/03-root-3/01-Key.md",
    "chapters/04-root-2/01-Key.md",
    "manifest.json",
  ]);
});

it("並び順が同じでも異なる名前の場面は番号を入れ替えない", async () => {
  await run(`INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order) VALUES
    ('z', 'p', 'scene', 'First', 'a0'), ('a', 'p', 'scene', 'Second', 'a0')`);
  expect(Object.keys(unzipSync(await zip())).sort()).toEqual([
    "chapters/01-root/01-First.md",
    "chapters/01-root/02-Second.md",
    "manifest.json",
  ]);
});

async function zipWithChats() {
  await run(contract.tables.session_work_plans.createSql);
  await run(contract.tables.session_work_tasks.createSql);
  return unzipSync(
    await buildArchive({
      projectId: "p",
      settings: DEFAULT_ZIP_EXPORT_SETTINGS,
    }),
  );
}

it("同名の場面・マーク・伏線・設定・ノート・会話・マップの参照と全ファイルを残す", async () => {
  await run("DELETE FROM map_boards WHERE project_id = 'p'");
  const names = ["Key", "Key-3", "Key-2"];
  for (const [i, title] of ["Key", "Key", "Key-2"].entries()) {
    const content = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: `scene${i}`,
              marks: [{ type: "comment", attrs: { text: `mark${i}` } }],
            },
          ],
        },
      ],
    });
    await run(
      `INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, content)
      VALUES (?, 'p', 'scene', ?, ?, ?)`,
      [`s${i}`, title, `a${i}`, content],
    );
    await run(
      `INSERT INTO snippets (id, project_id, title, scene_id)
      VALUES (?, 'p', ?, ?)`,
      [`n${i}`, title, `s${i}`],
    );
    await run(
      `INSERT INTO chat_sessions (id, project_id, node_id, title)
      VALUES (?, 'p', ?, ?)`,
      [`chat${i}`, `s${i}`, title],
    );
    await run(
      `INSERT INTO map_boards (id, project_id, title, sort_order)
      VALUES (?, 'p', ?, ?)`,
      [`b${i}`, title, i],
    );
  }
  await run(`INSERT INTO codex_entries (id, project_id, type, name)
    VALUES ('cx', 'p', 'character', 'Key')`);
  await run(`INSERT INTO foreshadows (id, project_id, title, payoff_scene_id, payoff_from_pos, payoff_to_pos, created_at, updated_at)
    VALUES ('f', 'p', 'Key', 's2', 1, 2, 1, 1)`);
  await run(`INSERT INTO foreshadow_setups (id, foreshadow_id, scene_id, from_pos, to_pos, kind, created_at, updated_at)
    VALUES ('setup', 'f', 's1', 1, 2, 'designated_existing', 1, 1)`);
  await run(
    `INSERT INTO foreshadow_codex_links (foreshadow_id, codex_entry_id) VALUES ('f', 'cx')`,
  );
  vi.spyOn(mapSerializer, "serializeMapBoard").mockImplementation(
    async ({ board }) => ({
      json: JSON.stringify(board.id),
      svg: `<svg>${board.id}</svg>`,
      png: new Blob([board.id]),
    }),
  );

  const index = vi.spyOn(sceneIndex, "buildScenePathIndex");
  const files = await zipWithChats();
  const read = (path: string) => strFromU8(files[path]);
  expect(index.mock.calls[0][1]).toEqual(
    new Set(
      Object.keys(files).map((path) => path.normalize("NFC").toLowerCase()),
    ),
  );
  expect(Object.keys(files)).toHaveLength(3 * 7 + 3);
  expect(JSON.parse(read("manifest.json")).project.id).toBe("p");
  expect(read("codex/character/Key.md")).toContain('name: "Key"');
  const hint = read("codex/foreshadows/Key.md");
  expect(hint).toContain('linked_codex: ["Key"]');
  for (const [i, name] of names.entries()) {
    const base = `chapters/01-root/0${i + 1}-${name}`;
    expect(read(`${base}.md`)).toContain(`scene${i}`);
    expect(JSON.parse(read(`${base}.marks.json`)).marks[0].attrs.text).toBe(
      `mark${i}`,
    );
    if (i > 0) expect(hint).toContain(`- ${base}.md  (range 1-2`);
    expect(read(`snippets/${name}.md`)).toContain(
      `id: n${i}\nsceneId: "s${i}"`,
    );
    expect(JSON.parse(read(`chats/${name}/chat${i}.json`)).session.nodeId).toBe(
      `s${i}`,
    );
    for (const ext of ["json", "svg", "png"]) {
      expect(read(`maps/${name}/board.${ext}`)).toContain(`b${i}`);
    }
  }
});

it("会話の異なるアンカーから同じパスができても連番付きの元の名前を守る", async () => {
  await run("DELETE FROM map_boards WHERE project_id = 'p'");
  await run(
    `INSERT INTO tree_nodes (id, project_id, node_type, title) VALUES ('s', 'p', 'scene', '_codex')`,
  );
  await run(
    `INSERT INTO codex_entries (id, project_id, type, name) VALUES ('cx', 'p', 'character', 'Key')`,
  );
  await run(`INSERT INTO chat_sessions (id, project_id, node_id, codex_anchor_id) VALUES
    ('cx/chat', 'p', 's', NULL), ('chat', 'p', NULL, 'cx'), ('chat-2', 'p', NULL, 'cx')`);
  const files = await zipWithChats();
  expect(Object.keys(files)).toHaveLength(6);
  for (const [name, id] of [
    ["chat", "chat"],
    ["chat-2", "chat-2"],
    ["chat-3", "cx/chat"],
  ]) {
    const chat = JSON.parse(strFromU8(files[`chats/_codex/cx/${name}.json`]));
    expect(chat.session.id).toBe(id);
  }
});

it("ZIP の組み立て時に同じパスが残っていたら書き出しを中止する", async () => {
  const path = "codex/foreshadows/Key.md";
  vi.spyOn(codexSerializer, "serializeCodexEntries").mockReturnValueOnce([
    { path, content: "first" },
    { path, content: "second" },
  ]);
  await expect(zip()).rejects.toThrow(`Duplicate archive path: ${path}`);
});
