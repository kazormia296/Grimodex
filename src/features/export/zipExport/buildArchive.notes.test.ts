// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { strFromU8, unzipSync } from "fflate";
import { expect, it, vi } from "vitest";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { buildArchive } from "./buildArchive";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";

const row = vi.hoisted(() => ({
  id: "entry",
  projectId: "p",
  name: "Sample",
  type: "character",
  contextMode: "mentioned",
  childrenBudget: "compact",
  content: "{}",
  notes: "",
}));
vi.mock("@/db/client", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ id: "p", title: "Test", createdAt: "2026-01-01" }),
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntries: async () => [row],
}));
vi.mock("@/features/snippets/api", () => ({}));
vi.mock("@/features/map/mapApi", () => ({}));
vi.mock("@/features/chat/chatApi", () => ({}));
vi.mock("./mapSerializer", () => ({}));
vi.mock("@/lib/appInfo", () => ({ getVersion: async () => "test" }));

async function exportedNotes(html: string) {
  // 公開版の調査メモ欄と同じ構成で、貼り付けに使われる HTML から保存 JSON を作る。
  const editor = new Editor({
    extensions: [StarterKit, AuthorshipMark],
    content: html,
  });
  row.notes = JSON.stringify(editor.getJSON());
  editor.destroy();
  const archive = await buildArchive({
    projectId: "p",
    settings: {
      ...DEFAULT_ZIP_EXPORT_SETTINGS,
      includeMaps: false,
      includeSnippets: false,
      includeChats: false,
    },
  });
  const file = strFromU8(unzipSync(archive)["codex/character/Sample.md"]);
  return file.split("\n## Notes\n\n")[1];
}

it.each([1, 7])(
  "調査メモ: %i から始まる番号付きリストを ZIP に残す",
  async (start) => {
    const notes = await exportedNotes(
      `<ol start="${start}"><li>項目A</li><li>項目B</li></ol>`,
    );
    expect(JSON.parse(row.notes).content[0].attrs.start).toBe(start);
    expect(notes).toBe(`${start}. 項目A\n${start + 1}. 項目B\n`);
  },
);

it("調査メモ: 最終段落の末尾の全角空白を ZIP に残す", async () => {
  expect(await exportedNotes("<p>項目　</p>")).toBe("項目　\n");
});

it("調査メモ: 一段落目も二段落目も全角の字下げを ZIP に残す", async () => {
  const notes = await exportedNotes("<p>　項目A</p><p>　項目B</p>");
  expect(JSON.parse(row.notes).content[0].content[0].text).toBe("　項目A");
  expect(notes).toBe("　項目A\n\n　項目B\n");
});
