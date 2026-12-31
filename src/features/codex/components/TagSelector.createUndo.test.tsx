// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { db } from "@/db/client";
import { codexEntryTags } from "@/db/schema";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { applyEntityTagChange } from "../entityTagChanges";
import { listCodexTags, listEntryTags } from "../tagApi";
import { TagSelector } from "./TagSelector";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: PersistentBrowserMock | undefined;

afterEach(() => {
  cleanup();
  useGlobalHistoryStore.getState().clear();
  browser?.close();
});

it("タグを作って付けた操作を取り消しても、別の項目に後から付けたタグは残る", async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  await invoke("db_execute", {
    sql: `INSERT INTO codex_entries (id, project_id, type, name) VALUES
          ('first', 'default-project', 'character', 'First'),
          ('second', 'default-project', 'character', 'Second')`,
    params: [],
    method: "run",
  });
  // migrate.rs の外部キーと同様に、SQLite が定義削除を紐づけへ連鎖させる。
  const foreignKeys = await invoke<{ rows: unknown[] }>("db_execute", {
    sql: "PRAGMA foreign_key_list(codex_entry_tags)",
    params: [],
    method: "all",
  });
  expect(foreignKeys.rows).toContainEqual(
    expect.objectContaining({
      table: "codex_tags",
      from: "tag_id",
      on_delete: "CASCADE",
    }),
  );

  const user = userEvent.setup();
  const onTagsChange = vi.fn();
  render(
    <TagSelector
      entityKind="codex"
      entryId="first"
      entryType="character"
      projectId="default-project"
      selectedTags={[]}
      onTagsChange={onTagsChange}
    />,
  );
  await user.click(screen.getByRole("button", { name: "+ タグを追加" }));
  await user.click(screen.getByRole("button", { name: "+ 新規作成" }));
  await user.type(screen.getByPlaceholderText("タグ名"), "shared{Enter}");

  const history = useGlobalHistoryStore.getState;
  await waitFor(() => expect(history().past).toHaveLength(1));
  const firstTags = await listEntryTags("first");
  expect(firstTags.map((tag) => tag.name)).toEqual(["shared"]);
  const [tag] = firstTags;

  // 別ウィンドウで同じタグを付ける。その操作は元の窓の履歴に入らない。
  expect(
    await applyEntityTagChange("codex", "second", { add: [tag.id] }),
  ).toMatchObject({ version: 1 });
  expect(await listEntryTags("second")).toEqual([tag]);

  await act(async () => history().undo());

  expect(await listEntryTags("first")).toEqual([]);
  const otherLinks = await db
    .select({ tagId: codexEntryTags.tagId })
    .from(codexEntryTags)
    .where(eq(codexEntryTags.entryId, "second"));
  expect({
    otherEntry: otherLinks.map((link) => link.tagId),
    definitions: (await listCodexTags("default-project")).map(
      (entryTag) => entryTag.id,
    ),
  }).toEqual({ otherEntry: [tag.id], definitions: [tag.id] });

  // 別の窓が元の項目にも付け直した後の「やり直し」は何も足さないので、
  // 続く「取り消し」は、その付け直しを外さない。
  await applyEntityTagChange("codex", "first", { add: [tag.id] });
  await act(async () => history().redo());
  await act(async () => history().undo());

  expect(await listEntryTags("first")).toEqual([tag]);
  expect(await listEntryTags("second")).toEqual([tag]);
});
