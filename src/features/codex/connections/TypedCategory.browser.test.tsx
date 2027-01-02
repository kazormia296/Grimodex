import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import type { CodexEntry } from "../api";
import { notifyCodexRelationsChanged } from "../codexRelationEvents";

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
  io.edit.mockResolvedValue(undefined);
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
  expect(io.edit).toHaveBeenCalledExactlyOnceWith("project", "edge", null, {
    category: "家族",
    source: "human",
  });
});

it("作者の変更が失敗したら通知して一覧を読み直す", async () => {
  io.edit.mockRejectedValue(new Error("conflict"));
  render(<CodexTypedRelationsSection entry={entry} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "分類を変える" }),
  );
  const input = await screen.findByLabelText("分類");
  await userEvent.keyboard("Family");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(io.list).toHaveBeenCalledTimes(2));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "分類できませんでした。",
  );
  expect(screen.getByText("家族", { selector: "bdi" })).toBeInTheDocument();
  await waitFor(() => expect(input).toBeEnabled());
  expect(screen.getByLabelText("分類")).toBe(input);
  expect(input).toHaveValue("Family");
});

it.each(["保存", "未分類にする"])("分類の再確認：%s", async (action) => {
  io.edit.mockRejectedValueOnce(new Error());
  render(<CodexTypedRelationsSection entry={entry} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "分類を変える" }),
  );
  await screen.findByLabelText("分類");
  await userEvent.keyboard("Family");
  io.list.mockResolvedValue([{ ...row, category: "親族" }]);
  await userEvent.dblClick(screen.getByRole("button", { name: action }));
  await screen.findByText("親族", { selector: "bdi" });
  expect(io.edit).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText("分類")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("分類できませんでした。");
  const edit = screen.getByRole("button", { name: "分類を変える" });
  expect(edit).not.toHaveFocus();
  await userEvent.click(edit);
  expect(await screen.findByLabelText("分類")).toHaveValue("Family");
  io.edit.mockClear();
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(io.edit).toHaveBeenCalledExactlyOnceWith("project", "edge", "Family", {
    category: "親族",
    source: "human",
  });
});

it("分類の再確認：入力なし", async () => {
  io.edit.mockRejectedValueOnce(new Error());
  render(<CodexTypedRelationsSection entry={entry} />);
  await userEvent.click(
    await screen.findByRole("button", { name: "分類を変える" }),
  );
  await screen.findByLabelText("分類");
  io.list.mockResolvedValue([{ ...row, category: "親族" }]);
  await userEvent.click(screen.getByRole("button", { name: "未分類にする" }));
  await screen.findByText("親族", { selector: "bdi" });
  await userEvent.click(screen.getByRole("button", { name: "分類を変える" }));
  expect(await screen.findByLabelText("分類")).toHaveValue("親族");
});

it.each(["成功", "失敗"])(
  "編集開始時の値と入力の保持：再取得の%s",
  async (mode) => {
    io.edit.mockRejectedValueOnce(new Error()).mockResolvedValueOnce(undefined);
    render(<CodexTypedRelationsSection entry={entry} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "分類を変える" }),
    );
    const input = await screen.findByLabelText("分類");
    await userEvent.keyboard("Family");
    io.list.mockResolvedValue([
      { ...row, category: "友好", categorySource: "ai" },
    ]);
    notifyCodexRelationsChanged("project");
    await screen.findByText("友好");
    if (mode === "成功")
      io.list.mockResolvedValueOnce([
        { ...row, category: "親友", categorySource: "ai" },
      ]);
    else io.list.mockRejectedValueOnce(new Error());
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("alert");
    expect(io.edit).toHaveBeenCalledExactlyOnceWith(
      "project",
      "edge",
      "Family",
      { category: "家族", source: "human" },
    );
    if (mode === "成功") {
      expect(screen.queryByLabelText("分類")).toBeNull();
      await screen.findByText("親友");
      await userEvent.click(
        screen.getByRole("button", { name: "分類を変える" }),
      );
      expect(await screen.findByLabelText("分類")).toHaveValue("Family");
    } else {
      await waitFor(() => expect(input).toBeEnabled());
      expect(screen.getByLabelText("分類")).toBe(input);
      expect(input).toHaveValue("Family");
    }
    expect(
      screen.getByText(mode === "成功" ? "親友" : "友好"),
    ).toBeInTheDocument();
    io.list.mockResolvedValue([{ ...row, category: "Family" }]);
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(io.edit).toHaveBeenLastCalledWith(
      "project",
      "edge",
      "Family",
      mode === "成功"
        ? { category: "親友", source: "ai" }
        : { category: "家族", source: "human" },
    );
    await screen.findByText("Family");
    expect(screen.queryByLabelText("分類")).toBeNull();
  },
);
