// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { CodexEntry } from "../api";

const io = vi.hoisted(() => ({
  enabled: true,
  gate: "enabled",
  preview: vi.fn(),
  classify: vi.fn(),
  edit: vi.fn(),
  read: vi.fn(),
  confirmation: class extends Error {},
}));
vi.mock("./connectionsAvailability", () => ({
  get CODEX_CONNECTIONS_UI_ENABLED() {
    return io.enabled;
  },
}));
vi.mock("@/features/layout/multiwindow/panelWindow", () => ({
  isPanelWindow: () => false,
}));
vi.mock("@/runtime/useViewportProfile", () => ({
  useViewportProfile: () => ({ profile: "desktop" }),
}));
vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: (feature: string) => {
    expect(feature).toBe("knowledgeWrite");
    return {
      presentation: io.gate,
      tooltip: io.gate === "disabled" ? "モデルの設定" : null,
    };
  },
}));
vi.mock("./ConnectionsDialog", () => ({ ConnectionsDialog: () => null }));
vi.mock("../relationClassify/classifyRelations", () => ({
  previewRelations: io.preview,
  classifyRelations: io.classify,
  ConfirmationError: io.confirmation,
}));
vi.mock("../codexStore", () => ({
  useCodexStore: (select: (state: unknown) => unknown) =>
    select({
      entries: [{ id: "a", name: "アキ" }],
      completionTargets: [
        { id: "a", name: "アキ" },
        { id: "b", name: "ナツ" },
        { id: "c", name: "ユキ" },
      ],
    }),
}));
vi.mock("../codexRelationApi", () => ({ listCodexRelations: io.read }));
vi.mock("../relationClassify/editRelationCategory", () => ({
  editRelationCategory: io.edit,
  listCategoryNames: async () => ["家族", "親族"],
}));
import { ConnectionsEntry } from "./ConnectionsEntry";
// 遅延読込みの時間を最初の試験の待ち時間に含めない。
import "./RelationClassifyDialog";

const entry = { id: "self", projectId: "work" } as CodexEntry;
const title = "関係の名前を分類する";
const send = "この名前を AI に送る";
const preview = {
  relationNames: ["親子", "師弟"],
  existingCategories: ["家族"],
  route: { provider: "openai", model: "model-a" },
  excluded: 4,
  deferred: 2,
};
const edge = {
  id: "edge",
  fromCodexId: "a",
  toCodexId: "b",
  directionality: "directed",
};
const result = {
  kind: "result",
  done: 1,
  skipped: 0,
  pending: 0,
  tried: ["師弟"],
  groups: [{ name: "親子", category: "家族", relations: [edge] }],
};
const button = (name: string) => screen.getByRole("button", { name });
const checkbox = (name: string) =>
  screen.getByRole("checkbox", { name: "この回は送らない " + name });

async function openDialog() {
  const view = render(<ConnectionsEntry entry={entry} />);
  fireEvent.click(button(title));
  await screen.findByRole("dialog", { name: title });
  return view;
}

beforeEach(() => {
  io.enabled = true;
  io.gate = "enabled";
  io.preview.mockReset().mockResolvedValue(preview);
  io.classify.mockReset().mockResolvedValue(result);
  io.edit.mockReset().mockResolvedValue(undefined);
  io.read
    .mockReset()
    .mockResolvedValue([
      { id: "edge", label: "親子", category: "親族", categorySource: "human" },
    ]);
});
afterEach(cleanup);

