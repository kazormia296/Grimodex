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
    expect(vi.mocked(importChapters).mock.calls[0]?.[1]).toEqual([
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
    expect(vi.mocked(importChapters).mock.calls[0]?.[1]).toMatchObject([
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
    ["H1 の章だけ", "序文\n# 作品\n本文"],
    ["H1 の章が続く", "序文\n# 第一章\n本文\n# 第二章\n本文2"],
    ["H1 の章と H2 の場面", "序文\n# 章\n## 場面\n本文"],
    [
      "章見出しより前に場面が続く",
      "# 作品\n序文\n### a\n本文a\n### b\n本文b\n## 章\n本文",
    ],
  ])("%s：最初の場面に入った序文だけを知らせる", async (_, text) => {
    await preview("single", text);
    expect(screen.getByRole("note")).toHaveTextContent(notice);
    expect(screen.getByText("序文")).toBeInTheDocument();
  });

  it.each([
    ["80字をまたぐタグ", `前<span style="${"x".repeat(90)}">後</span>`, "前後"],
    ["HTML コメント", "前<!-- メモ -->後", "前後"],
    ["行頭の閉じていないタグ", '前\n<span style="未完', "前"],
    [
      "行の途中の閉じていないタグ",
      '前<span style="未完',
      '前<span style="未完',
    ],
    ["行をまたぐコメント", "前<!-- メモ\n非表示 -->後", "前 後"],
    ["タグだけの行", "<Status>\n序文\n続き", "序文 続き"],
    ["不可視文字だけの長い行", `${"\u200b".repeat(81)}\n序文`, "序文"],
    ["空の二行目", "序文\n\n続き\n三行目", "序文 続き"],
  ])("%s を除いた先頭二行までを抜粋する", async (_, preface, excerpt) => {
    await preview("single", `# 作品\n${preface}\n${chapter}`);
    expect(screen.getByText(excerpt)).toBeInTheDocument();
  });

  it("タグとコメントだけなら抜粋欄を出さずに知らせる", async () => {
    await preview("single", `# 作品\n<Status>\n<!-- メモ -->\n${chapter}`);
    const note = screen.getByRole("note");
    expect(note.textContent).toBe(notice);
    expect(note.querySelectorAll("p")).toHaveLength(1);
  });

  it("ゼロ幅文字だけなら知らせず、章・場面・本文をそのまま渡す", async () => {
    await preview("single", `# 作品\n\u200b\n${chapter}`);
    expect(screen.queryByRole("note")).toBeNull();
    await confirmImport();
    expect(vi.mocked(importChapters).mock.calls[0]?.[1]).toEqual([
      {
        id: expect.any(String),
        title: "章",
        scenes: [
          {
            id: expect.any(String),
            title: "場面",
            body: "",
            bodyMarkdown: "\u200b\n本文",
          },
        ],
      },
    ]);
  });

  it.each([
    ["前書きなし", `# 作品\n${chapter}`],
    ["空白のみ", ` \t\n\u3000\n${chapter}`],
    ["YAML のみ", `${yaml}${chapter}`],
    ["見出しなし", "本文だけ"],
    ["H1 だけ", "# 作品\n序文"],
    ["H1 と H2 だけ", "# 作品\n序文\n## 章\n本文"],
    [
      "H1 の章が続いてから場面",
      "# 第一章\n本文A\n# 第二章\n本文B\n## 場面\n本文C",
    ],
    ["H1 の章の本文の後に場面", "# 第一章\n本文A\n## 場面\n本文B"],
    ["H1 と H4", "# 作品\n序文\n#### 小見出し\n本文"],
    ["H1 と H3", "# 作品\n序文\n### 場面\n本文"],
    ["最初の H2 より後の本文", "# 作品\n## 章\n本文\n## 次の章"],
    ["不可視文字のみ", `# 作品\n\u200d\u202e\u2069\n${chapter}`],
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
      expect(vi.mocked(importTree).mock.calls[0]?.[1]).toMatchObject([
        scene,
        scene,
      ]);
    },
  );
});
