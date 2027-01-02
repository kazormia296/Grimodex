// @vitest-environment happy-dom
// 復元は、開いている画面を文書ごとの再読込で変え、結び付けた file にも書く。
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import i18next from "i18next";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import "@/test-setup";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useEditorStore } from "@/features/editor/editorStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { RevisionHistoryModal } from "./RevisionHistoryModal";
import { useRevisionStore } from "./revisionStore";

const mocks = vi.hoisted(() => ({
  getNode: vi.fn(),
  getRevision: vi.fn(),
  restore: vi.fn(),
  scheduleSceneIndex: vi.fn(),
  notify: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  flushWriteBacks: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/features/tree/api", async (original) => ({
  ...(await original<typeof import("@/features/tree/api")>()),
  getNode: mocks.getNode,
}));
vi.mock("@/features/semantic-search/scheduler", async (original) => ({
  ...(await original<typeof import("@/features/semantic-search/scheduler")>()),
  scheduleSceneIndex: mocks.scheduleSceneIndex,
}));
vi.mock("./api", () => ({ getRevision: mocks.getRevision }));
vi.mock("./revisionRestoreNative", () => ({
  restoreSceneRevisionNative: mocks.restore,
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: mocks.notify,
}));
vi.mock("@/features/external-mount/sceneFileRestore", () => ({
  readOverwritableSceneFile: mocks.readFile,
  writeRestoredSceneFile: mocks.writeFile,
}));
vi.mock("@/features/external-mount/writeBack", async (original) => ({
  ...(await original<typeof import("@/features/external-mount/writeBack")>()),
  flushWriteBacksForScenes: mocks.flushWriteBacks,
}));
vi.mock("@/features/project/projectStore", async (original) => ({
  ...(await original<typeof import("@/features/project/projectStore")>()),
  getCurrentProjectId: () => "project-1",
}));

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const rubyDoc = (base: string, annotation: string) =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "前" },
          { type: "ruby", attrs: { base, annotation: "はし" } },
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "ruby", attrs: { base: "空", annotation } }],
      },
    ],
  });
const setContent = vi.fn();

function open(
  sourceUri: string | null,
  selectedContent = doc("previous"),
  restoredContent = selectedContent,
) {
  const node = {
    id: "scene-b",
    projectId: "project-1",
    content: doc("current"),
    version: 3,
    sourceUri,
  };
  mocks.getNode.mockResolvedValue(node);
  mocks.restore.mockImplementation(async () => {
    mocks.getNode.mockResolvedValue({
      ...node,
      content: restoredContent,
      version: 4,
    });
  });
  useRevisionStore.setState({
    isOpen: true,
    entityType: "scene",
    entityId: "scene-b",
    currentContent: doc("current"),
    revisions: [
      {
        id: "revision-1",
        versionNumber: 1,
        snapshotType: "manual",
        createdAt: "2026-12-08T00:00:00.000Z",
      },
    ] as never,
    selectedRevisionId: "revision-1",
    selectedContent,
    isLoadingContent: false,
    isLoadingRevisions: false,
    hasMore: false,
  });
  render(<RevisionHistoryModal />);
}

async function restore() {
  fireEvent.click(
    screen.getByRole("button", { name: i18next.t("revision.restoreToThis") }),
  );
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: i18next.t("revision.restoreAction") }),
    );
  });
}

const storageOf = () => mocks.notify.mock.calls[0]?.[0].storage;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readFile.mockResolvedValue("on-disk");
  mocks.writeFile.mockResolvedValue(undefined);
  mocks.flushWriteBacks.mockResolvedValue(undefined);
  useTreeStore.setState({ reloadTreeOrThrow: vi.fn(async () => {}) });
  // 分割表示の左の区画のエディタ。復元する場面とは別の文書を表示している。
  useEditorStore.setState({
    editor: { commands: { setContent } } as never,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useEditorStore.setState({ editor: null });
});

it("highlights changes to ruby bases but not readings in the comparison", async () => {
  mocks.getRevision.mockResolvedValue({ content: rubyDoc("橋", "そら") });
  open(null);
  act(() => {
    useRevisionStore.setState({
      selectedRevisionId: null,
      currentContent: rubyDoc("箸", "から"),
    });
  });
  fireEvent.click(screen.getByRole("checkbox"));
  await waitFor(() => {
    expect(document.querySelectorAll(".diff-block-remove")).toHaveLength(1);
    expect(document.querySelectorAll(".diff-block-add")).toHaveLength(1);
  });
  expect(document.querySelector(".diff-block-remove")).toHaveTextContent("橋");
  expect(document.querySelector(".diff-block-add")).toHaveTextContent("箸");
  expect(mocks.getRevision).toHaveBeenCalledWith("revision-1");
});

