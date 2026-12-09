import { db } from "@/db/client";
import { codexEntries, projects } from "@/db/schema";
import { createBrowserMock } from "@/lib/browser-mock";
import { installBrowserMock } from "@/lib/tauri";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { beforeAll, expect, it } from "vitest";
import { searchCodexEntries } from "./search";

beforeAll(async () => {
  installBrowserMock(
    await createBrowserMock({ allowProtectedWriterTestFixtures: true }),
  );
  const projectId = "unscoped-search";
  await db.insert(projects).values({ id: projectId, title: "Test" });
  const split = JSON.stringify({
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "ab", marks: [{ type: "bold" }] },
          { type: "text", text: "c" },
        ],
      },
    ],
    type: "doc",
  });
  await db.insert(codexEntries).values(
    [
      { id: "split", name: "One", summary: split, notes: "Test notes" },
      { id: "doc", name: "Two", summary: summaryDocFromPlain("Abc") },
      { id: "both", name: "abc", summary: split },
      { id: "plain", name: "Three", summary: "test abc" },
      { id: "broken", name: "Four", summary: '{"test":"É"' },
      { id: "null", name: "Five", summary: null },
    ].map((row) => ({ ...row, projectId, type: "character" })),
  );
});

it("appends document text matches after SQL hits, once per id, with full entities", async () => {
  const rows = await searchCodexEntries("A_C");
  expect(rows.map(({ id }) => id)).toEqual(["both", "plain", "split", "doc"]);
  expect(rows[2]?.notes).toBe("Test notes");
});

it("ignores document keys but still searches malformed JSON as literal text", async () => {
  for (const key of ["paragraph", "type", "content"]) {
    expect(await searchCodexEntries(key)).toEqual([]);
  }
  expect((await searchCodexEntries('"É"')).map(({ id }) => id)).toEqual([
    "broken",
  ]);
  expect(await searchCodexEntries('"é"')).toEqual([]);
});
