// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import i18next from "i18next";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { snippets } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { Snippet } from "./api";
import { detailDraftKey } from "@/features/editor/document/documentKey";
import { defaultEditorDocumentServices } from "@/features/editor/document/saveEditorDocument";
import { SnippetDetailContent } from "./SnippetDetailContent";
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
const readRow = vi.fn((): Snippet | undefined => row);
const conflictMessage = () => i18next.t("snippets.store.editConflict");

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
    title: string;
  }): Promise<GrimodexInvokeEnvelope> => {
    if (payload.baseVersion !== row.version) {
      return rejectedWrite(
        versionMismatch(payload.snippetId, payload.baseVersion, row.version),
      );
    }
    row = { ...row, title: payload.title, version: row.version + 1 };
    return { ok: true, value: { entityId: row.id, version: row.version } };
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
  const detail = (current: Snippet) => (
    <SnippetDetailContent
      snippet={current}
      onSave={useSnippetStore.getState().update}
      onDelete={vi.fn()}
    />
  );
  const view = render(detail(snippet));
  const title = view.getByTestId("snippet-detail-title");
  return {
    ...view,
    title,
    switchSnippet: () => view.rerender(detail({ ...snippet, id: "other" })),
    editTitle: (value = draftTitle) =>
      fireEvent.change(title, { target: { value } }),
  };
}

const runDebounce = () => act(() => vi.advanceTimersByTimeAsync(2_000));

beforeEach(() => {
  vi.useFakeTimers();
  write.mockClear();
  vi.spyOn(toast, "error").mockClear();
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
        const current = /from "snippets"/.test(args.sql ?? "") && readRow();
        if (!current) return { ok: true, value: { rows: [] } };
        const columns = getTableColumns(snippets);
        const data = Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            column.name,
            current[key as keyof Snippet] ?? null,
          ]),
        );
        return {
          ok: true,
          value: { rows: [data] },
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("断片の詳細欄の保存競合", () => {
  it.each(["自動保存", "明示 flush"])(
    "題だけの%sが初めて版違いで拒まれると帯だけで知らせる",
    async (entry) => {
      const detail = openDetail();
      detail.editTitle();
      if (entry === "自動保存") {
        await runDebounce();
      } else {
        await act(async () => {
          await expect(flushAllAutoSaves()).rejects.toMatchObject({
            errors: [
              { cause: { snippetId: snippet.id, nativeMismatch: true } },
            ],
          });
        });
      }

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
      expect(write.mock.lastCall?.[0]).not.toHaveProperty("content");
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("詳細欄を開いていても中央からの更新は従来の通知と未保存結果を返す", async () => {
    const detail = openDetail();
    const outcome = await defaultEditorDocumentServices.updateSnippet(
      snippet.id,
      { content: "<p>中央</p>" },
      { baseVersion: snippet.version },
    );
    expect(outcome).toMatchObject({
      persisted: false,
      cause: { nativeMismatch: true },
    });
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictMessage());
  });

  it.each(["共有帯", "復元した題の専用帯"])(
    "%sの保持直後に外部版が進むと、再拒否はトーストで知らせる",
    async (source) => {
      let detail = openDetail();
      detail.editTitle();
      if (source === "共有帯") {
        await runDebounce();
      } else {
        // 離脱時の保存が失敗。開き直すと同じ題を回収して専用帯が出る。
        await act(async () => detail.unmount());
        expect(useExternalWriteStore.getState().conflicts).toEqual([]);
        detail = openDetail();
        await runDebounce();
      }
      expect(detail.getByTestId(banner)).toBeVisible();
      expect(detail.title).toHaveValue(draftTitle);
      const keys = () =>
        useExternalWriteStore.getState().conflicts.map((c) => c.documentKey);
      const initialKey =
        source === "共有帯" ? documentKey : detailDraftKey(documentKey);
      expect(keys()).toEqual([initialKey]);
      vi.mocked(toast.error).mockClear();
      readRow.mockImplementationOnce(() => {
        const read = row;
        row = { ...row, version: 8 };
        return read;
      });
      await act(async () => {
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      });

      expect(write).toHaveBeenCalledTimes(2);
      expect(write.mock.lastCall?.[0]).toMatchObject({
        baseVersion: 7,
        title: draftTitle,
      });
      expect(keys()).toEqual(
        source === "共有帯" ? [documentKey] : [initialKey, documentKey],
      );
      expect(detail.getByTestId(banner)).toBeVisible();
      expect(detail.title).toHaveValue(draftTitle);
      expect(row.title).toBe("外の題");
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictMessage());
    },
  );

  it("拒否の応答より別の競合が先着すると、帯を置換せずトーストで知らせる", async () => {
    const reply = delayWriteRejection();
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();
    const first = {
      documentKey,
      sceneId: snippet.id,
      domain: "snippet",
      opType: "snippet.delete",
      entityId: snippet.id,
    };
    await act(async () => {
      useExternalWriteStore.getState().pushConflict(first);
      reply();
    });
    expect(useExternalWriteStore.getState().conflicts).toEqual([first]);
    expect(detail.getByTestId(banner)).toBeVisible();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictMessage());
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
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it.each(["対象なし", "読取り失敗"])("%sの通知を残す", async (failure) => {
    const detail = openDetail();
    readRow.mockImplementationOnce(() => {
      if (failure === "読取り失敗") throw new Error("read failed");
      return undefined;
    });
    detail.editTitle();
    await runDebounce();
    expect(write).not.toHaveBeenCalled();
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      i18next.t(
        failure === "対象なし"
          ? "snippets.store.updateMissing"
          : "snippets.store.updateFailed",
      ),
    );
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
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictMessage());
    },
  );

  it.each([
    "作業場を開き直す",
    "別の作品を開く",
    "別の断片を開く",
    "詳細欄を閉じる",
  ])("保存中に%sと拒否の返事で帯を出さない", async (change) => {
    const reply = delayWriteRejection();
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();

    if (change === "作業場を開き直す") {
      setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
    } else if (change === "別の作品を開く") {
      publishCurrentProjectId("other-project");
    } else if (change === "別の断片を開く") {
      detail.switchSnippet();
    } else {
      detail.unmount();
    }
    await act(async () => reply());

    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictMessage());
  });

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
