import { expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import { writeExternalFile } from "./api";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

it("空の expectedContent も IPC に渡し、競合は書込み失敗として伝える", async () => {
  const failure = new Error("EXTERNAL_MOUNT_WRITE_CONFLICT");
  vi.mocked(invoke).mockRejectedValueOnce(failure);
  await expect(writeExternalFile("r", "a.md", "local", "")).rejects.toBe(
    failure,
  );
  expect(invoke).toHaveBeenCalledExactlyOnceWith("external_mount_write_file", {
    rootId: "r",
    relPath: "a.md",
    content: "local",
    expectedContent: "",
  });
});
