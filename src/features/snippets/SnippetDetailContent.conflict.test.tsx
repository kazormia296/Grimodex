// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { getTableColumns } from "drizzle-orm";
import { useEditorStore } from "@/features/editor/editorStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { snippets } from "@/db/schema";
import { enqueueIpc } from "@/lib/ipcQueue";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  detailDraftKey,
  encodeDocumentKey,
} from "@/features/editor/document/documentKey";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { Snippet } from "./api";
import { SnippetDetailContent } from "./SnippetDetailContent";
import { SnippetPanel } from "./SnippetPanel";
import { OverlayLayer } from "@/features/layout/OverlayLayer";
import { buildDefaultLayoutState } from "@/features/layout/layoutStateUtils";
import { useLayoutStore } from "@/features/layout/layoutStore";
import { useSnippetStore } from "./snippetStore";

// bridge の `invoke` の戻り。`@/types` の import は scope の walker が解決できないので、ここで写す。
type GrimodexIpcErrorCode = string;
type GrimodexInvokeEnvelope =
  | { ok: true; value: unknown }
  | {
      ok: false;
      error: string;
      errorInfo?: {
        code: string;
        message: string;
        outcome: string;
        retryable: boolean;
      };
    };

const snippet: Snippet = {
  id: "snippet-1",
  projectId: "project-1",
  title: "元の題",
  content: "<p>元の本文</p>",
  tagsCache: null,
  contentSource: null,
  sceneId: null,
  sourceChatMessageId: null,
  usageCount: 0,
  version: 3,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
};
const workspace = { path: "/test.gdx", openRevision: 1 };
const documentKey = { kind: "snippet", id: snippet.id } as const;
const banner = "external-edit-conflict";
const draftTitle = "手元の題";
let row: Snippet;
const select = vi.fn<() => Promise<void>>();
let missing = false;
const draftKey = detailDraftKey(documentKey);
const notice = (key: typeof documentKey | typeof draftKey) => ({
  documentKey: key,
  sceneId: snippet.id,
  entityId: snippet.id,
  domain: "snippet",
  opType: "snippet.update",
});
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function versionMismatch(id = snippet.id, base = 3, actual = 7) {
  return `Snippet '${id}' version conflict: expected ${base} but database has ${actual}`;
}

function rejectedWrite(
  message = versionMismatch(),
  code: GrimodexIpcErrorCode = "UNKNOWN",
): GrimodexInvokeEnvelope {
  return {
    ok: false,
    error: message,
    errorInfo: { code, message, outcome: "failed", retryable: false },
  };
}

const write = vi.fn(
  async (payload: {
    snippetId: string;
    baseVersion: number;
    title?: string;
    content?: string;
  }): Promise<GrimodexInvokeEnvelope> => {
    if (payload.baseVersion !== row.version) {
      return rejectedWrite(
        versionMismatch(payload.snippetId, payload.baseVersion, row.version),
      );
    }
    row = {
      ...row,
      ...(payload.title !== undefined && { title: payload.title }),
      ...(payload.content !== undefined && { content: payload.content }),
      version: row.version + 1,
    };
    return {
      ok: true,
      value: {
        entityId: row.id,
        version: row.version,
        undoJournalId: `undo-${row.version}`,
      },
    };
  },
);

function delayWriteRejection() {
  let reply!: () => void;
  write.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = () => resolve(rejectedWrite());
    }),
  );
  return reply;
}

function openDetail() {
  const detail = (current: Snippet, active = true) => (
    <SnippetDetailContent
      snippet={current}
      isActive={active}
      onSave={useSnippetStore.getState().update}
      onDelete={vi.fn()}
    />
  );
  const view = render(detail(snippet));
  const title = view.getByTestId("snippet-detail-title");
  return {
    ...view,
    title,
    activate: (active: boolean) => view.rerender(detail(snippet, active)),
    switchSnippet: () => view.rerender(detail({ ...snippet, id: "other" })),
    editTitle: (value = draftTitle) =>
      fireEvent.change(title, { target: { value } }),
  };
}

const runDebounce = () => act(() => vi.advanceTimersByTimeAsync(2_000));

