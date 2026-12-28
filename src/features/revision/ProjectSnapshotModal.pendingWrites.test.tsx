// @vitest-environment happy-dom
import { setTimeout as wait } from "node:timers/promises";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef, type ReactNode } from "react";
import { toast } from "sonner";
import { InlineSynopsisEditor } from "@/features/editor/InlineSynopsisEditor";
import { _resetPendingSynopsisSavesForTests } from "@/features/editor/pendingSynopsisSaves";
import {
  _resetBodyMentionScanSchedulerForTests,
  persistSceneBody,
} from "@/features/editor/persistSceneBody";
import {
  forgetDiskContents,
  rememberDiskContent,
} from "@/features/external-mount/diskContentBaseline";
import { useExternalRootStore } from "@/features/external-mount/externalRootStore";
import {
  _resetWriteBackTimers,
  hasPendingWriteBack,
  scheduleWriteBack,
} from "@/features/external-mount/writeBack";
import { GridCardHeader } from "@/features/grid/GridCardHeader";
import {
  _resetTrashBinLifecycleForTests,
  useTrashBinStore,
} from "@/features/trash-bin/trashBinStore";
import { getNode } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { useAutoSave } from "@/hooks/useAutoSave";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import { _resetEditorAnalysisSchedulerForTests } from "@/lib/editorAnalysisScheduler";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { WorkspaceViewportProvider } from "@/runtime/workspaceViewportContext";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { ProjectSnapshotModal } from "./ProjectSnapshotModal";
import {
  createProjectSnapshot,
  restoreProjectSnapshot,
} from "./projectSnapshotApi";
import { loadNativeProjectSnapshotRestoreContext } from "./projectSnapshotNative";
import { fullRestoreScopeSet } from "./projectSnapshotScopes";

const { invoke, reload } = vi.hoisted(() => ({
  invoke: vi.fn(),
  reload: vi.fn(),
}));
const shell = vi.hoisted(() => ({ electron: false }));

vi.mock("@/lib/shell", async (original) => {
  const actual = await original<typeof import("@/lib/shell")>();
  return { ...actual, isElectron: () => shell.electron || actual.isElectron() };
});
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke,
}));
vi.mock("@/lib/rendererReload", async (original) => ({
  ...(await original<typeof import("@/lib/rendererReload")>()),
  reloadRendererAfterReleasingGpuSurfaces: reload,
}));
vi.mock("@/components/ui/animated-overlay", () => ({
  AnimatedOverlay: ({
    open,
    children,
  }: {
    open: boolean;
    children: ReactNode;
  }) => (open ? <div>{children}</div> : null),
}));

const projectId = "default-project";
const sceneId = "pending-writes-scene";
const checkpoint = "Restore target";
const restored = "Value in restore target";
const previous = "Value saved before typing";
const typed = "Value just typed";
const restoreFlushFailed =
  "未保存の編集の保存を完了できなかったため、復元を中止しました。";
const sourceUri = "external-root://root-1/chapter/scene.md";
const schema = getSchema([StarterKit]);

function body(text: string) {
  return schema.node("doc", null, [
    schema.node("paragraph", null, [schema.text(text)]),
  ]);
}

function FileBackedBodyInput() {
  const draft = useRef("");
  const { schedule } = useAutoSave(async (options) => {
    await persistSceneBody(sceneId, body(draft.current), {
      unplacedBeatsDoc: "[]",
      preexistingDraft: options?.preexistingDraft,
    });
  });
  return (
    <textarea
      aria-label="File-backed body"
      onChange={(event) => {
        draft.current = event.target.value;
        schedule();
      }}
    />
  );
}

let browser: PersistentBrowserMock | undefined;
let safetyId: string | undefined;
let restoreApplied: boolean;
let diskAtSafety: string[];
let diskWritesAfterRestore: string[];
let diskWrites: string[];
let allowMetadataWrite: Promise<void>;
let finishMetadataWrite: () => void;
let metadataWrite: Promise<unknown> | undefined;
let reloadRequested: Promise<void>;
let failingWrite: "tree_node_patch" | "external_mount_write_file" | undefined;

