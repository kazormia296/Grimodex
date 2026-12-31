import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { CodexEntry } from "../api";

const io = vi.hoisted(() => ({
  list: vi.fn(),
  edit: vi.fn(),
  store: { entries: [] },
}));
vi.mock("./connectionsAvailability", () => ({
  CODEX_CONNECTIONS_UI_ENABLED: true,
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (select: (state: typeof io.store) => unknown) =>
    select(io.store),
}));
vi.mock("../CodexEntityRelationReviewDialog", () => ({
  CodexEntityRelationReviewDialog: () => null,
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelationsForEntry: io.list,
  createCodexRelation: vi.fn(),
  deleteCodexRelation: vi.fn(),
  findCodexRelationExact: vi.fn(),
}));
vi.mock("../relationClassify/editRelationCategory", () => ({
  editRelationCategory: io.edit,
  listCategoryNames: async () => ["家族", "親族"],
}));
import { CodexTypedRelationsSection } from "../components/CodexTypedRelationsSection";

const entry = {
  id: "self",
  projectId: "project",
  name: "主人公",
} as CodexEntry;
const row = {
  id: "edge",
  projectId: "project",
  fromCodexId: "self",
  toCodexId: "other",
  label: "姉妹",
  category: "家族",
  categorySource: "human",
};
beforeEach(async () => {
  await page.viewport(720, 800);
  io.list.mockReset().mockResolvedValue([row]);
  io.edit.mockReset();
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

it("関係の各行から、候補を見て作者の分類を外せる", async () => {
  io.edit.mockResolvedValue({ updated: ["edge"], pending: 0 });
  render(<CodexTypedRelationsSection entry={entry} />);
  expect(
    await screen.findByText("自分で付けた分類", {}, { timeout: 8000 }),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "分類を変える" }));
  const input = (await screen.findByLabelText("分類")) as HTMLInputElement;
  expect(input.value).toBe("家族");
  expect(Array.from(input.list!.options, (option) => option.value)).toEqual([
    "家族",
    "親族",
  ]);
  io.list.mockResolvedValue([{ ...row, category: null, categorySource: null }]);
  await userEvent.click(screen.getByRole("button", { name: "未分類にする" }));
  await screen.findByText("未分類");
  expect(io.edit).toHaveBeenCalledExactlyOnceWith(
    "project",
    ["edge"],
    null,
    undefined,
  );
});

it("作者の変更が失敗したら通知して一覧を読み直す", async () => {
  io.edit.mockRejectedValue(new Error("conflict"));
  render(<CodexTypedRelationsSection entry={entry} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "分類を変える" }),
  );
  await screen.findByLabelText("分類");
  await userEvent.keyboard("Family");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(io.list).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "分類できませんでした。",
  );
  expect(screen.getByText("家族", { selector: "bdi" })).toBeInTheDocument();
});
