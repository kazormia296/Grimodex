// @vitest-environment happy-dom
import "./ConnectionsEntry";
import "./RelationClassifyDialog";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useWorkspaceStore } from "@/features/workspace/store";
import { CodexManagementPanel } from "../CodexManagementPanel";
import { useCodexStore } from "../codexStore";
import type { CodexEntry } from "../api";

const io = vi.hoisted(() => ({
  targets: vi.fn(),
  dispatch: vi.fn(),
  audit: vi.fn(),
}));
vi.unmock("@tanstack/react-virtual");
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("../api", async (original) => ({
  ...(await original<typeof import("../api")>()),
  listCodexEntries: async () => entries,
  listCodexMatchTargets: io.targets,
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
  listCodexRelations: async () =>
    ["師弟", "友人"].map((label) => ({
      id: label,
      label,
      relationType: "custom",
      fromCodexId: entries[0].id,
      toCodexId: entries[1].id,
      version: 1,
      category: null,
      categorySource: null,
    })),
}));
vi.mock("@/features/project/api", async (original) => ({
  ...(await original<typeof import("@/features/project/api")>()),
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: () => ({ presentation: "enabled" }),
}));
vi.mock("@/features/ai-policy/policyGuard", async (original) => ({
  ...(await original<typeof import("@/features/ai-policy/policyGuard")>()),
  blockIfPolicyOff: () => false,
  isAiFeatureBlockedByPolicy: () => false,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: io.audit,
  cancelAiAuditExecution: vi.fn(),
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  skipAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: (
    cmd: string,
    args: unknown,
    guard?: { allow: () => boolean; cancelledValue: unknown },
  ) => {
    if (cmd !== "send_chat_message") return Promise.resolve();
    return guard && !guard.allow() ? guard.cancelledValue : io.dispatch(args);
  },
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
const title = "関係の名前を分類する";
const send = "この名前を AI に送る";
const omitted = "この回は送らない 友人";

beforeEach(() => {
  publishCurrentProjectId("p");
  useWorkspaceStore.setState({ activeWorkspacePath: "workspace" });
  useAiSettingsStore.setState({
    settings: {
      ...DEFAULT_AI_SETTINGS,
      provider: "openrouter",
      model: "default",
    },
  });
  useCodexStore.getState().resetForProject();
  useCodexStore.getState().setSort("category");
  io.targets.mockReset().mockResolvedValue(entries);
  io.audit
    .mockReset()
    .mockImplementation(async (input) => ({ ...input, executionId: "exec" }));
  io.dispatch.mockReset().mockResolvedValue({
    blocks: [{ type: "text", content: '{"assignments":[]}' }],
    inputTokens: 10,
    outputTokens: 2,
    stopReason: "end_turn",
  });
});
afterEach(() => {
  cleanup();
  publishCurrentProjectId(null);
});

async function prepare() {
  const user = userEvent.setup();
  render(<CodexManagementPanel />);
  await user.click(await screen.findByTestId("codex-entry-entry-0"));
  await user.click(await screen.findByTestId("detail-tab-relations"));
  const detail = screen.getByTestId("codex-detail-panel");
  const input = screen.getByTestId("codex-typed-relation-label");
  await user.type(input, "幼なじみ");
  await user.click(await screen.findByRole("button", { name: title }));
  const dialog = await screen.findByRole("dialog", { name: title });
  const choice = await within(dialog).findByRole("checkbox", { name: omitted });
  await user.click(choice);
  expect(choice).toBeChecked();
  act(() => useCodexStore.setState({ completionTargetsProjectId: null }));
  return { detail, input, dialog, choice };
}

const submit = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: send }));
  });

function checkSelection() {
  expect(io.dispatch).toHaveBeenCalledTimes(1);
  const content = io.dispatch.mock.calls[0][0].messages[0].content;
  expect(content).toContain("師弟");
  expect(content).not.toContain("友人");
}

it("関係の分類：小窓と詳細の入力欄", async () => {
  const { detail, input, dialog, choice } = await prepare();
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  io.targets.mockClear().mockImplementationOnce(async () => {
    await hold;
    return entries;
  });
  try {
    await submit();
    expect(io.dispatch).not.toHaveBeenCalled();
    expect(io.targets).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: title })).toBe(dialog);
    expect(within(dialog).getByRole("checkbox", { name: omitted })).toBe(
      choice,
    );
    expect(choice).toBeChecked();
    expect(screen.getByTestId("codex-detail-panel")).toBe(detail);
    expect(screen.getByTestId("codex-typed-relation-label")).toBe(input);
    expect(input).toHaveValue("幼なじみ");
  } finally {
    await act(async () => finish());
  }
  checkSelection();
});

it("関係の分類：確認の案内と再選択", async () => {
  const { dialog } = await prepare();
  io.targets.mockRejectedValueOnce(new Error());
  await submit();
  expect(io.dispatch).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: title })).toBe(dialog);
  expect(within(dialog).getByRole("alert")).toHaveTextContent(
    "除外の設定を確かめられないため、送りませんでした。",
  );
  const refresh = within(dialog).getByRole("button", { name: title });
  expect(refresh).toBeEnabled();
  fireEvent.click(refresh);
  expect(
    await within(dialog).findByRole("checkbox", { name: omitted }),
  ).toBeChecked();
  await submit();
  checkSelection();
});
