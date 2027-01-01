// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { afterEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { KakuyomuImportFlow } from "./KakuyomuImportFlow";
import { MarkdownImportFlow } from "./MarkdownImportFlow";
import { NovelImportFlow } from "./NovelImportFlow";
import { NovelcrafterImportFlow } from "./NovelcrafterImportFlow";

const h = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  createNewProject: vi.fn(),
  write: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("sonner", () => ({ toast: { error: h.error, success: h.success } }));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/project/projectStore", async () => ({
  ...(await import("@/application/project/currentProjectAuthority")),
  getCurrentProjectLanguage: () => "ja",
  useProjectStore: {
    getState: () => ({ createNewProject: h.createNewProject }),
  },
}));
vi.mock("@/features/project/api", () => ({
  getProject: async () => null,
  updateProject: h.write,
}));
vi.mock("@/features/tree/treeStore", () => ({ useTreeStore: () => vi.fn() }));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: () => vi.fn(),
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: () => vi.fn(),
}));
vi.mock("@/features/chat/chatHistoryStore", () => ({
  useChatHistoryStore: () => vi.fn(),
}));
vi.mock("@/features/tree/api", () => ({
  listNodes: async () => [],
  createNode: h.write,
  updateNode: vi.fn(),
}));
vi.mock("@/features/codex/typeApi", () => ({
  listCodexTypes: async () => [],
  ensureBuiltinTypes: vi.fn(),
}));
vi.mock("@/features/codex/tagApi", () => ({
  listCodexTags: async () => [],
  setEntryTags: vi.fn(),
}));
vi.mock("@/features/codex/detailApi", () => ({
  listDefinitionsByType: async () => [],
}));
vi.mock("@/features/codex/api", () => ({
  BUILTIN_CODEX_TYPES: ["character", "location", "item", "lore"],
  createCodexEntry: h.write,
  updateCodexEntry: vi.fn(),
}));
vi.mock("@/features/timelapse/rebaseline", () => ({
  rebaselineScenesAtTail: vi.fn(),
  rebaselineEntitiesAtTail: vi.fn(),
}));

afterEach(() => {
  cleanup();
  publishCurrentProjectId(null);
  vi.clearAllMocks();
});

function zip(files: Record<string, string>) {
  const bytes = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, text]) => [path, strToU8(text)]),
    ),
  );
  return new File([Uint8Array.from(bytes)], "a.zip");
}
const markdown = () =>
  new File(["# Title\n\n## Chapter\n\n### Scene\n\nBody"], "a.md");
const novelcrafter = () =>
  zip({
    "novel.md": "# Test\nby A\n\n## Chapter\n\n### Scene\n\nBody",
    ...Object.fromEntries(
      ["C1", "C2"].flatMap((id) => [
        [
          `characters/a-${id}/metadata.json`,
          JSON.stringify({
            id,
            attributes: { type: "character", name: id, aliases: [], tags: [] },
            relationships: { nestedEntries: [] },
            links: { externalReferences: [] },
          }),
        ],
        [
          `characters/a-${id}/entry.md`,
          `---\ntype: character\nname: ${id}\n---\nbody`,
        ],
      ]),
    ),
  });

it.each([
  [
    "カクヨム",
    KakuyomuImportFlow,
    () =>
      zip({
        "about.txt": "【タイトル】\nTest",
        "episode_0001.txt": "【本文（1行）】\nOne",
        "episode_0002.txt": "【本文（1行）】\nTwo",
      }),
    "currentProject",
  ],
  ["Markdown", MarkdownImportFlow, markdown, "currentProject"],
  ["Markdown (新規)", MarkdownImportFlow, markdown, "newProject"],
  [
    "novel",
    NovelImportFlow,
    () =>
      new File(
        [["本文", "メモ", "", "", "", "", "題"].join("<|endofsection|>")],
        "a.novel",
      ),
    "currentProject",
  ],
  ["Novelcrafter", NovelcrafterImportFlow, novelcrafter, "currentProject"],
] as const)(
  "%s: 作品を切り替えると次の書込みに進まず失敗を知らせる",
  async (_name, Flow, file, importTarget) => {
    publishCurrentProjectId(importTarget === "newProject" ? "before" : "A");
    h.createNewProject.mockImplementation(async () => {
      publishCurrentProjectId("A");
      return { id: "A" };
    });
    const writes: string[] = [];
    h.write.mockImplementation(async (row) => {
      writes.push(row.projectId ?? row);
      publishCurrentProjectId("B");
      return row;
    });
    const onFailedChange = vi.fn();
    const { container } = render(
      <Flow
        importTarget={importTarget}
        onClose={vi.fn()}
        onFailedChange={onFailedChange}
        markdownMode="single"
        onMarkdownModeChange={vi.fn()}
      />,
    );
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file()] },
    });
    const button = await screen.findByRole("button", {
      name: "import.importButton",
    });
    await act(async () => {});
    fireEvent.click(button);
    await screen.findByRole("button", { name: "import.close" });
    expect(writes).toEqual(["A"]);
    expect(h.error).toHaveBeenCalledExactlyOnceWith("import.failed");
    expect(h.success).not.toHaveBeenCalled();
    expect(onFailedChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText("import.errorTitle")).toBeInTheDocument();
  },
);
