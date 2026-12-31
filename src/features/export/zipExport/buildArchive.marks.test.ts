// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { strFromU8, unzipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { CommentMark } from "@/features/editor/CommentMark";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { buildArchive } from "./buildArchive";
import type { MarksSidecar } from "./marksExtractor";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

it("ZIP: 段落先頭のコメントは実際に選択した文字に対応する", async () => {
  const browser = await createBrowserMock({
    allowProtectedWriterTestFixtures: true,
  });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const run = (sql: string, params: unknown[] = []) =>
    browser.invoke("db_execute", { sql, params, method: "run" });
  const editor = new Editor({
    extensions: [StarterKit, CommentMark],
    content: "<p>AB</p>",
  });
  try {
    editor
      .chain()
      .setTextSelection({ from: 1, to: 2 })
      .setMark("comment", { text: "MEMO" })
      .run();
    const { doc, selection } = editor.state;
    const { from, to } = selection;
    expect(doc.textBetween(from, to)).toBe("A");
    await run("INSERT INTO projects (id, title) VALUES ('p', 'Project')");
    await run(
      `INSERT INTO tree_nodes (id, project_id, node_type, title, content)
       VALUES ('s', 'p', 'scene', 'First', ?)`,
      [JSON.stringify(editor.getJSON())],
    );
    const zip = await buildArchive({
      projectId: "p",
      settings: {
        ...DEFAULT_ZIP_EXPORT_SETTINGS,
        includeMaps: false,
        includeChats: false,
      },
    });
    const sidecar: MarksSidecar = JSON.parse(
      strFromU8(unzipSync(zip)["chapters/01-root/01-First.marks.json"]),
    );
    const [mark] = sidecar.marks;
    expect(mark).toMatchObject({ type: "comment", attrs: { text: "MEMO" } });
    expect([mark.from, mark.to, doc.textBetween(mark.from, mark.to)]).toEqual([
      from,
      to,
      "A",
    ]);
  } finally {
    editor.destroy();
    browser.close();
    vi.mocked(invoke).mockReset();
  }
});
