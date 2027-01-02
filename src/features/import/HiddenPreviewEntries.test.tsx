// @vitest-environment happy-dom
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ForeshadowChapterTab } from "@/features/foreshadow/ForeshadowChapterTab";
import { ImportDialogBody } from "./ImportDialog";

vi.mock("./flows/NovelcrafterImportFlow", () => ({
  NovelcrafterImportFlow: () => null,
}));
vi.mock("./flows/KakuyomuImportFlow", () => ({
  KakuyomuImportFlow: () => null,
}));
vi.mock("./flows/MarkdownImportFlow", () => ({
  MarkdownImportFlow: () => null,
}));
vi.mock("./flows/NovelImportFlow", () => ({ NovelImportFlow: () => null }));
vi.mock("./flows/ScanImportFlow", () => ({ ScanImportFlow: () => null }));
vi.mock("@/features/tree/store", () => ({
  useSceneStore: () => ({
    nodes: [{ id: "ch1", nodeType: "folder", parentId: null, title: "第一章" }],
  }),
}));
vi.mock("@/features/foreshadow/foreshadowStore", () => ({
  useForeshadowStore: () => ({
    auditingChapterIds: new Set(),
    auditResults: {},
    auditUnreadableScenes: {},
  }),
}));
vi.mock("@/features/foreshadow/api", () => ({
  getChapterForeshadowStats: vi.fn(),
}));
vi.mock("@/features/foreshadow/CreateForeshadowDialog", () => ({
  CreateForeshadowDialog: () => null,
}));

it("インポートと伏線の章タブにプレビューの入口を表示しない", () => {
  render(<ImportDialogBody onClose={vi.fn()} />);
  render(<ForeshadowChapterTab />);
  expect(screen.getByTestId("import-source-scan")).toBeInTheDocument();
  expect(screen.getByText("第一章")).toBeInTheDocument();

  for (const [feature, entry, label] of [
    ["import", "wizard-entry", "新インポート（プレビュー）"],
    ["import", "generic-wizard-entry", "Generic（プレビュー）"],
    ["foreshadow", "open-extraction-review", "伏線候補レビュー（プレビュー）"],
  ]) {
    const id = `${feature}-${entry}`;
    expect.soft(screen.queryByTestId(id), id).not.toBeInTheDocument();
    expect.soft(screen.queryByText(label), label).not.toBeInTheDocument();
  }
});
