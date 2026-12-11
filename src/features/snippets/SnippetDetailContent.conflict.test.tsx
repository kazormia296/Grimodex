// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { snippets } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { detailDraftKey } from "@/features/editor/document/documentKey";
import { hasExternalEditConflictForId } from "@/lib/externalEditConflictRegistry";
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
const draftTitle = "手元の題";
let row: Snippet;
let holdRead: (() => Promise<void>) | undefined;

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
  holdRead = undefined;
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
        if (/from "snippets"/.test(args.sql ?? "")) await holdRead?.();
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
  vi.useRealTimers();
});

describe("断片の詳細欄の保存競合", () => {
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

  it.each(["共有の差替え", "専用の差替え", "専用の後着", "専用から共有の後着"])(
    "保持の読取り中の%sでは新しい帯を選ぶまで題を書かない",
    async (scenario) => {
      const detail = openDetail();
      detail.editTitle();
      const store = useExternalWriteStore.getState();
      const shared = {
        documentKey,
        sceneId: snippet.id,
        domain: "snippet",
        opType: "update",
        entityId: snippet.id,
      };
      const draft = { ...shared, documentKey: detailDraftKey(documentKey) };
      const next = { ...(scenario.includes("共有") ? shared : draft) };
      act(() => {
        if (scenario !== "専用から共有の後着") store.pushConflict(shared);
        if (scenario === "専用の差替え" || scenario === "専用から共有の後着")
          store.pushConflict(draft);
      });
      let finish!: () => void;
      const read = new Promise<void>((resolve) => {
        finish = resolve;
      });
      holdRead = vi.fn(() => read);
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(holdRead).toHaveBeenCalledOnce();
      await act(async () => {
        if (scenario.endsWith("差替え")) store.shiftConflict(next.documentKey);
        store.pushConflict(next);
        row = { ...row, title: "後の題", version: 8 };
        finish();
      });
      await runDebounce();
      await expect(flushAllAutoSaves()).rejects.toThrow(
        "unresolved external edit conflict",
      );
      expect(write).not.toHaveBeenCalled();
      expect(row.title).toBe("後の題");
      expect(detail.title).toHaveValue(draftTitle);
      expect(useExternalWriteStore.getState().conflicts).toContain(next);
      expect(hasExternalEditConflictForId(snippet.id)).toBe(true);
      await act(async () =>
        fireEvent.click(detail.getByTestId("external-edit-keep")),
      );
      expect(write).toHaveBeenCalledOnce();
      expect(row.title).toBe(draftTitle);
    },
  );

  it.each(["保存内の再読取り", "専用帯の再描画前", "共有帯の再描画前"])(
    "%sで後着の帯の版を使って書かない",
    async (timing) => {
      const detail = openDetail();
      detail.editTitle();
      const store = useExternalWriteStore.getState();
      const next = {
        documentKey:
          timing === "共有帯の再描画前"
            ? detailDraftKey(documentKey)
            : documentKey,
        sceneId: snippet.id,
        domain: "snippet",
        opType: "update",
        entityId: snippet.id,
      };
      const before = {
        ...next,
        documentKey:
          timing === "専用帯の再描画前"
            ? detailDraftKey(documentKey)
            : documentKey,
      };
      act(() => store.pushConflict(before));
      row = { ...row, version: 8 };
      if (timing === "保存内の再読取り") {
        let finish!: () => void;
        holdRead = vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                finish = resolve;
              }),
          );
        await act(async () =>
          fireEvent.click(detail.getByTestId("external-edit-keep")),
        );
        expect(holdRead).toHaveBeenCalledTimes(2);
        await act(async () => {
          store.shiftConflict(documentKey);
          store.pushConflict(next);
          finish();
        });
      } else {
        const button = detail.getByTestId("external-edit-keep");
        await act(async () => {
          store.pushConflict(next);
          fireEvent.click(button);
        });
      }
      await runDebounce();
      expect(write).not.toHaveBeenCalled();
      expect(row.title).toBe("外の題");
      expect(detail.title).toHaveValue(draftTitle);
      expect(useExternalWriteStore.getState().conflicts).toContain(next);
      expect(hasExternalEditConflictForId(snippet.id)).toBe(true);
      act(() => {
        store.shiftConflict(documentKey);
        store.shiftConflict(detailDraftKey(documentKey));
      });
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow();
      });
      expect(
        write.mock.calls.every(
          ([patch]) => patch.baseVersion === snippet.version,
        ),
      ).toBe(true);
      expect(row.title).toBe("外の題");
      expect(detail.title).toHaveValue(draftTitle);
    },
  );

  it.each(["存続", "差替え", "後から登録", "押下直前に登録"])(
    "共有帯の保持で片付けるのは押下時の専用帯だけ（%s）",
    async (scenario) => {
      const detail = openDetail();
      const store = useExternalWriteStore.getState();
      const shared = {
        documentKey,
        sceneId: snippet.id,
        domain: "snippet",
        opType: "update",
        entityId: snippet.id,
      };
      const draft = { ...shared, documentKey: detailDraftKey(documentKey) };
      const next = { ...draft };
      act(() => {
        store.pushConflict(shared);
        if (scenario === "存続" || scenario === "差替え")
          store.pushConflict(draft);
      });
      await act(async () => {
        if (scenario === "押下直前に登録") store.pushConflict(draft);
        fireEvent.click(detail.getByTestId("external-edit-keep"));
        if (scenario === "差替え") store.shiftConflict(draft.documentKey);
        if (scenario === "後から登録" || scenario === "差替え")
          store.pushConflict(next);
      });
      const { conflicts } = useExternalWriteStore.getState();
      expect(conflicts).not.toContain(shared);
      const replaced = scenario === "差替え" || scenario === "後から登録";
      if (!replaced) {
        expect(conflicts).toHaveLength(0);
        expect(detail.queryByTestId(banner)).toBeNull();
      } else {
        expect(conflicts[0]).toBe(next);
        expect(detail.getByTestId(banner)).toBeInTheDocument();
      }
      expect(hasExternalEditConflictForId(snippet.id)).toBe(replaced);
    },
  );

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
