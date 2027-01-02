// @vitest-environment happy-dom
// 本文を描画できない時の zip の書き出し（buildArchive と画面の失敗の文）。
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { saveBinaryFile } from "@/lib/exportFile";
import { createBrowserMock } from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import i18next from "@/lib/i18n";
import { ZipExportBody } from "./ZipExportDialog";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/exportFile", () => ({ saveBinaryFile: vi.fn() }));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => "archive-project",
  useCurrentProject: () => ({ title: "Archive" }),
  getCurrentProjectId: () => "archive-project",
}));

const GOOD = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
});
const BROKEN = '{"type":"doc","content":[null]}';

async function exportProject(bodies: {
  scene?: string;
  snippet?: string;
  codex?: string;
}) {
  const browser = await createBrowserMock({
    allowProtectedWriterTestFixtures: true,
  });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const run = (sql: string, params: unknown[] = []) =>
    browser.invoke("db_execute", { sql, params, method: "run" });
  await run(
    "INSERT INTO projects (id, title) VALUES ('archive-project', 'Archive')",
  );
  await run("DELETE FROM map_boards WHERE project_id = 'archive-project'");
  await run(
    "INSERT INTO tree_nodes (id, project_id, node_type, title, sort_order, content) VALUES ('s1', 'archive-project', 'scene', '場面の題', 'a0', ?)",
    [bodies.scene ?? GOOD],
  );
  await run(
    "INSERT INTO snippets (id, project_id, title, content) VALUES ('sn1', 'archive-project', '断片の題', ?)",
    [bodies.snippet ?? GOOD],
  );
  await run(
    "INSERT INTO codex_entries (id, project_id, type, name, content) VALUES ('cx1', 'archive-project', 'character', '項目の名', ?)",
    [bodies.codex ?? GOOD],
  );

  render(<ZipExportBody onClose={vi.fn()} />);
  // チャット（手順の表）は、この試験の対象外
  fireEvent.click(screen.getByLabelText(i18next.t("zipExport.includeChats")));
  await act(async () => {
    fireEvent.click(screen.getByTestId("zip-export-submit"));
  });
  await waitFor(() => {
    expect(screen.getByTestId("zip-export-submit")).toBeEnabled();
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18next.changeLanguage("ja");
  vi.mocked(saveBinaryFile).mockResolvedValue("p.zip");
});

describe("zip の書き出し — 描画できない本文", () => {
  it("普通の作品は書き出せる", async () => {
    await exportProject({});
    expect(toast.error).not.toHaveBeenCalled();
    expect(saveBinaryFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["場面", { scene: BROKEN }, "場面の題"],
    ["読めない JSON の場面", { scene: "{not json" }, "場面の題"],
    ["doc でない JSON の場面", { scene: '{"name":"x"}' }, "場面の題"],
    ["断片", { snippet: BROKEN }, "断片の題"],
    ["Codex の項目", { codex: BROKEN }, "項目の名"],
  ])(
    "%sが描画できない時は、題名を示して止め、file を作らない",
    async (_, bodies, title) => {
      await exportProject(bodies);
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        `エクスポートに失敗しました: ${title}`,
      );
      expect(saveBinaryFile).not.toHaveBeenCalled();
    },
  );
});
