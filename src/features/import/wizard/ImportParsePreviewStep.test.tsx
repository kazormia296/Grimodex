// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/lib/i18n";
import { MarkdownImportFlow } from "../flows/MarkdownImportFlow";
import { importChapters, importTree } from "../importApi";

vi.mock("../importApi", () => ({
  importChapters: vi.fn().mockResolvedValue({ imported: 1, errors: [] }),
  importTree: vi.fn().mockResolvedValue({ imported: 2, errors: [] }),
  importProjectMetadata: vi.fn(),
}));
vi.mock("../importTarget", () => ({ prepareImportTarget: vi.fn() }));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/tree/treeStore", () => ({ useTreeStore: () => vi.fn() }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "default-project",
}));
vi.mock("@/features/scene-scope-default/importApply", () => ({
  applyScopeDefaultAfterImport: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const notice = "最初の章より前の文を、最初の場面の先頭に入れます。";
const yaml = "---\ntitle: 非表示\n---\n";
const chapter = "## 章\n### 場面\n本文";

async function preview(kind: "single" | "folder" | "zip", text: string) {
  const { container } = render(
    <MarkdownImportFlow
      importTarget="newProject"
      markdownMode={kind === "single" ? "single" : "multi"}
      onMarkdownModeChange={vi.fn()}
      onClose={vi.fn()}
      allowNativeFolderPicker={false}
    />,
  );
  const files = [new File([text], "a.md")];
  if (kind === "folder") files.push(new File([text], "b.md"));
  if (kind === "zip") {
    const zip = zipSync({ "a.md": strToU8(text), "b.md": strToU8(text) });
    files[0] = new File([new Uint8Array(zip)], "book.zip");
  }
  const selector = kind === "folder" ? "input[multiple]" : 'input[type="file"]';
  fireEvent.change(container.querySelector(selector)!, { target: { files } });
  await screen.findByText(i18n.t("import.preview"));
}

async function confirmImport() {
  fireEvent.click(
    screen.getByRole("button", { name: i18n.t("import.importButton") }),
  );
  await screen.findByText(i18n.t("import.doneSuccess"));
}

describe("ImportParsePreviewStep の Markdown 前書き", () => {
  it("YAML と作品名を除き、前書きだけを知らせ、章・場面・本文はそのまま渡す", async () => {
    const preface = "序文\n二行目\n三行目";
    await preview("single", `${yaml}# 作品\n${preface}\n${chapter}`);
    expect(screen.getByText(notice)).toBeInTheDocument();
    expect(screen.getByText("序文 二行目")).toBeInTheDocument();
    expect(screen.queryByText(/三行目|非表示/)).toBeNull();
    await confirmImport();
    expect(vi.mocked(importChapters).mock.calls[0]?.[0]).toEqual([
      {
        id: expect.any(String),
        title: "章",
        scenes: [
          {
            id: expect.any(String),
            title: "場面",
            body: "",
            bodyMarkdown: `${preface}\n本文`,
          },
        ],
      },
    ]);
  });

  const longLine = "📖".repeat(80);
  const decorated = `${longLine}超過\n<b>前</b>\u0000書\u2028き\u202e\n三行目`;

  it("長い行と記号を含む前書きも、取り込む本文では一文字も変えない", async () => {
    await preview("single", `${decorated}\n# 章\n本文`);
    await confirmImport();
    expect(vi.mocked(importChapters).mock.calls[0]?.[0]).toMatchObject([
      {
        title: "章",
        scenes: [{ title: "章", bodyMarkdown: `${decorated}\n本文` }],
      },
    ]);
  });

  it("英語でもファイル名と安全な抜粋を一度だけ表示し、行ごとに80字で切る", async () => {
    await i18n.changeLanguage("en");
    try {
      await preview("single", `${decorated}\n# 章\n本文`);
      const note = screen.getByRole("note");
      expect(note).toHaveTextContent(
        "Text before the first chapter is placed at the start of the first scene.",
      );
      expect(note).toHaveTextContent("a.md");
      expect(note).toHaveTextContent(`${longLine}… 前 書 き`);
      expect(note.textContent).not.toMatch(
        /超過|三行目|<|[\p{Cc}\p{Bidi_Control}\p{Zl}]/u,
      );
      expect(note.querySelector("b")).toBeNull();
    } finally {
      await i18n.changeLanguage("ja");
    }
  });

  it.each([
    ["前書きなし", `# 作品\n${chapter}`],
    ["空白のみ", ` \t\n\u3000\n${chapter}`],
    ["YAML のみ", `${yaml}${chapter}`],
    ["見出しなし", "本文だけ"],
    ["章の直下の本文", "# 章\n本文\n## 場面\n続き"],
  ])("%s では知らせない", async (_, text) => {
    await preview("single", text);
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.queryByText(notice)).toBeNull();
  });

  it.each(["folder", "zip"] as const)(
    "%s は各ファイルの元の位置に残して知らせない",
    async (kind) => {
      await preview(kind, "序文\n# 題\n本文");
      expect(screen.queryByRole("note")).toBeNull();
      expect(screen.queryByText(notice)).toBeNull();
      await confirmImport();
      const scene = { kind: "scene", title: "題", bodyMarkdown: "序文\n本文" };
      expect(vi.mocked(importTree).mock.calls[0]?.[0]).toMatchObject([
        scene,
        scene,
      ]);
    },
  );
});
