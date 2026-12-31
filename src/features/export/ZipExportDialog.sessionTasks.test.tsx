// @vitest-environment happy-dom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { saveBinaryFile } from "@/lib/exportFile";
import i18next, { ensureLocale } from "@/lib/i18n";
import { ZipExportBody } from "./ZipExportDialog";
import { buildArchive } from "./zipExport/buildArchive";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/exportFile", () => ({ saveBinaryFile: vi.fn() }));
vi.mock("./zipExport/buildArchive", () => ({
  buildArchive: vi.fn(),
  defaultZipFilename: () => "p.zip",
}));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => "p",
  useCurrentProject: () => ({ title: "P" }),
}));

beforeEach(async () => {
  vi.clearAllMocks();
  await i18next.changeLanguage("ja");
  vi.mocked(saveBinaryFile).mockResolvedValue("p.zip");
  vi.mocked(buildArchive).mockImplementation(async ({ onNotice }) => {
    onNotice?.({ kind: "session_tasks_omitted" });
    return new Uint8Array();
  });
});

async function submit() {
  render(<ZipExportBody onClose={vi.fn()} />);
  await act(async () => {
    fireEvent.click(screen.getByTestId("zip-export-submit"));
  });
}

it.each([
  ["ja", "チャットの手順は、この書き出しには含まれていません。"],
  ["en", "The task plans in your chats are not included in this export."],
])(
  "shows the %s omission notice once after a successful save",
  async (language, text) => {
    await ensureLocale(language);
    await i18next.changeLanguage(language);
    await submit();
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(text);
    expect(toast.success).toHaveBeenCalledBefore(vi.mocked(toast.info));
  },
);

it("does not announce a cancelled save", async () => {
  vi.mocked(saveBinaryFile).mockResolvedValue(null);
  await submit();
  expect(saveBinaryFile).toHaveBeenCalledTimes(1);
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
});

it("only shows the failure toast if the export fails after a notice", async () => {
  vi.mocked(buildArchive).mockImplementation(async ({ onNotice }) => {
    onNotice?.({ kind: "session_tasks_omitted" });
    throw new Error("Duplicate archive path: codex/foreshadows/Key.md");
  });
  await submit();
  expect(saveBinaryFile).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("エクスポートに失敗しました"),
  );
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.info).not.toHaveBeenCalled();
});

it("does not announce an omission on an ordinary success", async () => {
  vi.mocked(buildArchive).mockResolvedValue(new Uint8Array());
  await submit();
  expect(toast.success).toHaveBeenCalledTimes(1);
  expect(toast.info).not.toHaveBeenCalled();
});
