// @vitest-environment happy-dom
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { TermDictionaryTab } from "./TermDictionaryTab";
import {
  insertTermDictionaryEntry,
  listTermDictionaryEntries,
} from "./termDictionaryRepository";
import { useTermDictionaryStore } from "./termDictionaryStore";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

let browser: PersistentBrowserMock | undefined;

afterEach(() => {
  cleanup();
  useTermDictionaryStore.getState().resetForProject();
  browser?.close();
});

it("編集中に一覧で OFF にした用語は、メモを保存しても OFF のまま残る", async () => {
  browser = await createBrowserMock();
  vi.mocked(invoke).mockImplementation(browser.invoke);
  const projectId = "default-project";
  // browser-mock の辞書命令は lint_terms.rs と同じ列を SQLite で更新する。
  await insertTermDictionaryEntry(projectId, {
    id: "term",
    preferred: "ウェブ",
    variants: ["ウエブ"],
    severity: "warning",
    note: null,
    enabled: true,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
  });

  const user = userEvent.setup();
  render(<TermDictionaryTab />);
  await user.click(await screen.findByRole("button", { name: "ウェブ" }));
  const row = screen.getByRole("row", { name: /ウェブ/ });
  const toggle = within(row).getByRole("checkbox");
  expect(toggle).toBeChecked();
  await user.click(toggle);
  await waitFor(() => expect(toggle).not.toBeChecked());
  expect(await listTermDictionaryEntries(projectId)).toMatchObject([
    { enabled: false },
  ]);

  await user.type(screen.getByLabelText("メモ（任意）"), "表記を統一する");
  await user.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(
      screen.queryByRole("heading", { name: "エントリを編集" }),
    ).not.toBeInTheDocument(),
  );

  expect(await listTermDictionaryEntries(projectId)).toMatchObject([
    { id: "term", note: "表記を統一する", enabled: false },
  ]);
});
