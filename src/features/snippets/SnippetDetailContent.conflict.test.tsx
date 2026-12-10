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
const conflictToast = () => i18next.t("snippets.store.editConflict");
const draftTitle = "手元の題";
let row: Snippet;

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
  const detail = (current: Snippet, inactive = false) => (
    <div inert={inactive} aria-hidden={inactive}>
      <SnippetDetailContent
        snippet={current}
        onSave={useSnippetStore.getState().update}
        onDelete={vi.fn()}
      />
    </div>
  );
  const view = render(detail(snippet));
  const title = view.getByTestId("snippet-detail-title");
  return {
    ...view,
    title,
    setInactive: (inactive: boolean) =>
      view.rerender(detail(snippet, inactive)),
    switchSnippet: () => view.rerender(detail({ ...snippet, id: "other" })),
    editTitle: (value = draftTitle) =>
      fireEvent.change(title, { target: { value } }),
  };
}

const runDebounce = () => act(() => vi.advanceTimersByTimeAsync(2_000));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(toast, "error").mockImplementation(() => "test-toast");
  write.mockClear();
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
        const columns = getTableColumns(snippets);
        const data = Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            column.name,
            row[key as keyof Snippet] ?? null,
          ]),
        );
        return {
          ok: true,
          value: { rows: /from "snippets"/.test(args.sql ?? "") ? [data] : [] },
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
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("断片の詳細欄の保存競合", () => {
  it("通知の重複: 題だけの版違いでは帯を出し、下書きを残し、トーストは出さない", async () => {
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
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("通知の重複: 詳細欄を介さない store 更新の版違いではトーストを残す", async () => {
    const outcome = await useSnippetStore
      .getState()
      .update(
        snippet.id,
        { title: draftTitle },
        { baseVersion: snippet.version },
      );

    expect(outcome.persisted).toBe(false);
    expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictToast());
  });

  it("通知の重複: 保存中にスロットが非表示ならトーストを出し、戻ると帯と下書きが残る", async () => {
    const reply = delayWriteRejection();
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();

    detail.setInactive(true);
    await act(async () => reply());
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictToast());

    detail.setInactive(false);
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(detail.title).toHaveValue(draftTitle);
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();
  });

  it("通知の重複: 「保持」が再び版違いならトーストを1回出し、帯と下書きを残す", async () => {
    const detail = openDetail();
    detail.editTitle();
    await runDebounce();
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();

    write.mockImplementationOnce(async ({ snippetId, baseVersion }) => {
      row = { ...row, version: 8 };
      return rejectedWrite(
        versionMismatch(snippetId, baseVersion, row.version),
      );
    });
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });

    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseVersion: 7, title: draftTitle }),
    );
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(detail.title).toHaveValue(draftTitle);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictToast());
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
    [
      "通信障害",
      rejectedWrite("connection failed", "IPC_BACKEND_UNAVAILABLE"),
      "updateFailed",
    ],
    [
      "ライセンス拒否",
      rejectedWrite("LICENSE_DENIED: editing is unavailable"),
      "updateFailed",
    ],
    ["別 id の版違い", rejectedWrite(versionMismatch("other")), "editConflict"],
    [
      "文言だけ似た拒否",
      rejectedWrite(`${versionMismatch()} (cache)`),
      "editConflict",
    ],
    [
      "nativeMismatch が偽（期待版と同じ）",
      rejectedWrite(versionMismatch(snippet.id, 3, 3)),
      "editConflict",
    ],
  ])(
    "通知の重複: %s では帯を出さずトーストを残す",
    async (_label, failure, key) => {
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
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        i18next.t(`snippets.store.${key}`),
      );
    },
  );

  it.each(["開始時", "拒否時"])(
    "通知の重複: 取り消し・やり直しの返事待ちが保存の%sにあればトーストを残す",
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
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictToast());
    },
  );

  it.each(["作業場を開き直す", "別の断片を開く", "詳細欄を閉じる"])(
    "通知の重複: 保存中に%sと拒否の返事ではトーストを残す",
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
      expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(conflictToast());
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
