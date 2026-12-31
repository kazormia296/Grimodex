import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserMock } from "@/lib/browser-mock";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "default-project",
}));

import { exportCodexJson, prepareCodexExport } from "./exportUtils";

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
  it("別名が文字列配列でない項目だけを報告し、正常な項目は元の形式で残す", async () => {
    for (const [id, aliases] of Object.entries({
      broken: "[",
      unset: null,
      mixed: '["別名",1]',
      object: "{}",
      jsonNull: "null",
      empty: "",
      valid: '["灯台守","守り人"]',
    })) {
      await browser.invoke("db_execute", {
        sql: "INSERT INTO codex_entries (id, project_id, type, name, aliases) VALUES (?, 'default-project', 'lore', ?, ?)",
        params: [id, `項目-${id}`, aliases],
        method: "run",
      });
    }

    const { json, skipped, count } = await prepareCodexExport();
    expect(count).toBe(2);
    expect(JSON.parse(json)).toEqual(
      expect.arrayContaining([
        {
          id: "unset",
          name: "項目-unset",
          type: "伝承",
          aliases: [],
          summary: "",
        },
        {
          id: "valid",
          name: "項目-valid",
          type: "伝承",
          aliases: ["灯台守", "守り人"],
          summary: "",
        },
      ]),
    );
    expect(JSON.parse(json)).toHaveLength(2);
    expect(skipped).toHaveLength(5);
    expect(skipped).toEqual(
      expect.arrayContaining(
        ["broken", "mixed", "object", "jsonNull", "empty"].map((id) => ({
          id,
          name: `項目-${id}`,
        })),
      ),
    );
  });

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
