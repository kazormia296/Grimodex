// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { strToU8, zipSync } from "fflate";
import type { ReactElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  applyScanImportPlan: vi.fn(),
  confirmBeforeProjectCreate: vi.fn(),
  importApi: vi.fn(),
  prepareImportTarget: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("sonner", () => ({
  toast: { error: h.toastError, success: vi.fn() },
}));
vi.mock("../importApi", () => ({
  importChapters: h.importApi,
  importChatSessions: h.importApi,
  importCodexEntries: h.importApi,
  importMemoNote: h.importApi,
  importProjectMetadata: h.importApi,
  importSnippets: h.importApi,
  importTree: h.importApi,
}));
vi.mock("../importTarget", () => ({
  prepareImportTarget: h.prepareImportTarget,
}));
vi.mock("@/features/project/projectCreateConfirm", () => ({
  ProjectCreateDeclinedError: class ProjectCreateDeclinedError extends Error {},
  confirmBeforeProjectCreate: h.confirmBeforeProjectCreate,
}));
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => "p",
}));
vi.mock("@/features/project/api", () => ({ getProject: async () => null }));
vi.mock("@/features/codex/typeApi", () => ({ listCodexTypes: async () => [] }));
vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: () => vi.fn(),
}));
vi.mock("@/features/snippets/snippetStore", () => ({
  useSnippetStore: () => vi.fn(),
}));
vi.mock("@/features/tree/treeStore", () => ({ useTreeStore: () => vi.fn() }));
vi.mock("@/features/chat/chatHistoryStore", () => ({
  useChatHistoryStore: () => vi.fn(),
}));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/scene-scope-default/importApply", () => ({
  applyScopeDefaultAfterImport: vi.fn(),
}));
vi.mock("../scan/scanImportPlan", () => ({
  buildScanImportPlan: () => ({
    projectTitle: "Scan",
    nodes: [],
    codexEntries: [],
    events: [],
    findings: [],
    warnings: [],
  }),
}));
vi.mock("../scan/applyScanImportPlan", () => ({
  applyScanImportPlan: h.applyScanImportPlan,
  ScanImportApplyError: class ScanImportApplyError extends Error {},
}));
vi.mock("../scan/scanImportOperations", () => ({
  createScanImportOperationsForPlan: () => ({}),
}));

import { ProjectCreateDeclinedError } from "@/features/project/projectCreateConfirm";
import { KakuyomuImportFlow } from "./KakuyomuImportFlow";
import { NovelcrafterImportFlow } from "./NovelcrafterImportFlow";
import { NovelImportFlow } from "./NovelImportFlow";
import { ScanImportFlow } from "./ScanImportFlow";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(cleanup);

const zip = (files: Record<string, string>, name: string) =>
  new File(
    [
      Uint8Array.from(
        zipSync(
          Object.fromEntries(
            Object.entries(files).map(([path, text]) => [path, strToU8(text)]),
          ),
        ),
      ),
    ],
    name,
  );

async function choose(flow: ReactElement, file: File, button: string) {
  const { container } = render(flow);
  fireEvent.change(container.querySelector('input[type="file"]')!, {
    target: { files: [file] },
  });
  const target = await screen.findByRole("button", { name: button });
  // 読み込んだ中身（タグの一覧など）の反映を待ってから押す。
  await act(async () => {});
  fireEvent.click(target);
}

const props = { importTarget: "newProject", onClose: vi.fn() } as const;
const importButton = "import.importButton";

it.each([
  ["断った時は知らせない", new ProjectCreateDeclinedError(), 0],
  ["作れなかった時は知らせる", new Error("create failed"), 1],
] as const)(
  "カクヨム・novel の下見へ戻る: %s",
  async (_label, error, toasts) => {
    h.prepareImportTarget.mockRejectedValue(error);
    const novel = ["本文", "", "", "", "", "", "題"].join("<|endofsection|>");
    for (const [flow, file] of [
      [
        <KakuyomuImportFlow {...props} />,
        zip(
          {
            "about.txt": "【タイトル】\nTest",
            "episode_0001.txt": "【本文（1行）】\nBODY",
          },
          "a.zip",
        ),
      ],
      [<NovelImportFlow {...props} />, new File([novel], "a.novel")],
    ] as const) {
      h.prepareImportTarget.mockClear();
      h.toastError.mockClear();
      await choose(flow, file, importButton);
      await waitFor(() => expect(h.prepareImportTarget).toHaveBeenCalledOnce());
      expect(
        await screen.findByRole("button", { name: importButton }),
      ).toBeEnabled();
      expect(h.toastError).toHaveBeenCalledTimes(toasts);
      expect(h.importApi).not.toHaveBeenCalled();
      cleanup();
    }
  },
);

it("Novelcrafter は、断ると押した画面へ戻る", async () => {
  h.prepareImportTarget.mockRejectedValue(new ProjectCreateDeclinedError());
  const entry = {
    id: "C1",
    attributes: { type: "character", name: "A", aliases: [], tags: ["Main"] },
    relationships: { nestedEntries: [] },
    links: { externalReferences: [] },
  };
  await choose(
    <NovelcrafterImportFlow {...props} />,
    zip(
      {
        "novel.md": "# Test\nby A",
        "characters/a-C1/metadata.json": JSON.stringify(entry),
        "characters/a-C1/entry.md": "---\ntype: character\nname: A\n---\nbody",
      },
      "a.zip",
    ),
    importButton,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "import.tagMappingSkip" }),
  );
  await waitFor(() => expect(h.prepareImportTarget).toHaveBeenCalledOnce());
  expect(
    await screen.findByRole("button", { name: "import.tagMappingSkip" }),
  ).toBeEnabled();
  expect(h.toastError).not.toHaveBeenCalled();
  expect(h.importApi).not.toHaveBeenCalled();
});

it.each([
  ["断ると取り込みを始めない", true],
  ["確認を通ってから取り込む", false],
] as const)("スキャン: %s", async (_label, declined) => {
  const calls: string[] = [];
  h.confirmBeforeProjectCreate.mockImplementation(async () => {
    calls.push("confirm");
    if (declined) throw new ProjectCreateDeclinedError();
  });
  h.applyScanImportPlan.mockImplementation(async () => {
    calls.push("apply");
    return { imported: { tree: 1, codexEntries: 0, findings: 0 } };
  });
  const onClose = vi.fn();
  const button = "import.scan.importButton";
  await choose(
    <ScanImportFlow onClose={onClose} />,
    new File(["{}"], "a.scan.json"),
    button,
  );
  if (declined) {
    await waitFor(() =>
      expect(screen.getByRole("button", { name: button })).toBeEnabled(),
    );
    expect(calls).toEqual(["confirm"]);
    expect(onClose).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(calls).toEqual(["confirm", "apply"]);
  }
  expect(h.toastError).not.toHaveBeenCalled();
});
