// @vitest-environment happy-dom
// 復元で file を上書きしてよいかの判定。
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as mountApi from "./api";
import { forgetDiskContents, rememberDiskContent } from "./diskContentBaseline";
import { useExternalRootStore } from "./externalRootStore";
import {
  readOverwritableSceneFile,
  writeRestoredSceneFile,
} from "./sceneFileRestore";

vi.mock("./api", async (original) => ({
  ...(await original<typeof import("./api")>()),
  readExternalFile: vi.fn(),
  writeExternalFile: vi.fn(),
}));

const URI = "external-root://root/a.md";
const body = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const disk = (content: string) =>
  vi.mocked(mountApi.readExternalFile).mockResolvedValue(content);

beforeEach(() => {
  forgetDiskContents();
  useExternalRootStore.setState({ conflicts: [] });
});

describe("readOverwritableSceneFile", () => {
  it("accepts a file that holds the saved body, or what the app last wrote", async () => {
    disk("saved\n");
    await expect(
      readOverwritableSceneFile("scene", URI, body("saved")),
    ).resolves.not.toBeNull();

    forgetDiskContents();
    rememberDiskContent("scene", URI, "written\n");
    disk("written\n");
    await expect(
      readOverwritableSceneFile("scene", URI, body("newer in database")),
    ).resolves.not.toBeNull();
  });

  it("refuses a file that changed outside the app", async () => {
    disk("outside\n");
    await expect(
      readOverwritableSceneFile("scene", URI, body("saved")),
    ).resolves.toBeNull();
  });

  it("refuses while a reload conflict is unanswered", async () => {
    useExternalRootStore.setState({
      conflicts: [{ sceneId: "scene" }] as never,
    });
    disk("saved\n");
    await expect(
      readOverwritableSceneFile("scene", URI, body("saved")),
    ).resolves.toBeNull();
  });
});

describe("writeRestoredSceneFile", () => {
  it("leaves a file that changed after the check", async () => {
    disk("outside\n");
    await expect(
      writeRestoredSceneFile("scene", URI, body("restored"), "saved\n"),
    ).rejects.toThrow("changed during the restore");
    expect(mountApi.writeExternalFile).not.toHaveBeenCalled();
  });
});
