// @vitest-environment happy-dom
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownToPmJson } from "@/features/external-mount/markdownBridge";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive } from "./buildArchive";
import * as codexSerializer from "./codexSerializer";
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

it("ZIP の組み立て時に同じパスが残っていたら書き出しを中止する", async () => {
  const path = "codex/foreshadows/Key.md";
  vi.spyOn(codexSerializer, "serializeCodexEntries").mockReturnValueOnce([
    { path, content: "first" },
    { path, content: "second" },
  ]);
  await expect(zip()).rejects.toThrow("Duplicate archive path");
});
