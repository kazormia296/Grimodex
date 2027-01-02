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
  project: vi.fn(async () => null),
  roots: vi.fn(async () => []),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { title?: string }) =>
      options?.title ? `${key}:${options.title}` : key,
  }),
}));
vi.mock("sonner", () => ({ toast: { error: h.error, success: h.success } }));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/project/projectStore", async () => ({
  ...(await import("@/application/project/currentProjectAuthority")),
  getCurrentProjectLanguage: () => "ja",
  useProjectStore: {
    getState: () => ({
      createNewProject: h.createNewProject,
      projects: [{ id: "A", title: "作品A" }],
    }),
  },
}));
vi.mock("@/features/project/api", () => ({
  getProject: h.project,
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
  listNodes: h.roots,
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

const flows = [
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
    // 作品名も取り込むので、知らせる名前は新しい方。
    "Test",
  ],
  ["Markdown", MarkdownImportFlow, markdown, "currentProject", "作品A"],
  ["Markdown (新規)", MarkdownImportFlow, markdown, "newProject", "新しい作品"],
  [
    "novel",
    NovelImportFlow,
    () =>
      new File(
        [["本文", "メモ", "", "", "", "", "題"].join("<|endofsection|>")],
        "a.novel",
      ),
    "currentProject",
    "作品A",
  ],
  [
    "Novelcrafter",
    NovelcrafterImportFlow,
    novelcrafter,
    "currentProject",
    "作品A",
  ],
] as const;

it.each(flows)(
  "%s: 作品を切り替えると次の書込みに進まず、どの作品に入ったかを知らせる",
  async (_name, Flow, file, importTarget, title) => {
    publishCurrentProjectId(importTarget === "newProject" ? "before" : "A");
    h.createNewProject.mockImplementation(async () => {
      publishCurrentProjectId("A");
      return { id: "A", title: "新しい作品" };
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
    const message = `import.stoppedBySwitch:${title}`;
    expect(h.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(h.success).not.toHaveBeenCalled();
    expect(onFailedChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByText("import.errorTitle")).toBeInTheDocument();
  },
);

it.each([
  ["カクヨム", h.project, null],
  ["novel", h.roots, []],
] as const)(
  "%s: 最初の読みの間に切り替わると、何も書かずに止めて知らせる",
  async (name, read, value) => {
    const [, Flow, file, importTarget] = flows.find(([n]) => n === name)!;
    publishCurrentProjectId("A");
    const { container } = render(
      <Flow
        importTarget={importTarget}
        onClose={vi.fn()}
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
    read.mockImplementationOnce(async () => {
      publishCurrentProjectId("B");
      return value as never;
    });
    fireEvent.click(button);
    await screen.findByRole("button", { name: "import.close" });
    expect(h.write).not.toHaveBeenCalled();
    const message = "import.stoppedBySwitch:作品A";
    expect(h.error).toHaveBeenCalledExactlyOnceWith(message);
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/DestinationChanged/)).toBeNull();
    expect(h.success).not.toHaveBeenCalled();
  },
);

it.each(flows.filter(([name]) => name !== "Markdown (新規)"))(
  "%s: 新しい作品へ切り替わらなければ、空の作品が残った事を知らせる",
  async (_name, Flow, file) => {
    publishCurrentProjectId("before");
    h.createNewProject.mockResolvedValue({ id: "A", title: "新しい作品" });
    const { container } = render(
      <Flow
        importTarget="newProject"
        onClose={vi.fn()}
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
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledExactlyOnceWith(
        "import.createdNotOpened:新しい作品",
      ),
    );
    expect(h.write).not.toHaveBeenCalled();
  },
);

it("最後の書込みと同時に切り替わっても、全部入っていれば成功を知らせる", async () => {
  publishCurrentProjectId("A");
  // Codex 2 件、章 1 つ、場面 1 つ。
  h.write.mockImplementation(async (row) => {
    if (h.write.mock.calls.length === 4) publishCurrentProjectId("B");
    return row;
  });
  const { container } = render(
    <NovelcrafterImportFlow importTarget="currentProject" onClose={vi.fn()} />,
  );
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [novelcrafter()] },
  });
  const button = await screen.findByRole("button", {
    name: "import.importButton",
  });
  await act(async () => {});
  fireEvent.click(button);
  await screen.findByRole("button", { name: "import.close" });
  expect(h.write).toHaveBeenCalledTimes(4);
  expect(h.success).toHaveBeenCalledExactlyOnceWith("import.success");
  expect(h.error).not.toHaveBeenCalled();
});
