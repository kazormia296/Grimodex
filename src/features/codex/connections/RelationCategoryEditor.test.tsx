// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { CodexEntry } from "../api";
import { CodexTypedRelationsSection } from "../components/CodexTypedRelationsSection";
import "./RelationCategoryEditor";

const io = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (select: (state: { entries: [] }) => unknown) =>
    select({ entries: [] }),
}));
vi.mock("../CodexEntityRelationReviewDialog", () => ({
  CodexEntityRelationReviewDialog: () => null,
}));
vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => "project",
  getProjectRevision: () => 1,
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    getState: () => ({
      workspaceOpenRevision: 1,
      workspaceSwitchInProgress: false,
    }),
  },
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelationsForEntry: io.read,
  listCodexRelations: io.read,
  setCodexRelationCategories: io.write,
  createCodexRelation: vi.fn(),
  deleteCodexRelation: vi.fn(),
  findCodexRelationExact: vi.fn(),
}));

const entry = { id: "self", projectId: "project" } as CodexEntry;
const row = {
  id: "edge",
  projectId: "project",
  fromCodexId: "self",
  toCodexId: "other",
  label: "姉妹",
  category: "家族",
  categorySource: "human",
  version: 1,
};
const button = (name: string) => screen.getByRole("button", { name });
async function openEditor() {
  fireEvent.click(await screen.findByRole("button", { name: "分類を変える" }));
  return screen.findByLabelText("分類");
}

beforeEach(() => {
  io.read.mockReset().mockResolvedValue([row]);
  io.write
    .mockReset()
    .mockResolvedValue({ appliedIds: [row.id], skippedIds: [] });
  render(<CodexTypedRelationsSection entry={entry} />);
});
afterEach(cleanup);

it.each(["保存", "未分類にする"])("分類の照合と書込み：%s", async (name) => {
  fireEvent.change(await openEditor(), { target: { value: "親類" } });
  io.read.mockResolvedValue([{ ...row, category: "親族", version: 2 }]);
  fireEvent.click(button(name));
  const next = await waitFor(() => {
    expect(screen.getByText("親族", { selector: "bdi" })).toBeInTheDocument();
    const action = screen.queryByRole("button", { name });
    if (action) expect(action).toBeEnabled();
    return action;
  });
  if (next) await act(async () => next.click());
  expect(io.write).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("分類")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("分類できませんでした。");
  expect(await openEditor()).toHaveValue("親類");
  expect(screen.getByText("親族", { selector: "bdi" })).toBeInTheDocument();
  await act(async () => button("保存").click());
  expect(io.write).toHaveBeenCalledExactlyOnceWith("project", "human", [
    { id: row.id, baseVersion: 2, category: "親類" },
  ]);
  expect(screen.queryByLabelText("分類")).toBeNull();
  expect(await openEditor()).toHaveValue("親族");
});

it("付けた人の照合と候補の再取得", async () => {
  fireEvent.change(await openEditor(), { target: { value: "親類" } });
  io.read.mockResolvedValue([{ ...row, categorySource: "ai" }]);
  await act(async () => button("保存").click());
  expect(screen.getByText("AI が付けた分類")).toBeInTheDocument();
  io.read.mockRejectedValueOnce(new Error());
  await act(async () => button("分類を変える").click());
  expect(screen.queryByLabelText("分類")).toBeNull();
  expect(await openEditor()).toHaveValue("親類");
  fireEvent.click(button("キャンセル"));
  expect(await openEditor()).toHaveValue("家族");
});

it.each([true, false])("分類欄の Enter：repeat %s", async (repeat) => {
  const input = await openEditor();
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    repeat,
    bubbles: true,
    cancelable: true,
  });
  fireEvent(input, event);
  expect(event.defaultPrevented).toBe(repeat);
});
