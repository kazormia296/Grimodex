import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserMock } from "@/lib/browser-mock";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "default-project",
}));

import { exportCodexJson } from "./exportUtils";

let browser: Awaited<ReturnType<typeof createBrowserMock>>;

async function insertEntry(id: string, summary: string | null) {
  await browser.invoke("db_execute", {
    sql: "INSERT INTO codex_entries (id, project_id, type, name, aliases, summary, content) VALUES (?, 'default-project', 'character', ?, '[]', ?, '{}')",
    params: [id, id, summary],
    method: "run",
  });
}

async function exportedSummaries(): Promise<Record<string, string>> {
  const entries = JSON.parse(await exportCodexJson()) as {
    id: string;
    summary: string;
  }[];
  return Object.fromEntries(entries.map((e) => [e.id, e.summary]));
}

beforeEach(async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  invokeMock.mockImplementation((command, args) =>
    browser.invoke(command as string, args as Record<string, unknown>),
  );
});

afterEach(() => {
  browser.close();
  invokeMock.mockReset();
});

describe("exportCodexJson", () => {
  it("文書の形で保存された概要を平文で書き出す", async () => {
    await insertEntry(
      "document",
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "港町の" },
              {
                type: "text",
                text: "灯台守",
                marks: [{ type: "authorship", attrs: { source: "ai" } }],
              },
            ],
          },
          {
            type: "paragraph",
            content: [{ type: "text", text: "左利き" }],
          },
        ],
      }),
    );

    await expect(exportedSummaries()).resolves.toEqual({
      document: "港町の灯台守\n左利き",
    });
  });

  it("平文・未設定・文書でない JSON の概要は、保存された文字のまま書き出す", async () => {
    await insertEntry("plain", "港町の灯台守\n左利き");
    await insertEntry("unset", null);
    await insertEntry("json-text", '{"role":"灯台守"}');

    await expect(exportedSummaries()).resolves.toEqual({
      plain: "港町の灯台守\n左利き",
      unset: "",
      "json-text": '{"role":"灯台守"}',
    });
  });
});