beforeEach(() => {
  vi.useFakeTimers();
  write.mockClear();
  missing = false;
  select.mockReset().mockResolvedValue(undefined);
  row = { ...snippet, title: "外の題", version: 7 };
  publishCurrentProjectId(snippet.projectId);
  setCurrentWorkspaceIdentity(workspace);
  useSnippetStore.setState({ entries: [snippet], selectedSnippet: snippet });
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: () => () => {},
    invoke: async (
      cmd: string,
      args: { sql?: string; payload: Parameters<typeof write>[0] },
    ) => {
      if (cmd === "snippet_update") return write(args.payload);
      if (cmd === "db_execute") {
        if (/from "snippets"/.test(args.sql ?? "")) await select();
        const columns = getTableColumns(snippets);
        const data = Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            column.name,
            row[key as keyof Snippet] ?? null,
          ]),
        );
        return {
          ok: true,
          value: {
            rows:
              !missing && /from "snippets"/.test(args.sql ?? "") ? [data] : [],
          },
        };
      }
      return { ok: true, value: null };
    },
  });
});

afterEach(() => {
  act(() => discardAllAutoSaves());
  cleanup();
  useExternalWriteStore.getState().clear();
  useGlobalHistoryStore.getState().clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("断片の詳細欄の保存競合", () => {
  describe.each([
    ["共有→共有", documentKey, documentKey],
    ["専用→専用", draftKey, draftKey],
    ["共有＋専用", documentKey, draftKey],
    ["専用＋共有", draftKey, documentKey],
  ] as const)("%s", (_label, first, next) => {
    it.each(["描画前", "最初のSELECT", "APIのSELECT", "bridge待ち"])(
      "%sに替わった帯は旧押下で解決できない",
      async (point) => {
        const detail = openDetail();
        detail.editTitle();
        const store = useExternalWriteStore.getState();
        act(() => store.pushConflict(notice(first)));
        const button = detail.getByTestId("external-edit-keep");
        const b = notice(next);
        const replace = () => {
          if (first === next) store.shiftConflict(first);
          store.pushConflict(b);
        };
        const stop = gate();
        if (point !== "描画前") {
          if (point !== "最初のSELECT") select.mockResolvedValueOnce(undefined);
          select.mockImplementationOnce(async () => {
            if (point !== "bridge待ち") return stop.promise;
            for (let i = 0; i < 4; i++)
              void enqueueIpc("hold", () => stop.promise, null);
          });
        }
        await act(async () => {
          if (point === "描画前") replace();
          fireEvent.click(button);
        });
        if (point !== "描画前") {
          expect(select).toHaveBeenCalledTimes(
            point === "最初のSELECT" ? 1 : 2,
          );
          await act(async () => {
            replace();
            stop.release();
          });
        }
        expect(write).not.toHaveBeenCalled();
        expect(row.title).toBe("外の題");
        expect(detail.title).toHaveValue(draftTitle);
        expect(useExternalWriteStore.getState().conflicts).toContain(b);
        expect(
          hasExternalEditConflictForStateKey(encodeDocumentKey(next)),
        ).toBe(true);
        expect(detail.getByTestId(banner)).toBeInTheDocument();
      },
    );
  });

  it.each(["存続", "交替"])("送信済みの間の追記：帯が%s", async (mode) => {
    const detail = openDetail();
    detail.editTitle();
    row.version = 8;
    const store = useExternalWriteStore.getState();
    const a = notice(documentKey);
    act(() => store.pushConflict(a));
    const stop = gate();
    const save = write.getMockImplementation()!;
    write.mockImplementationOnce(async (payload) => {
      await stop.promise;
      return save(payload);
    });
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    expect(write).toHaveBeenCalledTimes(1);
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    detail.editTitle("追記");
    const b = notice(documentKey);
    await act(async () => {
      if (mode === "交替") {
        store.shiftConflict(documentKey);
        store.pushConflict(b);
      }
      stop.release();
    });
    expect(write.mock.calls.map(([p]) => p.baseVersion)).toEqual(
      mode === "交替" ? [8] : [8, 9],
    );
    expect(row.title).toBe(mode === "交替" ? draftTitle : "追記");
    expect(detail.title).toHaveValue("追記");
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(
      mode === "交替" ? b : undefined,
    );
  });

  it.each(["選択解除", "X→Y→X", "作品", "開き直し", "inert", "unmount"])(
    "読取中に%sなら旧押下は書かない",
    async (exit) => {
      const detail = openDetail();
      detail.editTitle();
      act(() =>
        useExternalWriteStore.getState().pushConflict(notice(documentKey)),
      );
      const stop = gate();
      select.mockReturnValueOnce(stop.promise);
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      await act(async () => {
        const { setSelectedSnippet } = useSnippetStore.getState();
        if (exit === "選択解除") setSelectedSnippet(null);
        if (exit === "X→Y→X") {
          setSelectedSnippet({ ...snippet, id: "Y" });
          setSelectedSnippet(snippet);
        }
        if (exit === "作品") publishCurrentProjectId("Y");
        if (exit === "開き直し")
          setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
        if (exit === "inert") detail.container.setAttribute("inert", "");
        if (exit === "unmount") detail.unmount();
        stop.release();
      });
      expect(write).not.toHaveBeenCalled();
      expect(row.title).toBe("外の題");
      expect(
        hasExternalEditConflictForStateKey(encodeDocumentKey(documentKey)),
      ).toBe(true);
    },
  );

  it("表示した両帯だけを解決し、描画前の連打は一回だけ引き受ける", async () => {
    const detail = openDetail();
    detail.editTitle();
    const store = useExternalWriteStore.getState();
    const other = notice({ ...documentKey, id: "Y" });
    act(() => {
      store.pushConflict(notice(documentKey));
      store.pushConflict(notice(draftKey));
    });
    const stop = gate();
    select.mockReturnValueOnce(stop.promise);
    await act(async () => {
      const button = detail.getByTestId("external-edit-keep");
      fireEvent.click(button);
      fireEvent.click(button);
      fireEvent.click(detail.getByTestId("external-edit-reload"));
    });
    expect(select).toHaveBeenCalledOnce();
    await act(async () => {
      store.pushConflict(other);
      stop.release();
    });
    expect(write).toHaveBeenCalledOnce();
    expect(row.title).toBe(draftTitle);
    expect(useExternalWriteStore.getState().conflicts).toEqual([other]);
    expect(
      hasExternalEditConflictForStateKey(encodeDocumentKey(draftKey)),
    ).toBe(false);
  });

  it.each(["後続の保持", "別面で解決"])(
    "旧SELECTの決着前にBを%sしても許可を共有しない",
    async (mode) => {
      const detail = openDetail();
      detail.editTitle();
      const store = useExternalWriteStore.getState();
      act(() => store.pushConflict(notice(documentKey)));
      const stop = gate();
      select.mockReturnValueOnce(stop.promise);
      const press = () =>
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      await act(async () => press());
      act(() => {
        store.shiftConflict(documentKey);
        store.pushConflict(notice(documentKey));
      });
      await act(async () => {
        if (mode === "後続の保持") press();
        else store.shiftConflict(documentKey);
        stop.release();
      });
      await act(async () => {
        await flushAllAutoSaves().catch(() => {});
      });
      expect(write.mock.calls.map(([p]) => p.baseVersion)).toEqual([
        mode === "後続の保持" ? 7 : 3,
      ]);
      expect(row.title).toBe(mode === "後続の保持" ? draftTitle : "外の題");
      expect(detail.title).toHaveValue(draftTitle);
    },
  );

  it.each([
    "最初に行なし",
    "読取失敗",
    "APIで行なし",
    "版拒否",
    "投影失敗",
    "投影は版10",
  ])("%sを未送信／実際の成功と区別する", async (mode) => {
    const detail = openDetail();
    detail.editTitle();
    row.version = 8;
    const store = useExternalWriteStore.getState();
    const a = notice(documentKey);
    act(() => store.pushConflict(a));
    if (mode === "最初に行なし") missing = true;
    if (mode === "読取失敗") select.mockRejectedValueOnce(new Error("read"));
    if (mode === "APIで行なし")
      select
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          missing = true;
        });
    if (mode === "版拒否")
      write.mockResolvedValueOnce(
        rejectedWrite(versionMismatch(snippet.id, 8, 9)),
      );
    if (mode.startsWith("投影")) {
      select
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          if (mode === "投影失敗") throw new Error("projection");
          row.version = 10;
          detail.editTitle("追記");
        });
    }
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    await runDebounce();
    const bases = write.mock.calls.map(([p]) => p.baseVersion);
    expect(bases).toEqual(
      mode === "投影は版10"
        ? [8, 9]
        : mode === "版拒否" || mode === "投影失敗"
          ? [8]
          : [],
    );
    expect(row.title).toBe(mode.startsWith("投影") ? draftTitle : "外の題");
    expect(detail.title).toHaveValue(
      mode === "投影は版10" ? "追記" : draftTitle,
    );
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(
      mode === "投影失敗" ? undefined : a,
    );
  });

  it("投影の読取失敗後も一覧からの再選択と挿入は保存した本文を使う", async () => {
    row = { ...snippet };
    const view = render(<SnippetPanel />);
    await act(async () => {});
    const editor = () =>
      view.container.querySelector<HTMLElement & { editor: Editor }>(
        ".ProseMirror",
      )!.editor;
    fireEvent.change(view.getByTestId("snippet-detail-title"), {
      target: { value: draftTitle },
    });
    act(() =>
      editor().commands.setContent("<p>手元の本文</p>", { emitUpdate: true }),
    );
    row = { ...row, version: 7 };
    act(() =>
      useExternalWriteStore.getState().pushConflict(notice(documentKey)),
    );
    const save = write.getMockImplementation()!;
    write.mockImplementationOnce(async (p) => {
      const result = await save(p);
      fireEvent.contextMenu(view.getByTestId(`snippet-item-${snippet.id}`));
      select.mockRejectedValueOnce(new Error("projection"));
      return result;
    });
    await act(async () =>
      fireEvent.click(view.getByTestId("external-edit-keep")),
    );
    expect(write).toHaveBeenCalledOnce();
    expect(view.queryByTestId(banner)).toBeNull();
    expect(row).toMatchObject({ title: draftTitle, version: 8 });
    expect(useSnippetStore.getState().selectedSnippet).toMatchObject(row);
    const insert = vi
      .spyOn(useEditorStore.getState(), "insertFromSnippet")
      .mockReturnValue(false);
    try {
      fireEvent.click(view.getByTestId("snippet-context-insert"));
      expect(insert).toHaveBeenCalledWith(
        snippet.id,
        row.content,
        "human",
        null,
        undefined,
        null,
      );
      insert.mockClear();
      const panel = view.getByTestId("snippet-panel");
      fireEvent.keyDown(panel, { key: "Escape" });
      fireEvent.click(view.getByTestId(`snippet-item-${snippet.id}`));
      expect(view.getByTestId("snippet-detail-title")).toHaveValue(draftTitle);
      expect(editor().getText()).toBe("手元の本文");
      fireEvent.keyDown(panel, { key: "Enter", ctrlKey: true, metaKey: true });
      expect(insert).toHaveBeenCalledWith(
        snippet.id,
        row.content,
        "human",
        null,
        undefined,
        null,
      );
      expect(
        useGlobalHistoryStore.getState().past.map((c) => c.operationId),
      ).toEqual(["undo-8"]);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      insert.mockRestore();
    }
  });

  it.each(["読取不能", "作品の切替", "同じパスの開き直し"])(
    "投影の回復中に%sなら古い一覧を使わず、新しい作品には触れない",
    async (mode) => {
      const detail = openDetail();
      detail.editTitle();
      act(() =>
        useExternalWriteStore.getState().pushConflict(notice(documentKey)),
      );
      const other = {
        ...snippet,
        title: "別の行",
        projectId: mode === "作品の切替" ? "Y" : snippet.projectId,
      };
      const save = write.getMockImplementation()!;
      write.mockImplementationOnce(async (p) => {
        const result = await save(p);
        select
          .mockRejectedValueOnce(new Error("projection"))
          .mockImplementationOnce(async () => {
            if (mode === "読取不能") throw new Error("read");
            publishCurrentProjectId(other.projectId);
            if (mode === "同じパスの開き直し")
              setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
            useSnippetStore.setState({
              entries: [other],
              selectedSnippet: other,
            });
          });
        return result;
      });
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(write).toHaveBeenCalledOnce();
      expect(row.title).toBe(draftTitle);
      expect(useSnippetStore.getState().entries).toEqual(
        mode === "読取不能" ? [] : [other],
      );
      expect(useSnippetStore.getState().selectedSnippet).toBe(
        mode === "読取不能" ? null : other,
      );
      expect(
        useGlobalHistoryStore.getState().past.map((c) => c.operationId),
      ).toEqual(mode === "読取不能" ? ["undo-8"] : []);
    },
  );

  it.each(["作品", "同じパス"])(
    "送信後に%sを開き直しても、旧作品の成功は一覧・選択・履歴へ投影しない",
    async (change) => {
      const detail = openDetail();
      detail.editTitle();
      act(() =>
        useExternalWriteStore.getState().pushConflict(notice(documentKey)),
      );
      const stop = gate(),
        save = write.getMockImplementation()!;
      write.mockImplementationOnce(async (p) => {
        await stop.promise;
        return save(p);
      });
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(write).toHaveBeenCalledOnce();
      const current = {
        ...snippet,
        title: "別の行",
        projectId: change === "作品" ? "Y" : snippet.projectId,
      };
      await act(async () => {
        publishCurrentProjectId(current.projectId);
        if (change === "同じパス")
          setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
        useSnippetStore.setState({
          entries: [current],
          selectedSnippet: current,
        });
        stop.release();
      });
      expect(row.title).toBe(draftTitle);
      expect(useSnippetStore.getState().selectedSnippet).toBe(current);
      expect(useSnippetStore.getState().entries).toEqual([current]);
      expect(useGlobalHistoryStore.getState().past).toEqual([]);
      expect(
        hasExternalEditConflictForStateKey(encodeDocumentKey(documentKey)),
      ).toBe(true);
    },
  );

  it.each([false, true])(
    "送信済みで欄を出し直すと成功した題と残稿を区別する（追記=%s）",
    async (append) => {
      const first = openDetail();
      first.editTitle();
      const a = notice(documentKey);
      act(() => useExternalWriteStore.getState().pushConflict(a));
      const stop = gate(),
        save = write.getMockImplementation()!;
      write.mockImplementationOnce(async (p) => {
        await stop.promise;
        return save(p);
      });
      await act(async () =>
        fireEvent.click(first.getByTestId("external-edit-keep")),
      );
      if (append) first.editTitle("残稿");
      first.unmount();
      const second = openDetail();
      expect(second.title).toHaveValue(snippet.title);
      await act(async () => stop.release());
      expect(write).toHaveBeenCalledOnce();
      expect(row.title).toBe(draftTitle);
      expect(second.title).toHaveValue(append ? "残稿" : snippet.title);
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
      expect(
        useGlobalHistoryStore.getState().past.map((c) => c.operationId),
      ).toEqual(["undo-8"]);
      if (!append) await act(async () => flushAllAutoSaves());
    },
  );

  it("狭幅パネルの Escape で選択を解除したら、読取待ちの題を書かない", async () => {
    const view = render(
      <div style={{ width: 320 }}>
        <SnippetPanel />
      </div>,
    );
    await act(async () => {});
    const title = view.getByTestId("snippet-detail-title");
    fireEvent.change(title, { target: { value: draftTitle } });
    const a = notice(documentKey);
    act(() => useExternalWriteStore.getState().pushConflict(a));
    const stop = gate();
    select.mockReturnValueOnce(stop.promise);
    await act(async () =>
      fireEvent.click(view.getByTestId("external-edit-keep")),
    );
    fireEvent.keyDown(view.getByTestId("snippet-panel"), { key: "Escape" });
    expect(view.getByTestId("snippet-detail-placeholder")).toBeInTheDocument();
    await act(async () => stop.release());
    expect(row.title).toBe("外の題");
    expect(write).not.toHaveBeenCalled();
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
  });

  it("保持の読取中に元に戻した題は、書かず、後の通常保存にも新しい版を貸さない", async () => {
    const detail = openDetail();
    detail.editTitle();
    act(() =>
      useExternalWriteStore.getState().pushConflict(notice(documentKey)),
    );
    const stop = gate();
    select.mockReturnValueOnce(stop.promise);
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    detail.editTitle(snippet.title);
    await act(async () => stop.release());
    expect(write).not.toHaveBeenCalled();
    expect(detail.queryByTestId(banner)).toBeNull();
    detail.editTitle("後の題");
    await runDebounce();
    expect(write).not.toHaveBeenCalled();
    expect(row.title).toBe("外の題");
    expect(detail.title).toHaveValue("後の題");
    expect(
      hasExternalEditConflictForStateKey(encodeDocumentKey(draftKey)),
    ).toBe(true);
  });

  it("APIのSELECT中に元に戻した題はbridgeに一度も送らない", async () => {
    const detail = openDetail();
    detail.editTitle();
    act(() =>
      useExternalWriteStore.getState().pushConflict(notice(documentKey)),
    );
    const stop = gate();
    select.mockResolvedValueOnce(undefined).mockReturnValueOnce(stop.promise);
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    detail.editTitle(snippet.title);
    await act(async () => stop.release());
    expect(write).not.toHaveBeenCalled();
    expect(row.title).toBe("外の題");
    expect(detail.queryByTestId(banner)).toBeNull();
  });

  it("作業場を開き直した後に書けた題だけの退避元は全体flushを塞がない", async () => {
    const detail = openDetail();
    detail.editTitle();
    act(() =>
      useExternalWriteStore.getState().pushConflict(notice(documentKey)),
    );
    const stop = gate(),
      save = write.getMockImplementation()!;
    write.mockImplementationOnce(async (p) => {
      await stop.promise;
      return save(p);
    });
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    await act(async () => {
      setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      stop.release();
    });
    detail.unmount();
    await act(async () => flushAllAutoSaves());
    expect(write).toHaveBeenCalledOnce();
    expect(row.title).toBe(draftTitle);
  });

  it("追記で空欄に戻した題の保存が開き直し後に成功しても、退避元はclean", async () => {
    const detail = openDetail();
    detail.editTitle();
    act(() =>
      useExternalWriteStore.getState().pushConflict(notice(documentKey)),
    );
    const one = gate(),
      two = gate(),
      save = write.getMockImplementation()!;
    write.mockImplementationOnce(async (p) => {
      await one.promise;
      return save(p);
    });
    write.mockImplementationOnce(async (p) => {
      await two.promise;
      return save(p);
    });
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    detail.editTitle("");
    await act(async () => one.release());
    expect(write.mock.calls.map(([p]) => p.title)).toEqual([
      draftTitle,
      snippet.title,
    ]);
    await act(async () => {
      setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      two.release();
    });
    detail.unmount();
    await act(async () => flushAllAutoSaves());
    expect(write).toHaveBeenCalledTimes(2);
    expect(row.title).toBe(snippet.title);
  });

  it("実overlayを閉じて再表示しても、保持のSELECTは書込みに進まない", async () => {
    const layout = buildDefaultLayoutState({ allInactive: true });
    layout.overlays = { left: { panel: "snippets" }, right: { panel: null } };
    useLayoutStore.setState({ layout, openOverlay: null });
    const view = render(<OverlayLayer side="left" />);
    const toggle = () => useLayoutStore.getState().toggleOverlay("left");
    await act(async () => toggle());
    const title = view.getByTestId("snippet-detail-title");
    fireEvent.change(title, { target: { value: draftTitle } });
    const a = notice(documentKey);
    act(() => useExternalWriteStore.getState().pushConflict(a));
    const stop = gate();
    select.mockReturnValueOnce(stop.promise);
    await act(async () =>
      fireEvent.click(view.getByTestId("external-edit-keep")),
    );
    act(toggle);
    expect(title.closest("[inert]")).not.toBeNull();
    act(toggle);
    await act(async () => stop.release());
    expect(write).not.toHaveBeenCalled();
    expect(title).toHaveValue(draftTitle);
    expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
  });

  it("稿のない専用帯の保持も、読取中の後着を消さない", async () => {
    const detail = openDetail();
    const store = useExternalWriteStore.getState();
    const d = notice(draftKey),
      b = notice(documentKey);
    act(() => store.pushConflict(d));
    const stop = gate();
    select.mockReturnValueOnce(stop.promise);
    await act(async () =>
      fireEvent.click(detail.getByTestId("external-edit-keep")),
    );
    await act(async () => {
      store.pushConflict(b);
      stop.release();
    });
    expect(detail.title).toHaveValue(snippet.title);
    expect(useExternalWriteStore.getState().conflicts).toEqual([d, b]);
    expect(
      hasExternalEditConflictForStateKey(encodeDocumentKey(draftKey)),
    ).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["成功", "拒否"])(
    "非アクティブ→復帰、送信済みの%sだけが決着する",
    async (result) => {
      const detail = openDetail();
      detail.editTitle();
      const a = notice(documentKey);
      act(() => useExternalWriteStore.getState().pushConflict(a));
      const stop = gate();
      const save = write.getMockImplementation()!;
      write.mockImplementationOnce(async (p) => {
        await stop.promise;
        return result === "成功" ? save(p) : rejectedWrite();
      });
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(write).toHaveBeenCalledOnce();
      detail.editTitle("追記");
      detail.activate(false);
      detail.activate(true);
      await act(async () => stop.release());
      await runDebounce();
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
      expect(write).toHaveBeenCalledOnce();
      expect(row.title).toBe(result === "成功" ? draftTitle : "外の題");
      expect(detail.title).toHaveValue("追記");
      expect(useExternalWriteStore.getState().conflicts[0]).toBe(a);
    },
  );

  it("題の保存が native の版違いで拒まれると帯が出る", async () => {
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();

    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        snippetId: snippet.id,
        baseVersion: 3,
        title: draftTitle,
      }),
    );
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(detail.title).toHaveValue(draftTitle);
    expect(row.title).toBe("外の題");
  });

  it("帯の「保持」で最新の版を使って題だけを保存できる", async () => {
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    row = { ...row, content: "<p>外の本文</p>", version: 8 };

    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseVersion: 8, title: draftTitle }),
    );
    expect(write.mock.lastCall?.[0]).not.toHaveProperty("content");
    expect(row).toMatchObject({
      title: draftTitle,
      content: "<p>外の本文</p>",
      version: 9,
    });
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
  });

  it.each([
    ["通信障害", rejectedWrite("connection failed", "IPC_BACKEND_UNAVAILABLE")],
    ["ライセンス拒否", rejectedWrite("LICENSE_DENIED: editing is unavailable")],
    ["別 id の版違い", rejectedWrite(versionMismatch("other"))],
    ["文言だけ似た拒否", rejectedWrite(`${versionMismatch()} (cache)`)],
    [
      "nativeMismatch が偽（期待版と同じ）",
      rejectedWrite(versionMismatch(snippet.id, 3, 3)),
    ],
  ])("%s では帯を出さない", async (_label, failure) => {
    write.mockResolvedValueOnce(failure);
    const detail = openDetail();
    detail.editTitle();
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow(
        "snippet detail save not persisted",
      );
    });

    expect(write).toHaveBeenCalledOnce();
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    expect(detail.title).toHaveValue(draftTitle);
  });

  it.each(["開始時", "拒否時"])(
    "取り消し・やり直しの返事待ちが保存の%sにあれば帯を出さない",
    async (phase) => {
      const reply = delayWriteRejection();
      useGlobalHistoryStore.setState({ isReplaying: phase === "開始時" });
      const detail = openDetail();
      detail.editTitle();
      await runDebounce();
      expect(write).toHaveBeenCalledOnce();

      await act(async () => {
        useGlobalHistoryStore.setState({ isReplaying: phase === "拒否時" });
        reply();
      });

      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
      expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    },
  );

  it.each(["作業場を開き直す", "別の断片を開く", "詳細欄を閉じる"])(
    "保存中に%sと拒否の返事で帯を出さない",
    async (change) => {
      const reply = delayWriteRejection();
      const detail = openDetail();
      detail.editTitle();
      await runDebounce();
      expect(write).toHaveBeenCalledOnce();

      if (change === "作業場を開き直す") {
        setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      } else if (change === "別の断片を開く") {
        detail.switchSnippet();
      } else {
        detail.unmount();
      }
      await act(async () => reply());

      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it("保存拒否で出た帯が残っている間は入力しても自動保存の書込みが増えない", async () => {
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(write).toHaveBeenCalledOnce();

    detail.editTitle("帯が出た後の題");
    await runDebounce();

    expect(write).toHaveBeenCalledOnce();
    expect(detail.getByTestId(banner)).toBeInTheDocument();
  });

  it("既存の競合の帯が出ている間は自動保存も明示 flush も書き込まない", async () => {
    const detail = openDetail();
    act(() => {
      useExternalWriteStore.getState().pushConflict({
        documentKey,
        sceneId: snippet.id,
        domain: "snippet",
        opType: "snippet.update",
        entityId: snippet.id,
      });
    });
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    detail.editTitle();
    await runDebounce();
    await act(async () => {
      await expect(flushAllAutoSaves()).rejects.toThrow(
        "unresolved external edit conflict",
      );
    });
    expect(write).not.toHaveBeenCalled();
  });
});
