import type { Snippet } from "@/features/snippets/api";
import { renderArchiveBodyFromDb } from "../exportEngine";
import type { ZipExportSettings } from "./types";
import { renderTitledBody } from "./bodyRenderError";
import { reservePaths, slugifyTitle } from "./slug";

export function serializeSnippets(
  snippets: Snippet[],
  settings: ZipExportSettings,
  paths = new Set<string>(),
): { path: string; content: string }[] {
  const stems = reservePaths(
    paths,
    snippets.map((s) => `snippets/${slugifyTitle(s.title || "snippet")}`),
    [".md"],
  );
  return snippets.map((s, i) => {
    const body = renderTitledBody(s.title, () =>
      renderArchiveBodyFromDb(s.content, {
        rubyStyle: settings.rubyFormatForArchive,
        emphasisDotsStyle: settings.emphasisDotsFormatForArchive,
      }),
    );
    const frontmatter = [
      "---",
      `id: ${s.id}`,
      `sceneId: ${s.sceneId ? JSON.stringify(s.sceneId) : "null"}`,
      `sourceChatMessageId: ${s.sourceChatMessageId ? JSON.stringify(s.sourceChatMessageId) : "null"}`,
      `tags: ${s.tagsCache ?? "[]"}`,
      `createdAt: ${JSON.stringify(s.createdAt)}`,
      "---",
      "",
    ].join("\n");
    return {
      path: `${stems[i]}.md`,
      content: frontmatter + body,
    };
  });
}
