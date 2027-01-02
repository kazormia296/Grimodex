// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import { afterEach, expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { importTree } from "../importApi";
import { KakuyomuImportFlow } from "./KakuyomuImportFlow";

vi.mock("../importApi", () => ({
  importTree: vi.fn(),
  importProjectMetadata: vi.fn(),
}));
vi.mock("../importTarget", () => ({
  prepareImportTarget: vi
    .fn()
    .mockResolvedValue({ projectId: "p", language: "ja", workspace: null }),
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));
vi.mock("@/features/tree/treeStore", () => ({ useTreeStore: () => vi.fn() }));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/scene-scope-default/importApply", () => ({
  applyScopeDefaultAfterImport: vi.fn(),
}));

afterEach(cleanup);

it.each([false, true])(
  "行数の警告と取り込み結果を分けて表示する（書き込みエラー: %s）",
  async (hasError) => {
    vi.mocked(importTree).mockResolvedValue({
      imported: hasError ? 1 : 2,
      errors: hasError ? ["write failed"] : [],
      sceneIds: [],
    });
    const zip = zipSync({
      "about.txt": strToU8("【タイトル】\nTest"),
      "episode_0001.txt": strToU8("【本文（1行）】\nSTART\n【通知】\nEND-ONLY"),
    });
    const { container } = render(
      <KakuyomuImportFlow importTarget="newProject" onClose={vi.fn()} />,
    );
    fireEvent.change(container.querySelector("input")!, {
      target: { files: [new File([Uint8Array.from(zip)], "test.zip")] },
    });
    fireEvent.click(await screen.findByText(i18next.t("import.importButton")));
    await screen.findByText(i18next.t("import.close"));
    expect(screen.getByText(/episode_0001\.txt/)).toBeInTheDocument();
    const errorTitle = screen.queryByText(i18next.t("import.errorTitle"));
    if (hasError) {
      expect(errorTitle).toBeInTheDocument();
      expect(screen.getByText("write failed")).toBeInTheDocument();
    } else {
      expect(errorTitle).toBeNull();
      expect(
        screen.getByText(
          i18next.t("import.kakuyomu.success", {
            folders: 1,
            scenes: 1,
            imported: 2,
          }),
        ),
      ).toBeInTheDocument();
    }
  },
);
