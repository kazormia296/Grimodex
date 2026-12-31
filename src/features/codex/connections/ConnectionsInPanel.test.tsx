// @vitest-environment happy-dom
import "./ConnectionsEntry";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useWorkspaceStore } from "@/features/workspace/store";
import { CodexManagementPanel } from "../CodexManagementPanel";
import { useCodexStore } from "../codexStore";
import type { CodexEntry } from "../api";

const targets = vi.hoisted(() => vi.fn());
vi.unmock("@tanstack/react-virtual");
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  listCodexEntries: async () => entries,
  listCodexMatchTargets: targets,
  getCodexEntry: async () => entries[0],
  listCodexContextSnapshot: async () => ({ entries, phases: [] }),
}));
vi.mock("../typeApi", async (original) => ({
  ...(await original<typeof import("../typeApi")>()),
  ensureBuiltinTypes: async () => {},
  listCodexTypes: async () => [{ slug: "character", label: "人物" }],
}));
vi.mock("../tagApi", () => ({
  listEntryTags: async () => [],
  listCodexTags: async () => [],
}));
vi.mock("../phaseApi", () => ({
  listPhasesByEntry: async () => [],
  listDetailOverridesByPhaseIds: async () => [],
}));
vi.mock("../relationApi", () => ({ listDismissedRelationIds: async () => [] }));
vi.mock("../codexRelationApi", () => ({
  listCodexRelationsForEntry: async () => [],
  listCodexRelations: async () => [
    {
      id: "link",
      label: "友人",
      relationType: "custom",
      directionality: "directed",
      fromCodexId: entries[0].id,
      toCodexId: entries[1].id,
    },
  ],
}));
vi.mock("./connectionsChatBridge", () => ({
  resolveConnectionsHiddenEntryIds: async () => new Set(),
}));
vi.mock("./readRelationRecordIds", () => ({
  readRelationRecordIds: async () => [],
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ language: "ja" }),
}));

const entries: CodexEntry[] = ["アリス", "ミナ"].map((name, i) => ({
  id: `entry-${i}`,
  projectId: "p",
  parentId: null,
  type: "character",
  name,
  summary: "",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 1,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
}));
const title = "つながりを調べる";

beforeEach(() => {
  publishCurrentProjectId("p");
  useWorkspaceStore.setState({ activeWorkspacePath: "workspace" });
  useCodexStore.getState().resetForProject();
  useCodexStore.getState().setSort("category");
  targets.mockReset().mockResolvedValue(entries);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
});

async function prepare(fail = false) {
  const user = userEvent.setup();
  render(<CodexManagementPanel />);
  await user.click(await screen.findByTestId("codex-entry-entry-0"));
  await user.click(await screen.findByTestId("detail-tab-relations"));
  const detail = screen.getByTestId("codex-detail-panel");
  const input = screen.getByTestId("codex-typed-relation-label");
  await user.type(input, "幼なじみ");
  act(() => useCodexStore.setState({ completionTargetsProjectId: null }));
  const row = screen.getByTestId("codex-entry-entry-0");
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  targets.mockClear().mockImplementationOnce(async () => {
    await hold;
    if (fail) throw new Error();
    return entries;
  });
  const check = () => {
    expect(screen.getByTestId("codex-detail-panel")).toBe(detail);
    expect(screen.getByTestId("codex-typed-relation-label")).toBe(input);
    expect(input).toHaveValue("幼なじみ");
    expect(screen.getByTestId("codex-entry-entry-0")).toBe(row);
    expect(screen.queryByTestId("codex-list-loading")).toBeNull();
    expect(screen.queryByTestId("codex-category-list-loading")).toBeNull();
  };
  try {
    await user.click(await screen.findByRole("button", { name: title }));
    const dialog = await screen.findByRole("dialog", { name: title });
    expect(targets).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("status")).toHaveTextContent("読み込み中…");
    check();
    return { user, dialog, check };
  } finally {
    await act(async () => finish());
  }
}

it("小窓の読込中も一覧と詳細の入力欄を保つ", async () => {
  await prepare();
});

it("相手を調べて閉じても一覧と詳細の入力欄を保つ", async () => {
  const { user, dialog, check } = await prepare();
  check();
  await user.type(within(dialog).getByRole("textbox"), "ミナ");
  await user.click(within(dialog).getByRole("button", { name: /ミナ/ }));
  await within(dialog).findByText("直接つながっている");
  check();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: title })).toBeNull();
  check();
});

it("読込失敗は小窓だけで案内し一覧と詳細の入力欄を保つ", async () => {
  const error = vi.spyOn(toast, "error");
  const { dialog, check } = await prepare(true);
  await within(dialog).findByText(
    "内容を確かめられませんでした。もう一度お試しください",
  );
  check();
  expect(error).not.toHaveBeenCalled();
});
