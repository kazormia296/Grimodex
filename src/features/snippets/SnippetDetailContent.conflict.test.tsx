// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { snippets } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { AnimatedSlotPanel } from "@/features/layout/AnimatedSlotPanel";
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
let nextSnippetRead: (() => Promise<GrimodexInvokeEnvelope | undefined>) | null;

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

function detail(current: Snippet) {
  return (
    <SnippetDetailContent
      key={current.id}
      snippet={current}
      onSave={useSnippetStore.getState().update}
      onDelete={vi.fn()}
    />
  );
}

vi.mock("@/features/layout/panelComponents", () => ({
  PANEL_COMPONENT_MAP: {
    snippets: () => detail(snippet),
    chat: () => null,
  },
}));

function openDetail() {
  const view = render(detail(snippet));
  const title = view.getByTestId("snippet-detail-title");
  return {
    ...view,
    title,
    switchSnippet: (id = "other") =>
      view.rerender(
        detail(
          id === snippet.id ? snippet : { ...snippet, id, title: "別の題" },
        ),
      ),
    editTitle: (value = draftTitle) =>
      fireEvent.change(title, { target: { value } }),
  };
}

async function keepWithDelayedRead(
  detail: Pick<ReturnType<typeof render>, "getByTestId">,
) {
  let start!: () => void;
  let reply!: (failure?: GrimodexInvokeEnvelope) => void;
  const started = new Promise<void>((resolve) => (start = resolve));
  const response = new Promise<GrimodexInvokeEnvelope | undefined>(
    (resolve) => (reply = resolve),
  );
  nextSnippetRead = () => {
    start();
    return response;
  };
  await act(async () => {
    fireEvent.click(detail.getByTestId("external-edit-keep"));
    await started;
  });
  return reply;
}

const runDebounce = () => act(() => vi.advanceTimersByTimeAsync(2_000));

beforeEach(() => {
  vi.useFakeTimers();
  write.mockClear();
  nextSnippetRead = null;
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
        const readsSnippet = /from "snippets"/.test(args.sql ?? "");
        if (readsSnippet && nextSnippetRead) {
          const read = nextSnippetRead;
          nextSnippetRead = null;
          const failure = await read();
          if (failure) return failure;
        }
        const columns = getTableColumns(snippets);
        const data = Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            column.name,
            row[key as keyof Snippet] ?? null,
          ]),
        );
        return {
          ok: true,
          value: { rows: readsSnippet ? [data] : [] },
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

  it.each(["手元の題に追記", draftTitle])(
    "保持の読取り待ちに題を打ったら帯を残す（最終値: %s）",
    async (title) => {
      const detail = openDetail();
      detail.editTitle();
      await runDebounce();
      expect(detail.getByTestId(banner)).toBeInTheDocument();
      const external = {
        title: "外の題",
        content: "<p>外の本文</p>",
        version: 8,
      };
      row = { ...row, ...external };
      const reply = await keepWithDelayedRead(detail);
      detail.editTitle("打ち足した題");
      detail.editTitle(title);
      await act(async () => reply());
      await runDebounce();

      expect(write).toHaveBeenCalledOnce();
      expect(detail.title).toHaveValue(title);
      expect(detail.getByTestId(banner)).toBeInTheDocument();
      expect(row).toMatchObject(external);

      row = { ...row, version: 9 };
      await act(async () => {
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      });
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenLastCalledWith(
        expect.objectContaining({
          snippetId: snippet.id,
          baseVersion: 9,
          title,
        }),
      );
      expect(write.mock.lastCall?.[0]).not.toHaveProperty("content");
      expect(row).toMatchObject({
        title,
        content: external.content,
        version: 10,
      });
      expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    },
  );

  it.each([
    "別の断片",
    "断片の往復",
    "作品の切替",
    "作業場の開き直し",
    "詳細欄を閉じる",
  ])(
    "保持の読取り待ちに対象が外れたら応答を適用しない（%s）",
    async (change) => {
      const detail = openDetail();
      detail.editTitle();
      await runDebounce();
      expect(detail.getByTestId(banner)).toBeInTheDocument();
      const reply = await keepWithDelayedRead(detail);
      const notify = vi.spyOn(toast, "error");

      if (change === "別の断片" || change === "断片の往復") {
        detail.switchSnippet();
        act(() =>
          useExternalWriteStore.getState().pushConflict({
            documentKey: { kind: "snippet", id: "other" },
            sceneId: "other",
            domain: "snippet",
            opType: "snippet.update",
            entityId: "other",
          }),
        );
        if (change === "断片の往復") detail.switchSnippet(snippet.id);
        expect(detail.getByTestId(banner)).toBeInTheDocument();
      } else if (change === "作品の切替") {
        publishCurrentProjectId("other-project");
      } else if (change === "作業場の開き直し") {
        setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      } else {
        detail.unmount();
      }
      const currentTitle = () =>
        detail.container.querySelector<HTMLInputElement>(
          '[data-testid="snippet-detail-title"]',
        )?.value;
      const title = currentTitle();
      const conflicts = useExternalWriteStore.getState().conflicts;
      await act(async () => reply());

      expect(write).toHaveBeenCalledOnce();
      expect(row.title).toBe("外の題");
      expect(currentTitle()).toBe(title);
      expect(useExternalWriteStore.getState().conflicts).toEqual(conflicts);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    "保持の読取り待ちに同じスロットを切り替えたら無効（往復: %s、読取り失敗: %s）",
    async (roundTrip, failed) => {
      const slot = (panelId: "snippets" | "chat") => (
        <AnimatedSlotPanel
          panelId={panelId}
          slotPanels={["snippets", "chat"]}
        />
      );
      const view = render(slot("snippets"));
      const title = view.getByTestId("snippet-detail-title");
      fireEvent.change(title, { target: { value: draftTitle } });
      await runDebounce();
      const reply = await keepWithDelayedRead(view);
      const notify = vi.spyOn(toast, "error");
      view.rerender(slot("chat"));
      expect(title.closest("[inert]")).not.toBeNull();
      if (roundTrip) view.rerender(slot("snippets"));
      await act(async () =>
        reply(failed ? rejectedWrite("読取り失敗") : undefined),
      );
      await runDebounce();

      expect(write).toHaveBeenCalledOnce();
      expect(notify).not.toHaveBeenCalled();
      expect(row.title).toBe("外の題");
      if (!roundTrip) view.rerender(slot("snippets"));
      expect(view.getByTestId("snippet-detail-title")).toBe(title);
      expect(title).toHaveValue(draftTitle);
      expect(view.getByTestId(banner)).toBeInTheDocument();
      expect(view.getByTestId("external-edit-keep")).toBeEnabled();
      await act(async () => {
        fireEvent.click(view.getByTestId("external-edit-keep"));
      });
      expect(row.title).toBe(draftTitle);
      expect(view.queryByTestId(banner)).not.toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "保持の読取り待ちの失敗は現役の面だけ通知する（閉じた: %s）",
    async (close) => {
      const detail = openDetail();
      detail.editTitle();
      await runDebounce();
      const reply = await keepWithDelayedRead(detail);
      const notify = vi.spyOn(toast, "error");
      if (close) detail.unmount();
      await act(async () => reply(rejectedWrite("読み取り失敗")));

      expect(write).toHaveBeenCalledOnce();
      expect(notify).toHaveBeenCalledTimes(close ? 0 : 1);
      if (!close) {
        expect(detail.title).toHaveValue(draftTitle);
        expect(detail.getByTestId(banner)).toBeInTheDocument();
        expect(detail.getByTestId("external-edit-keep")).toBeEnabled();
      }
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
