import { describe, it, expect } from "vitest";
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