describe("version restore", () => {
  it("DB の復元確定後にその場面だけを索引に予約する", async () => {
    open(null);
    await restore();
    expect(mocks.scheduleSceneIndex.mock.calls).toEqual([["scene-b"]]);
    expect(mocks.restore).toHaveBeenCalledBefore(mocks.scheduleSceneIndex);
  });

  it("索引の予約が失敗しても確定した復元を成功として扱う", async () => {
    mocks.scheduleSceneIndex.mockImplementationOnce(() => {
      throw new Error("scheduler stopped");
    });
    open(null);
    await restore();
    expect(mocks.notify).toHaveBeenCalledOnce();
    expect(toast.success).toHaveBeenCalledWith(i18next.t("revision.restored"));
  });

  it("復元の失敗時は索引を予約しない", async () => {
    mocks.restore.mockRejectedValueOnce(new Error("failed"));
    open(null);
    await restore();
    expect(mocks.restore).toHaveBeenCalledOnce();
    expect(mocks.scheduleSceneIndex).not.toHaveBeenCalled();
  });

  it("restores the selected body and counts the ruby base, not its reading", async () => {
    const content = rubyDoc("橋", "そら");
    open(null, content);
    await restore();
    expect(mocks.restore).toHaveBeenCalledWith(
      expect.objectContaining({
        revisionId: "revision-1",
        content,
        charCount: 3,
      }),
    );
  });

  it("補助漢字が 60 文字の境界にある版は、対になった文字だけのプレビューで復元する", async () => {
    const prefix = "あ".repeat(59);
    const content = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "sceneBeat",
          content: [{ type: "text", text: `${prefix}𠮷` }],
        },
      ],
    });
    open(null, content);
    await restore();

    expect(mocks.restore).toHaveBeenCalledWith(
      expect.objectContaining({
        content,
        placedBeatPreview: JSON.stringify([prefix]),
      }),
    );
  });

  it("never writes into the primary editor, which may show another document", async () => {
    open(null);
    await restore();

    expect(mocks.restore).toHaveBeenCalledOnce();
    expect(setContent).not.toHaveBeenCalled();
    expect(storageOf()).toBe("database");
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(i18next.t("revision.restored"));
  });

  it("restores even when no primary editor is mounted", async () => {
    useEditorStore.setState({ editor: null });
    open(null);
    await restore();

    expect(mocks.restore).toHaveBeenCalledOnce();
  });

  it("uses the file document key and writes the linked file after the commit", async () => {
    open("external-root://root/a.md");
    await restore();

    expect(storageOf()).toBe("file");
    expect(mocks.scheduleSceneIndex).not.toHaveBeenCalled();
    expect(mocks.flushWriteBacks.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.getNode.mock.invocationCallOrder[0],
    );
    expect(mocks.readFile).toHaveBeenCalledWith(
      "scene-b",
      "external-root://root/a.md",
      doc("current"),
    );
    expect(mocks.writeFile).toHaveBeenCalledWith(
      "scene-b",
      "external-root://root/a.md",
      doc("previous"),
      "on-disk",
    );
    expect(mocks.restore.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.writeFile.mock.invocationCallOrder[0],
    );
  });

  it("結び付けた file には、復元で DB に入った本文を書く", async () => {
    open("external-root://root/a.md", doc("selected"), doc("stored"));
    await restore();

    expect(mocks.restore).toHaveBeenCalledWith(
      expect.objectContaining({ content: doc("selected") }),
    );
    expect(mocks.writeFile.mock.calls).toEqual([
      ["scene-b", "external-root://root/a.md", doc("stored"), "on-disk"],
    ]);
    expect(toast.success).toHaveBeenCalledWith(i18next.t("revision.restored"));
  });

  it("復元した本文を読めない時は、file に書かず、そう知らせる", async () => {
    open("external-root://root/a.md");
    mocks.restore.mockImplementation(async () => {
      mocks.getNode.mockRejectedValue(new Error("unavailable"));
    });
    await restore();

    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.scheduleSceneIndex.mock.calls).toEqual([["scene-b"]]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("revision.restoredFileNotWritten"),
    );
  });

  it("refuses while the linked scene has unsaved text", async () => {
    const dirty = vi.fn((key: { storage?: string }) => key.storage === "file");
    useEditorSessionStore.setState({ isDocumentDirty: dirty as never });
    open("external-root://root/a.md");
    await restore();

    expect(mocks.restore).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("revision.restoreFailed"),
    );
    useEditorSessionStore.setState({ isDocumentDirty: () => false });
  });

  it("does not overwrite a file that changed outside the app", async () => {
    mocks.readFile.mockResolvedValue(null);
    open("external-root://root/a.md");
    await restore();

    expect(mocks.restore).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("revision.restoreFileChanged"),
    );
    expect(useRevisionStore.getState().isOpen).toBe(true);
  });

  it("does not report success when the linked file cannot be written", async () => {
    mocks.writeFile.mockRejectedValue(new Error("EACCES"));
    open("external-root://root/a.md");
    await restore();

    expect(mocks.scheduleSceneIndex.mock.calls).toEqual([["scene-b"]]);
    expect(mocks.restore).toHaveBeenCalledBefore(mocks.scheduleSceneIndex);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      i18next.t("revision.restoredFileNotWritten"),
    );
    expect(useRevisionStore.getState().isOpen).toBe(false);
  });
});