describe("関係分類の確認画面", () => {
  it("旗と AI の利用可否で入口を切り替える", () => {
    io.enabled = false;
    const view = render(<ConnectionsEntry entry={entry} />);
    expect(screen.queryByRole("button", { name: title })).toBeNull();
    io.enabled = true;
    io.gate = "hidden";
    view.rerender(<ConnectionsEntry entry={entry} />);
    expect(screen.queryByRole("button", { name: title })).toBeNull();
    io.gate = "disabled";
    view.rerender(<ConnectionsEntry entry={entry} />);
    expect(button(title)).toBeDisabled();
    expect(screen.getByText("モデルの設定")).toBeInTheDocument();
    expect(io.preview).not.toHaveBeenCalled();
  });

  it("送信前の一覧で個別に外せて、送信中は連打と選択の変更を受け付けない", async () => {
    let finish!: (value: unknown) => void;
    io.classify.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await openDialog();
    await screen.findByRole("button", { name: send });
    expect(io.classify).not.toHaveBeenCalled();
    expect(screen.getByText("送り先：OpenAI（model-a）")).toBeInTheDocument();
    expect(screen.getByText(/4 件は送りません/)).toBeInTheDocument();
    expect(screen.getByText(/あと 2 件/)).toBeInTheDocument();
    fireEvent.click(checkbox("親子"));
    fireEvent.click(checkbox("師弟"));
    expect(screen.queryByRole("button", { name: send })).toBeNull();
    fireEvent.click(checkbox("親子"));
    fireEvent.click(checkbox("家族"));
    const trigger = button(send);
    act(() => {
      trigger.click();
      trigger.click();
    });
    expect(io.classify).toHaveBeenCalledTimes(1);
    expect(checkbox("親子")).toBeDisabled();
    expect(checkbox("家族")).toBeDisabled();
    fireEvent.click(checkbox("親子"));
    expect(io.classify.mock.calls[0][0]).toMatchObject({
      projectId: "work",
      omitNames: new Set(["師弟"]),
      omitCategories: new Set(["家族"]),
    });
    await act(async () =>
      finish({
        kind: "result",
        tried: ["親子"],
        groups: [],
        done: 0,
        skipped: 0,
        pending: 0,
      }),
    );
    expect(screen.getByText(/分類できる名前はありません/)).toBeInTheDocument();
  });

  it("変更した一覧を見せ直す時は同じ名前の選択を保つ", async () => {
    io.classify.mockResolvedValue({
      kind: "changed",
      namesChanged: true,
      routeChanged: true,
      preview: {
        ...preview,
        relationNames: ["師弟", "友人"],
        route: { provider: "openai", model: "model-b" },
      },
    });
    await openDialog();
    await screen.findByRole("button", { name: send });
    fireEvent.click(checkbox("師弟"));
    fireEvent.click(checkbox("家族"));
    fireEvent.click(button(send));
    await screen.findByText(/送る名前が変わりました/);
    expect(screen.getByText(/送り先が変わりました/)).toBeInTheDocument();
    expect(screen.getByText(/model-b/)).toBeInTheDocument();
    expect(checkbox("師弟")).toBeChecked();
    expect(checkbox("家族")).toBeChecked();
    expect(checkbox("友人")).not.toBeChecked();
    expect(io.classify).toHaveBeenCalledTimes(1);
  });

  it.each([0, 2])("再確認の選択：再取得の失敗 %i 回", async (failures) => {
    io.classify.mockResolvedValueOnce({ kind: "confirmationFailed" });
    io.preview.mockResolvedValueOnce({
      ...preview,
      relationNames: ["師弟", "親子", "兄弟"],
      existingCategories: ["家族", "親族"],
    });
    if (failures)
      io.preview
        .mockRejectedValueOnce(new io.confirmation())
        .mockRejectedValueOnce(new Error());
    io.preview.mockResolvedValueOnce({
      ...preview,
      relationNames: ["師弟", "友人"],
      existingCategories: ["家族", "友好"],
    });
    await openDialog();
    await screen.findByRole("button", { name: send });
    for (const name of ["師弟", "兄弟", "家族", "親族"])
      fireEvent.click(checkbox(name));
    fireEvent.click(button(send));
    for (let i = 0; i <= failures; i++) {
      expect(await screen.findByRole("alert")).toHaveTextContent(
        i === 2 ? /分類できませんでした/ : /除外の設定/,
      );
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", { name: title }),
      );
    }
    await screen.findByRole("button", { name: send });
    expect(checkbox("師弟")).toBeChecked();
    expect(checkbox("家族")).toBeChecked();
    expect(checkbox("友人")).not.toBeChecked();
    expect(checkbox("友好")).not.toBeChecked();
    fireEvent.click(button(send));
    expect(io.classify.mock.calls[1][0]).toMatchObject({
      omitNames: new Set(["師弟", "兄弟"]),
      omitCategories: new Set(["家族", "親族"]),
    });
  });

  async function refreshPreview() {
    fireEvent.click(button(send));
    fireEvent.click(
      await within(screen.getByRole("dialog")).findByRole("button", {
        name: title,
      }),
    );
    await screen.findByRole("button", { name: send });
  }

  it.each(["送信前の失敗", "送信後の失敗", "中止", "例外", "結果"])(
    "次の一覧の初期選択：%s",
    async (mode) => {
      if (mode === "送信前の失敗")
        io.classify.mockResolvedValueOnce({ kind: "failed", tried: [] });
      if (mode === "送信後の失敗")
        io.classify.mockResolvedValueOnce({ kind: "failed", tried: ["親子"] });
      if (mode === "中止")
        io.classify.mockResolvedValueOnce({ kind: "stopped" });
      if (mode === "例外") io.classify.mockRejectedValueOnce(new Error());
      await openDialog();
      await screen.findByRole("button", { name: send });
      fireEvent.click(checkbox("師弟"));
      fireEvent.click(checkbox("家族"));
      await refreshPreview();
      for (const name of ["師弟", "家族"]) {
        if (mode === "結果") expect(checkbox(name)).not.toBeChecked();
        else expect(checkbox(name)).toBeChecked();
      }
    },
  );

  it("再確認の選択：三つの一覧での名前と分類", async () => {
    io.classify.mockResolvedValue({ kind: "confirmationFailed" });
    io.preview.mockResolvedValueOnce(preview).mockResolvedValueOnce({
      ...preview,
      relationNames: ["親子"],
      existingCategories: [],
    });
    await openDialog();
    await screen.findByRole("button", { name: send });
    fireEvent.click(checkbox("師弟"));
    fireEvent.click(checkbox("家族"));
    await refreshPreview();
    expect(screen.queryByText("師弟")).toBeNull();
    expect(screen.queryByText("家族")).toBeNull();
    await refreshPreview();
    expect(checkbox("師弟")).toBeChecked();
    expect(checkbox("家族")).toBeChecked();
    fireEvent.click(button("閉じる"));
    fireEvent.click(button(title));
    await screen.findByRole("button", { name: send });
    expect(checkbox("師弟")).not.toBeChecked();
    expect(checkbox("家族")).not.toBeChecked();
  });

  it("送る前の読取エラーを表示し、一覧を再度確認するまで送れない", async () => {
    io.preview.mockRejectedValueOnce(new io.confirmation()).mockResolvedValue({
      ...preview,
      relationNames: [],
      excluded: 0,
      deferred: 0,
    });
    await openDialog();
    expect(await screen.findByRole("alert")).toHaveTextContent(/除外の設定/);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: title }),
    );
    expect(
      await screen.findByText("分類する名前はありません。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/件は送りません/)).toBeNull();
    expect(screen.queryByRole("button", { name: send })).toBeNull();
    expect(io.classify).not.toHaveBeenCalled();
  });

  it("結果から分類を直し、次の確認で未分類の名前を後に回す", async () => {
    await openDialog();
    fireEvent.click(await screen.findByRole("button", { name: send }));
    fireEvent.click(
      await screen.findByRole("button", { name: "分類を変える" }),
    );
    const input = await screen.findByLabelText("分類");
    expect(input).toHaveValue("家族");
    expect(screen.getByText("師弟")).toBeInTheDocument();
    expect(screen.getByText("未分類")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "𠮷".repeat(41) } });
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(button("保存")).toBeDisabled();
    fireEvent.change(input, { target: { value: " 親族 " } });
    fireEvent.click(button("保存"));
    expect(await screen.findByText("自分で付けた分類")).toBeInTheDocument();
    expect(io.edit).toHaveBeenCalledWith("work", "edge", "親族", {
      name: "親子",
      category: "家族",
      source: "ai",
    });
    expect(screen.queryByRole("button", { name: "分類を変える" })).toBeNull();
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: title }),
    );
    await waitFor(() =>
      expect(io.preview).toHaveBeenLastCalledWith("work", new Set(["師弟"])),
    );
    expect(io.classify).toHaveBeenCalledTimes(1);
  });

  it.each(["変更", "未分類"])("同じ名前の関係の個別編集：%s", async (mode) => {
    io.classify.mockResolvedValueOnce({
      ...result,
      done: 2,
      groups: [
        {
          name: "親子",
          category: "家族",
          relations: [
            edge,
            {
              id: "second",
              fromCodexId: "b",
              toCodexId: "c",
              directionality: "symmetric",
            },
          ],
        },
      ],
    });
    const removing = mode === "未分類";
    io.read.mockResolvedValueOnce([
      { id: "edge", label: "親子", category: "家族", categorySource: "ai" },
      {
        id: "second",
        label: "親子",
        category: removing ? null : "親族",
        categorySource: removing ? null : "human",
      },
    ]);
    await openDialog();
    fireEvent.click(await screen.findByRole("button", { name: send }));
    const edits = await screen.findAllByRole("button", {
      name: "分類を変える",
    });
    expect(edits).toHaveLength(2);
    expect(edits[0]).toHaveAccessibleDescription("アキ → ナツ");
    expect(edits[1]).toHaveAccessibleDescription("ナツ ↔ ユキ");
    fireEvent.click(edits[1]);
    const input = await screen.findByLabelText("分類");
    if (!removing) fireEvent.change(input, { target: { value: "親族" } });
    fireEvent.click(button(removing ? "未分類にする" : "保存"));
    await waitFor(() => expect(io.read).toHaveBeenCalledTimes(1));
    expect(io.edit).toHaveBeenCalledExactlyOnceWith(
      "work",
      "second",
      removing ? null : "親族",
      { name: "親子", category: "家族", source: "ai" },
    );
    expect(button("分類を変える")).toBe(edits[0]);
    expect(screen.getByText("AI が付けた分類")).toBeInTheDocument();
    expect(screen.getByText("家族", { selector: "bdi" })).toBeInTheDocument();
    expect(
      screen.getByText(removing ? "未分類" : "親族", { selector: "bdi" }),
    ).toBeInTheDocument();
    if (!removing)
      expect(screen.getByText("自分で付けた分類")).toBeInTheDocument();
  });

  it.each(["作者", "別の分類", "改名", "削除", "同じ分類", "読取エラー"])(
    "結果の編集と失敗の表示：%s",
    async (mode) => {
      const latest = {
        id: "edge",
        label: mode === "改名" ? "別名" : "親子",
        category: mode === "別の分類" ? "親族" : "家族",
        categorySource: mode === "作者" ? "human" : "ai",
      };
      io.edit.mockRejectedValueOnce(new Error());
      if (mode === "読取エラー") io.read.mockRejectedValueOnce(new Error());
      else io.read.mockResolvedValueOnce(mode === "削除" ? [] : [latest]);
      await openDialog();
      fireEvent.click(await screen.findByRole("button", { name: send }));
      fireEvent.click(
        await screen.findByRole("button", { name: "分類を変える" }),
      );
      const input = await screen.findByLabelText("分類");
      fireEvent.change(input, { target: { value: "親友" } });
      fireEvent.click(button("保存"));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "分類できませんでした。",
      );
      expect(io.read).toHaveBeenCalledTimes(1);
      if (mode === "同じ分類" || mode === "読取エラー") {
        expect(screen.getByLabelText("分類")).toHaveValue("親友");
        return;
      }
      expect(screen.queryByLabelText("分類")).toBeNull();
      expect(screen.queryByRole("button", { name: "分類を変える" })).toBeNull();
      if (mode === "削除" || mode === "改名")
        expect(screen.queryByText("親子")).toBeNull();
      else {
        expect(
          screen.getByText(latest.category, { selector: "bdi" }),
        ).toBeInTheDocument();
        expect(
          screen.getByText(
            mode === "作者" ? "自分で付けた分類" : "AI が付けた分類",
          ),
        ).toBeInTheDocument();
      }
    },
  );

  it("閉じて開き直した時に前の応答を表示しない", async () => {
    let finish!: (value: unknown) => void;
    io.classify.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await openDialog();
    fireEvent.click(await screen.findByRole("button", { name: send }));
    const { isOpen } = io.classify.mock.calls[0][0];
    expect(isOpen()).toBe(true);
    fireEvent.click(button("閉じる"));
    expect(isOpen()).toBe(false);
    fireEvent.click(button(title));
    await screen.findByRole("button", { name: send });
    await act(async () => finish(result));
    expect(screen.queryByText("AI が付けた分類")).toBeNull();
    fireEvent.click(button(send));
    await screen.findByText("AI が付けた分類");
    expect(io.classify).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ kind: "failed", tried: [] }, /分類できませんでした/],
    [{ ...result, done: 0, skipped: 3, groups: [] }, /3 件には付けていません/],
    [{ ...result, done: 500, pending: 1 }, /500 件に付けた所で止まりました/],
  ] as const)(
    "結果の件数に合わせた文を表示する (%#)",
    async (outcome, message) => {
      io.classify.mockResolvedValue(outcome);
      await openDialog();
      fireEvent.click(await screen.findByRole("button", { name: send }));
      expect(await screen.findByText(message)).toBeInTheDocument();
    },
  );
});