beforeEach(async () => {
  setCurrentWorkspaceIdentity({
    path: "/pending-writes-test",
    openRevision: 1,
  });
  const db = await createBrowserMock({
    allowProtectedWriterTestFixtures: true,
  });
  browser = db;
  safetyId = undefined;
  restoreApplied = false;
  diskAtSafety = [];
  diskWritesAfterRestore = [];
  diskWrites = [];
  let disk = `${previous}\n`;
  rememberDiskContent(sceneId, sourceUri, disk);
  metadataWrite = undefined;
  failingWrite = undefined;
  allowMetadataWrite = new Promise((resolve) => {
    finishMetadataWrite = resolve;
  });
  reload.mockReset();
  reloadRequested = new Promise((resolve) => {
    reload.mockImplementation(async () => resolve());
  });
  invoke.mockClear();
  invoke.mockImplementation(
    async (command: string, args?: Record<string, unknown>) => {
      const payload = args?.payload as Record<string, unknown> | undefined;
      if (command === "tree_node_patch" && payload?.nodeId === sceneId) {
        const patch = payload.patch as Record<string, unknown>;
        if (patch.title === typed || patch.synopsis === typed) {
          // Model a metadata save started on blur whose IPC has yet to commit.
          metadataWrite = allowMetadataWrite.then(() => {
            if (command === failingWrite)
              throw new Error("Metadata save failed");
            return db.invoke(command, args);
          });
          return metadataWrite;
        }
      }
      if (
        command === "project_snapshot_create" &&
        payload?.name !== checkpoint
      ) {
        safetyId = String(payload?.snapshotId);
        diskAtSafety = [...diskWrites];
      }
      if (command === "external_mount_read_file") return disk;
      if (command === "external_mount_write_file") {
        if (command === failingWrite) throw new Error("File write-back failed");
        disk = String(args?.content);
        const content = disk.trim();
        diskWrites.push(content);
        if (restoreApplied) diskWritesAfterRestore.push(content);
      }
      const result = await db.invoke(command, args);
      if (command === "project_snapshot_apply_restore") restoreApplied = true;
      return result;
    },
  );
  await db.invoke("db_execute", {
    sql: `INSERT INTO tree_nodes (id, project_id, node_type, title, synopsis, sort_order, content, source_uri)
          VALUES (?, ?, 'scene', ?, ?, 'a0', ?, ?)`,
    params: [
      sceneId,
      projectId,
      restored,
      restored,
      JSON.stringify(body(restored)),
      sourceUri,
    ],
    method: "run",
  });
  await createProjectSnapshot({ name: checkpoint });
  await db.invoke("db_execute", {
    sql: "UPDATE tree_nodes SET title = ?, synopsis = ?, content = ? WHERE id = ?",
    params: [previous, previous, JSON.stringify(body(previous)), sceneId],
    method: "run",
  });
  const node = await getNode(sceneId);
  if (!node) throw new Error("Missing scene fixture");
  useTreeStore.setState({
    projectId,
    nodes: [{ ...node, nodeType: "scene" }],
  });
});

afterEach(async () => {
  finishMetadataWrite?.();
  await metadataWrite?.catch(() => {});
  cleanup();
  shell.electron = false;
  _resetTrashBinLifecycleForTests();
  _resetPendingSynopsisSavesForTests();
  _resetWriteBackTimers();
  _resetBodyMentionScanSchedulerForTests();
  _resetEditorAnalysisSchedulerForTests();
  forgetDiskContents();
  useExternalRootStore.setState({ mutedWrites: [] });
  useTreeStore.setState({ nodes: [], scenes: [] });
  useGlobalHistoryStore.getState().clear();
  browser?.close();
  setCurrentWorkspaceIdentity(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openRestoreConfirm() {
  await act(async () => {
    render(
      <WorkspaceViewportProvider profile="phone">
        <ProjectSnapshotModal open onClose={vi.fn()} />
      </WorkspaceViewportProvider>,
    );
  });
  fireEvent.click(screen.getByText(checkpoint).closest("button")!);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "この時点に復元" }));
  });
  const confirm = screen.getByRole("button", { name: "復元する" });
  expect(confirm).toBeEnabled();
  return confirm;
}

function getSafetySnapshotId() {
  if (!safetyId)
    throw new Error("The restore did not create a safety snapshot");
  return safetyId;
}

