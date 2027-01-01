// @vitest-environment happy-dom
import { beforeAll, describe, it, expect } from "vitest";
import { centralSchema } from "@/features/editor/document/readStoredBody";
import { installSnippetBodyReader } from "@/features/trash-bin/snippetBodyText";
import { serializeCodexEntries } from "./codexSerializer";
import { DEFAULT_ZIP_EXPORT_SETTINGS } from "./types";
import type { CodexEntry } from "@/features/codex/api";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

function fakeEntry(overrides: Partial<CodexEntry> = {}): CodexEntry {
  return {
    id: "cx-1",
    projectId: "p1",
    parentId: null,
    type: "character",
    name: "Alice",
    aliases: null,
    excludedAliases: null,
    readings: null,
    summary: null,
    content: "{}",
    icon: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    version: 0,
    ...overrides,
  };
}

function paths(entries: CodexEntry[]): string[] {
  return serializeCodexEntries(entries, DEFAULT_ZIP_EXPORT_SETTINGS).map(
    (file) => file.path,
  );
}

it("Markdown の front matter に概要の平文を JSON エスケープして出力する", () => {
  const plain = "テストの概要\n一行目";
  const [file] = serializeCodexEntries(
    [fakeEntry({ summary: summaryDocFromPlain(plain) })],
    DEFAULT_ZIP_EXPORT_SETTINGS,
  );

  expect(file.content.split("\n")).toContain(
    `summary: ${JSON.stringify(plain)}`,
  );
});

describe("serializeCodexEntries の Notes", () => {
  beforeAll(installSnippetBodyReader);

  function notesSection(notes: string | null) {
    const [file] = serializeCodexEntries(
      [fakeEntry({ notes })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    return file.content.split("\n## Notes\n\n")[1];
  }

  it("出典付きの doc を装飾・改行・段落を保った Markdown にする", () => {
    const schema = centralSchema();
    const mark = schema.mark("authorship", {
      source: "ai",
      model: "MARK_MODEL",
      chatMessageId: "MARK_CHAT",
      traceId: "MARK_TRACE",
      timestamp: "MARK_TS",
    });
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, [
        schema.text("調査", [mark, schema.mark("bold")]),
        schema.node("hardBreak"),
        schema.text("続き", [mark]),
      ]),
      schema.node("paragraph", null, [schema.text("二段落目", [mark])]),
    ]);
    expect(notesSection(JSON.stringify(doc))).toBe(
      "**調査**  \n続き\n\n二段落目\n",
    );
  });

  it("content のない doc は Notes 節を出さない", () => {
    const [file] = serializeCodexEntries(
      [fakeEntry({ notes: '{"type":"doc"}' })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content.split("---\n").at(-1)).toBe("\n");
  });

  it("消去後に残る空段落だけなら Notes 見出しも出さない", () => {
    const [file] = serializeCodexEntries(
      [fakeEntry({ notes: '{"type":"doc","content":[{"type":"paragraph"}]}' })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    expect(file.content).not.toContain("## Notes");
    expect(file.content).not.toContain("<p></p>");
  });

  it("本文に挟まれた空段落は Markdown に残す", () => {
    expect(notesSection(summaryDocFromPlain("前\n\n後"))).toBe(
      "前\n\n<p></p>\n\n後\n",
    );
  });

  it.each([
    '{"type":"doc","content":{}}',
    '{"type":"doc","content":[{"type":"paragraph","content":null}]}',
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text"}]}]}',
    '{"type":"doc","content":[{"type":"paragraph","text":"残す"}]}',
    '  {"type":"doc","content":[{"type":"heading","attrs":{"level":-1}}]}  ',
  ])("形が壊れた doc や変換が例外になる doc は原文を残す: %s", (raw) => {
    expect(notesSection(raw)).toBe(`${raw}\n`);
  });

  it("doc 以外は前後の空白だけを取り、空白だけの doc と未設定は節を出さない", () => {
    expect(notesSection(" メモ ")).toBe("メモ\n");
    expect(notesSection('{"type":"other"}')).toBe('{"type":"other"}\n');
    expect(notesSection(" {壊れた値 ")).toBe("{壊れた値\n");
    expect(notesSection(null)).toBeUndefined();
    expect(notesSection(summaryDocFromPlain("   "))).toBeUndefined();
  });
});

describe("serializeCodexEntries の本文", () => {
  it("「{」で始まる平文の本文は、写しを止めない", () => {
    expect(() =>
      serializeCodexEntries(
        [fakeEntry({ content: "{主人公}は走った" })],
        DEFAULT_ZIP_EXPORT_SETTINGS,
      ),
    ).not.toThrow();
  });

  function bodyOf(content: string): string {
    const [file] = serializeCodexEntries(
      [fakeEntry({ content })],
      DEFAULT_ZIP_EXPORT_SETTINGS,
    );
    // frontmatter の後が本文
    return file.content.split("\n---\n")[1];
  }

  it.each([
    "城の地下には扉がある。",
    "{主人公}は走った",
    '{"name":"設定メモ"}',
    "<主人公>は走った",
  ])("doc でも保存済み HTML でもない本文は、文字をそのまま出す: %s", (body) => {
    expect(bodyOf(body)).toBe(`${body}\n`);
  });

  it("保存済み HTML の本文は、段落と書式を読んで出す", () => {
    expect(bodyOf("<p>城の<strong>地下</strong></p><p>扉がある。</p>")).toBe(
      "城の**地下**\n\n扉がある。\n",
    );
  });

  it("描画できない doc の本文は、写しを止める", () => {
    expect(() =>
      serializeCodexEntries(
        [fakeEntry({ content: '{"type":"doc","content":[null]}' })],
        DEFAULT_ZIP_EXPORT_SETTINGS,
      ),
    ).toThrow();
  });
});

describe("serializeCodexEntries のフォルダ名", () => {
  it.each([
    ["character", "character"],
    ["登場 人物", "登場 人物"],
    ["sci-fi_v2", "sci-fi_v2"],
  ])("ファイル名に使える type はそのまま使う: %s", (type, folder) => {
    expect(paths([fakeEntry({ type })])).toEqual([`codex/${folder}/Alice.md`]);
  });

  it.each([
    ["人物/組織", "人物_組織"],
    ["a\\b", "a_b"],
    ["what?", "what_"],
    ["..", "untitled"],
    ["CON", "CON_"],
  ])(
    "ファイル名に使えない type は項目名と同じ規則で整える: %s",
    (type, folder) => {
      expect(paths([fakeEntry({ type })])).toEqual([
        `codex/${folder}/Alice.md`,
      ]);
    },
  );

  it("type が空なら misc に入れる", () => {
    expect(paths([fakeEntry({ type: "" })])).toEqual(["codex/misc/Alice.md"]);
  });

  it("整えた後に同じフォルダになる type の同名項目は、別のファイルにする", () => {
    expect(
      paths([
        fakeEntry({ id: "cx-1", type: "a/b" }),
        fakeEntry({ id: "cx-2", type: "a:b" }),
      ]),
    ).toEqual(["codex/a_b/Alice.md", "codex/a_b/Alice-2.md"]);
  });
});
