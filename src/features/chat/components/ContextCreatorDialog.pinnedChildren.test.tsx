// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { invoke } from "@/lib/tauri";
import { listPinnedCodexEntries, pinCodexEntry } from "../chatApi";
import { useChatStore } from "../chatStore";
import { runContextCreator } from "../contextCreatorApi";
import { useChatPinsController } from "../useChatPinsController";
import { ContextBar } from "./ContextBar";

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

vi.mock("../contextCreatorApi", () => ({ runContextCreator: vi.fn() }));

const sessionId = "session";
let browser: PersistentBrowserMock | undefined;

afterEach(() => {
  cleanup();
  useChatStore.setState({ activeSessionId: null });
  browser?.close();
});

function ContextWithPins() {
  const pins = useChatPinsController({
    isActive: true,
    activeSessionId: sessionId,
    pinsVersion: 0,
    allCodexEntries: [],
    ensureSession: async () => sessionId,
    removeEntryFromAuto: () => {},
    excludeEntryFromAuto: () => false,
    clearAutoExclusion: () => {},
    refreshContextLayers: async () => {},
  });
  return (
    <ContextBar
      canUseCreator
      pinnedEntries={pins.pinnedEntries}
      pinnedCodexIds={pins.pinnedIds}
      pinnedSnippetIds={pins.pinnedSnippetIds}
      onPin={pins.handlePin}
      onPinBatch={pins.handlePinBatch}
      onReturnToAuto={pins.handleReturnToAuto}
      onRemove={pins.handleRemoveEntry}
      onRemoveAuto={pins.handleRemoveAuto}
      onPinEntry={pins.handlePin}
      onUnpinEntry={pins.handleUnpin}
      onTogglePinChildren={pins.handleTogglePinChildren}
      previewAuthorityKey={sessionId}
      contextTokenCount={0}
      contextLayers={[]}
      systemPrompt=""
      model=""
    />
  );
}

it("候補を表示した後に保存された手動ピンは、候補を追加しても子項目を含めたまま残る", async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  vi.mocked(invoke).mockImplementation(browser.invoke);
  await invoke("db_execute", {
    sql: "INSERT INTO chat_sessions (id, project_id) VALUES (?, 'default-project')",
    params: [sessionId],
    method: "run",
  });
  await invoke("db_execute", {
    sql: `INSERT INTO codex_entries (id, project_id, type, name, parent_id) VALUES
          ('parent', 'default-project', 'character', 'アリス', NULL),
          ('child', 'default-project', 'character', 'アリスの子項目', 'parent'),
          ('new', 'default-project', 'character', 'ボブ', NULL)`,
    params: [],
    method: "run",
  });
  useChatStore.setState({ activeSessionId: sessionId });
  vi.mocked(runContextCreator).mockImplementationOnce(
    async (_instruction, pinnedIds) =>
      [
        { id: "parent", name: "アリス" },
        { id: "new", name: "ボブ" },
      ].map((entry) => ({
        ...entry,
        type: "character",
        summary: "",
        reason: "relevant",
        alreadyPinned: pinnedIds.includes(entry.id),
      })),
  );

  const user = userEvent.setup();
  render(<ContextWithPins />);
  await user.click(screen.getByRole("button", { name: "AIコンテキスト提案" }));
  const input = screen.getByPlaceholderText(
    "コンテキストに追加するものを指示...",
  );
  await user.type(input, "登場人物{Enter}");
  const add = await screen.findByRole("button", { name: "選択を追加 (2)" });

  // 候補を表示してから別の操作で同じ項目を手動ピン留めする。
  await pinCodexEntry(sessionId, "parent", true, "manual", "codex");
  expect(await listPinnedCodexEntries(sessionId)).toMatchObject([
    { id: "parent", pinSource: "manual", withChildren: true },
  ]);
  await user.click(add);
  await waitFor(() => expect(input).not.toBeInTheDocument());

  const pins = await listPinnedCodexEntries(sessionId);
  expect(pins.find((pin) => pin.id === "new")).toMatchObject({
    pinSource: "manual",
    withChildren: false,
  });
  expect(pins.find((pin) => pin.id === "parent")).toMatchObject({
    pinSource: "manual",
    withChildren: true,
  });
});