async function readSafetySnapshot() {
  return loadNativeProjectSnapshotRestoreContext(
    projectId,
    getSafetySnapshotId(),
    fullRestoreScopeSet(),
  );
}

function expectRestoreHasNotWritten() {
  expect.soft(safetyId).toBeUndefined();
  expect.soft(restoreApplied).toBe(false);
  expect
    .soft(invoke.mock.calls.map(([command]) => command))
    .not.toContain("project_snapshot_apply_restore");
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("ProjectSnapshotModal pending writes", () => {
  it("確認を開く前に始まった Redo が終わるまで控え作成も復元も待つ", async () => {
    const redo = vi.fn(() => allowMetadataWrite);
    const history = useGlobalHistoryStore.getState();
    history.push({
      kind: "scenes",
      label: "題名の編集",
      undo: async () => {},
      redo,
    });
    await history.undo();
    const replay = history.redo();
    expect(redo).toHaveBeenCalledOnce();

    try {
      const confirm = await openRestoreConfirm();
      await act(async () => {
        fireEvent.click(confirm);
        await Promise.race([reloadRequested, wait(250)]);
      });
      expectRestoreHasNotWritten();
    } finally {
      await act(async () => {
        finishMetadataWrite();
        await replay;
      });
    }
    await act(async () => reloadRequested);
    expect(restoreApplied).toBe(true);
    expect(safetyId).toBeDefined();
  });

  it.each([false, true])(
    "保留したごみ箱保存を待ち、失敗なら同じ ID で再試行する（失敗=%s）",
    async (fails) => {
      const permit = deferred();
      const trashStarted = deferred();
      const flushFailed = deferred();
      const handleInvoke = invoke.getMockImplementation()!;
      const createTrash = vi.fn(async (payload: Record<string, unknown>) => {
        trashStarted.resolve();
        await permit.promise;
        if (fails && createTrash.mock.calls.length === 1) {
          throw new Error("ごみ箱への保存に失敗");
        }
        return payload;
      });
      invoke.mockImplementation(
        async (command: string, args?: Record<string, unknown>) =>
          command === "trash_bin_create"
            ? createTrash(args?.payload as Record<string, unknown>)
            : handleInvoke(command, args),
      );
      const toastError = vi
        .spyOn(toast, "error")
        .mockImplementation((message) => {
          if (message === restoreFlushFailed) flushFailed.resolve();
          return "";
        });
      shell.electron = true;
      const trash = useTrashBinStore.getState();
      trash.resetForProject(projectId);
      vi.useFakeTimers();
      const tempId = "restore-pending-trash";
      expect(
        trash.enqueuePending(
          {
            projectId,
            kind: "text-fragment",
            subKind: "text-fragment",
            originSceneId: sceneId,
            originCodexId: null,
            previewText: "削除した文",
            previewMeta: null,
            payload: { text: "削除した文", spans: [] },
          },
          { tempId },
        ),
      ).toBe(true);

      const confirm = await openRestoreConfirm();
      await act(async () => {
        fireEvent.click(confirm);
        await Promise.race([trashStarted.promise, reloadRequested]);
      });
      expect
        .soft(createTrash)
        .toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: tempId }),
        );
      expectRestoreHasNotWritten();
      await act(async () => {
        permit.resolve();
        await Promise.race([flushFailed.promise, reloadRequested]);
      });

      if (fails) {
        expectRestoreHasNotWritten();
        expect(toastError).toHaveBeenCalledWith(restoreFlushFailed);
        expect(
          useTrashBinStore.getState().pendingQueue.map((item) => item.tempId),
        ).toEqual([tempId]);
        await act(async () => {
          fireEvent.click(confirm);
          await reloadRequested;
        });
        expect(createTrash).toHaveBeenCalledTimes(2);
        expect(createTrash).toHaveBeenLastCalledWith(
          expect.objectContaining({ id: tempId }),
        );
      }
      expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
      expect(restoreApplied).toBe(true);
      expect(safetyId).toBeDefined();
    },
  );

  it("保留元のシーンを削除したあともスナップショット復元が進む", async () => {
    const handleInvoke = invoke.getMockImplementation()!;
    const createTrash = vi.fn(async () => {
      throw new Error("FOREIGN KEY constraint failed");
    });
    invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) =>
        command === "trash_bin_create"
          ? createTrash()
          : handleInvoke(command, args),
    );
    const flushFailed = deferred();
    vi.spyOn(toast, "error").mockImplementation((message) => {
      if (message === restoreFlushFailed) flushFailed.resolve();
      return "";
    });
    shell.electron = true;
    const trash = useTrashBinStore.getState();
    trash.resetForProject(projectId);
    vi.useFakeTimers();
    expect(
      trash.enqueuePending(
        {
          projectId,
          kind: "text-fragment",
          subKind: "text-fragment",
          originSceneId: sceneId,
          originCodexId: null,
          previewText: "削除した文",
          previewMeta: null,
          payload: { text: "削除した文", spans: [] },
        },
        { tempId: "restore-deleted-scene-trash" },
      ),
    ).toBe(true);
    // 画面のツリーにシーンが残ったまま、DB から先に消えた状態を作る。
    await browser!.invoke("db_execute", {
      sql: "DELETE FROM tree_nodes WHERE id = ?",
      params: [sceneId],
      method: "run",
    });

    const confirm = await openRestoreConfirm();
    await act(async () => {
      fireEvent.click(confirm);
      await Promise.race([flushFailed.promise, reloadRequested]);
    });

    expect(createTrash).toHaveBeenCalledOnce();
    expect(restoreApplied).toBe(true);
    expect(useTrashBinStore.getState().pendingQueue).toEqual([]);
  });

  it("期限前に開始したファイル保存が再試行の新しい内容を上書きしない", async () => {
    const permit = deferred();
    const writeStarted = deferred();
    const handleInvoke = invoke.getMockImplementation()!;
    const startWrite = vi.fn();
    invoke.mockImplementation(
      async (command: string, args?: Record<string, unknown>) => {
        if (command === "external_mount_write_file") {
          const content = String(args?.content).trim();
          startWrite(content);
          if (content === previous) {
            writeStarted.resolve();
            await permit.promise;
          }
        }
        return handleInvoke(command, args);
      },
    );
    const toastError = vi.spyOn(toast, "error").mockReturnValue("");
    vi.useFakeTimers();
    scheduleWriteBack(sceneId, sourceUri, JSON.stringify(body(previous)));
    const confirm = await openRestoreConfirm();

    try {
      await act(async () => {
        fireEvent.click(confirm);
        await writeStarted.promise;
      });
      expect(startWrite).toHaveBeenCalledExactlyOnceWith(previous);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(toastError).toHaveBeenCalledWith(restoreFlushFailed);
      expect(confirm).toBeEnabled();
      scheduleWriteBack(sceneId, sourceUri, JSON.stringify(body(typed)));
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect.soft(startWrite).toHaveBeenCalledExactlyOnceWith(previous);
      expectRestoreHasNotWritten();
    } finally {
      await act(async () => {
        permit.resolve();
      });
    }
    await act(async () => reloadRequested);
    expect(diskWrites).toEqual([previous, typed]);
    expect(diskAtSafety).toEqual([previous, typed]);
    expect(diskWritesAfterRestore).toEqual([]);
    expect(reload).toHaveBeenCalledOnce();
  });

  const metadataEditors = [
    [
      "synopsis",
      <InlineSynopsisEditor
        nodeId={sceneId}
        synopsis={previous}
        alwaysEditing
      />,
    ],
    ["title", <GridCardHeader nodeId={sceneId} title={previous} />],
  ] as const;

  it.each(metadataEditors)(
    "preserves the latest %s in the safety snapshot without a late overwrite",
    async (field, editor) => {
      render(editor);
      if (field === "title") fireEvent.doubleClick(screen.getByText(previous));
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: typed } });
      expect(metadataWrite).toBeUndefined();
      await act(async () => {
        fireEvent.blur(input);
      });
      expect(metadataWrite).toBeDefined();

      const confirm = await openRestoreConfirm();
      fireEvent.click(confirm);
      await act(async () => {
        // Release the IPC even when restore correctly waits for it.
        await Promise.race([reloadRequested, wait(750)]);
        finishMetadataWrite();
        await metadataWrite;
        await reloadRequested;
      });

      const safety = await readSafetySnapshot();
      expect
        .soft(
          safety.treeRows.find((row) => row.node_id === sceneId)?.[field],
          "value captured in safety snapshot",
        )
        .toBe(typed);
      expect
        .soft(
          (await getNode(sceneId))?.[field],
          "DB value after the delayed IPC settles",
        )
        .toBe(restored);

      await restoreProjectSnapshot(getSafetySnapshotId(), "Safety snapshot");
      expect((await getNode(sceneId))?.[field]).toBe(typed);
    },
  );

  it("writes the file-backed edit before the safety snapshot and sends no late write-back", async () => {
    vi.useFakeTimers();
    render(<FileBackedBodyInput />);
    fireEvent.change(
      screen.getByRole("textbox", { name: "File-backed body" }),
      {
        target: { value: typed },
      },
    );
    const confirm = await openRestoreConfirm();
    await act(async () => {
      fireEvent.click(confirm);
      await reloadRequested;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    const safety = await readSafetySnapshot();
    const row = safety.treeRows.find((entry) => entry.node_id === sceneId);
    const savedBody = safety.contentRows.find(
      (entry) => entry.id === row?.body_version_id,
    );
    expect(savedBody?.content).toBe(JSON.stringify(body(typed)));
    expect((await getNode(sceneId))?.content).toBe(
      JSON.stringify(body(restored)),
    );
    expect
      .soft(diskAtSafety, "external writes by safety snapshot creation")
      .toEqual([typed]);
    expect
      .soft(diskWritesAfterRestore, "external writes after DB restore")
      .toEqual([]);

    await restoreProjectSnapshot(getSafetySnapshotId(), "Safety snapshot");
    expect((await getNode(sceneId))?.content).toBe(JSON.stringify(body(typed)));
  });

  it.each([...metadataEditors, ["content", <FileBackedBodyInput />]] as const)(
    "blocks restore after a %s save failure and retries the same draft",
    async (field, editor) => {
      vi.useFakeTimers();
      const flushFailed = new Promise<void>((resolve) => {
        vi.spyOn(toast, "error").mockImplementation((message) => {
          if (message === restoreFlushFailed) resolve();
          return "";
        });
      });
      failingWrite =
        field === "content" ? "external_mount_write_file" : "tree_node_patch";
      finishMetadataWrite();

      render(editor);
      if (field === "title") fireEvent.doubleClick(screen.getByText(previous));
      const input = screen.getByRole("textbox");
      fireEvent.change(input, { target: { value: typed } });
      const confirm = await openRestoreConfirm();
      await act(async () => {
        fireEvent.click(confirm);
        await Promise.race([flushFailed, reloadRequested]);
      });

      const commands = invoke.mock.calls.map(([command]) => command);
      expect.soft(commands).toContain(failingWrite);
      expect
        .soft(commands.filter((cmd) => cmd === "project_snapshot_create"))
        .toHaveLength(1);
      expect.soft(commands).not.toContain("project_snapshot_apply_restore");
      expect.soft(toast.error).toHaveBeenCalledWith(restoreFlushFailed);
      expect.soft(input).toBeInTheDocument();
      expect.soft(input).toHaveValue(typed);
      if (field === "content") {
        expect.soft(hasPendingWriteBack(sceneId)).toBe(true);
        expect
          .soft((await getNode(sceneId))?.content)
          .toBe(JSON.stringify(body(typed)));
      } else {
        expect.soft((await getNode(sceneId))?.[field]).toBe(previous);
      }

      failingWrite = undefined;
      expect(confirm).toBeInTheDocument();
      expect(confirm).toBeEnabled();
      await act(async () => {
        fireEvent.click(confirm);
        await reloadRequested;
      });
      expect(reload).toHaveBeenCalledTimes(1);

      if (field === "content") {
        expect(diskAtSafety).toEqual([typed]);
        expect(hasPendingWriteBack(sceneId)).toBe(false);
      } else {
        const safety = await readSafetySnapshot();
        expect(
          safety.treeRows.find((row) => row.node_id === sceneId)?.[field],
        ).toBe(typed);
      }
    },
  );
});
