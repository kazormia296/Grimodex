// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { toast } from "sonner";
import { getTableColumns } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { snippets } from "@/db/schema";
import { markCodexContentAsAi } from "@/features/agent-writes/codex";
import {
  externalDocumentStateKey,
  useExternalWriteStore,
} from "@/features/concurrency/externalWriteStore";
import {
  KeepInterruptedError,
  setUnseenWriteDelivery,
} from "@/features/concurrency/keepConflictHold";
import {
  detailDraftKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import * as storedBody from "@/features/editor/document/readStoredBody";
import { claimCenterBody } from "@/features/editor/centerBodyClaims";
import { registerStandaloneKeepMine } from "@/features/editor/standaloneKeepMine";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { hasExternalEditConflictForStateKey } from "@/lib/externalEditConflictRegistry";
import {
  discardAllAutoSaves,
  flushAllAutoSaves,
  hasAnyPendingOrFailedAutoSave,
} from "@/hooks/useAutoSave";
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
const draftKey = detailDraftKey(documentKey);
type ReadResult = "1行" | "0行" | "例外";
const readSnippetRow = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);

function pushConflict(key: DocumentKey) {
  useExternalWriteStore.getState().pushConflict({
    documentKey: key,
    sceneId: key.id,
    domain: "snippet",
    opType: "snippet.update",
    entityId: key.id,
  });
}

async function pressKeepDuringRead(detail: ReturnType<typeof openDetail>) {
  let release!: (result: ReadResult) => void;
  readSnippetRow.mockClear().mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve, reject) => {
        release = (result) => {
          if (result === "例外") reject(new Error("read failed"));
          else resolve(result === "1行");
        };
      }),
  );
  const button = detail.getByTestId("external-edit-keep");
  await act(async () => {
    fireEvent.click(button);
  });
  expect(readSnippetRow).toHaveBeenCalledOnce();
  expect(button).toBeDisabled();
  return (result: ReadResult = "1行") => act(async () => release(result));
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

function openDetail(initial = snippet) {
  const onSave = vi.fn(useSnippetStore.getState().update);
  const detail = (current: Snippet) => (
    <SnippetDetailContent
      snippet={current}
      onSave={onSave}
      onDelete={vi.fn()}
    />
  );
  const view = render(detail(initial));
  const title = view.getByTestId("snippet-detail-title");
  return {
    ...view,
    onSave,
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
        const found =
          /from "snippets"/.test(args.sql ?? "") && (await readSnippetRow());
        const columns = getTableColumns(snippets);
        const data = Object.fromEntries(
          Object.entries(columns).map(([key, column]) => [
            column.name,
            row[key as keyof Snippet] ?? null,
          ]),
        );
        return {
          ok: true,
          value: { rows: found ? [data] : [] },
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

describe("断片の本文を打って戻した時の保存", () => {
  const doc = (marks: object[] = []) =>
    JSON.stringify({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "甲", marks }] },
      ],
    });
  const mcpBody = doc([
    {
      type: "authorship",
      attrs: {
        source: "ai",
        model: null,
        timestamp: "2026-12-25T00:00:00.000000000+00:00",
        chatMessageId: null,
        traceId: null,
      },
    },
  ]);
  const tagExample = "<p> は段落、<br> は改行";
  const forms = [
    ["平文", "甲\r\n乙"],
    ["平文のタグ例", tagExample],
    ["HTML", "<p>甲</p>"],
    ["AI", markCodexContentAsAi(doc(), { chatMessageId: "msg-1" })],
    ["MCP", mcpBody],
    ["空文字", ""],
    ["空段落", "<p></p>"],
    ["空の doc", JSON.stringify({ type: "doc", content: [] })],
  ];

  function openBody(content: string) {
    row = { ...snippet, content };
    const detail = openDetail(row);
    const editor = detail.container.querySelector<
      HTMLElement & { editor: Editor }
    >(".ProseMirror")!.editor;
    return { ...detail, editor };
  }

  function typeInBody(content: string) {
    const detail = openBody(content);
    const { editor } = detail;
    act(() => {
      editor.commands.insertContentAt(editor.state.doc.content.size - 1, "追");
    });
    expect(useEditorSessionStore.getState().isDocumentDirty(documentKey)).toBe(
      true,
    );
    return detail;
  }

  function typeAndUndo(content: string) {
    const detail = typeInBody(content);
    act(() => {
      detail.editor.commands.undo();
    });
    return detail;
  }

  async function keep(detail: ReturnType<typeof openDetail>, content: string) {
    row = { ...row, content, version: 7 };
    act(() => pushConflict(documentKey));
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    await runDebounce();
  }

  it("平文のタグ例を開いて閉じるだけなら保存しない", async () => {
    const detail = openBody(tagExample);
    const shown = detail.editor.state.doc.textContent;
    await runDebounce();
    detail.unmount();
    await runDebounce();

    expect(detail.onSave).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(row.content).toBe(tagExample);
    expect(shown).toBe(tagExample);
  });

  it.each([
    tagExample,
    "<blockquote> の中に <p>引用</p>",
    "<p> と </p> で囲む",
  ])("平文に追記して保存し、開き直してもタグ例が残る: %s", async (raw) => {
    const detail = typeInBody(raw);
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();
    expect(row.content).toMatch(/^<p>&lt;/);
    detail.unmount();
    const reopened = openBody(row.content);
    expect(reopened.editor.state.doc.textContent).toBe(raw + "追");
  });

  it("保存 HTML は本文だけを表示し、追記を保存してから消すと元の HTML に戻る", async () => {
    const html = "<p>本文</p>";
    const { editor } = typeInBody(html);
    expect(editor.state.doc.textContent).toBe("本文追");
    await runDebounce();
    expect(row.content).toBe("<p>本文追</p>");
    act(() => {
      editor.commands.undo();
    });
    await runDebounce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(row.content).toBe(html);
  });

  it.each(forms)("%s：保持で外の変更を上書きしない", async (_, content) => {
    const detail = typeAndUndo(content);
    await keep(detail, "外の本文");
    expect(row.content).toBe("外の本文");
    expect(detail.onSave).not.toHaveBeenCalled();
  });

  it.each([
    [
      "数字のルビ",
      { type: "ruby", attrs: { base: "12", annotation: "じゅうに" } },
    ],
    ["文字内に改行のある JSON", { type: "text", text: "甲\n乙" }],
  ] as const)(
    "%s：保存後に打って戻すと、保持で外の本文を書き換えず帯を残す",
    async (_, inline) => {
      const detail = openBody("");
      const { editor } = detail;
      act(() => {
        editor.commands.setContent({
          type: "doc",
          content: [{ type: "paragraph", content: [inline] }],
        });
      });
      await runDebounce();
      expect(write).toHaveBeenCalledOnce();
      const saved = row.content;
      expect(saved).toBe(editor.getHTML());
      write.mockClear();

      act(() => {
        const end = editor.state.doc.content.size - 1;
        editor.commands.insertContentAt(end, "追");
        editor.commands.undo();
      });
      expect(editor.getHTML()).toBe(saved);
      row = { ...row, content: "外の本文", version: 7 };
      act(() => pushConflict(documentKey));
      await act(async () => {
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      });
      await runDebounce();
      expect(row.content).toBe("外の本文");
      expect(write).not.toHaveBeenCalled();
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      expect(detail.getByTestId(banner)).toBeInTheDocument();
    },
  );

  it.each(forms)(
    "%s：戻すだけで未保存の印と予約が外れる",
    async (_, content) => {
      const detail = typeAndUndo(content);
      expect(
        useEditorSessionStore.getState().isDocumentDirty(documentKey),
      ).toBe(false);
      expect(hasAnyPendingOrFailedAutoSave()).toBe(false);
      await runDebounce();
      expect(detail.onSave).not.toHaveBeenCalled();
    },
  );

  function editEnd(editor: Editor, command: "splitBlock" | "joinBackward") {
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands[command]();
    });
  }

  it.each([
    ["末尾に空行を足す", "<p>甲</p>", "splitBlock", "<p>甲</p><p></p>"],
    ["末尾の空行を消す", "<p>甲</p><p></p>", "joinBackward", "<p>甲</p>"],
    ["空の本文に空行を足す", "", "splitBlock", "<p></p><p></p>"],
  ] as const)(
    "%sと未保存の印が付き、本文が保存される",
    async (_, before, command, after) => {
      const { editor } = openBody(before);
      editEnd(editor, command);
      expect(editor.getHTML()).toBe(after);
      expect(
        useEditorSessionStore.getState().isDocumentDirty(documentKey),
      ).toBe(true);
      await runDebounce();
      expect(row.content).toBe(after);
      expect(
        useEditorSessionStore.getState().isDocumentDirty(documentKey),
      ).toBe(false);
    },
  );

  it("末尾に空行を足して外で題だけが変わると、保持で本文だけを1回保存する", async () => {
    const detail = openBody("<p>甲</p>");
    editEnd(detail.editor, "splitBlock");
    row = { ...row, title: "外の題" };
    await keep(detail, row.content);
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.lastCall?.[0]).not.toHaveProperty("title");
    expect(row).toMatchObject({ title: "外の題", content: "<p>甲</p><p></p>" });
  });

  it("欄が見出しの後に補った空行だけなら、保持で外の本文を上書きしない", async () => {
    const detail = typeAndUndo("<h2>甲</h2>");
    expect(detail.editor.getHTML()).toBe("<h2>甲</h2><p></p>");
    await keep(detail, "外の本文");
    expect(write).not.toHaveBeenCalled();
    expect(row.content).toBe("外の本文");
  });

  it("末尾に空行を足して題も変えると両方が保存される", async () => {
    const { editor, editTitle } = openBody("<p>甲</p>");
    editEnd(editor, "splitBlock");
    editTitle();
    await runDebounce();
    expect(row).toMatchObject({
      title: draftTitle,
      content: "<p>甲</p><p></p>",
    });
  });

  it("続けて打つ間は本文を読み直さず、保存後は新しい土台と比べる", async () => {
    const { editor } = typeInBody("<p>甲</p>");
    const read = vi.spyOn(storedBody, "readStoredBody");
    act(() => {
      editor.commands.insertContentAt(3, "乙");
    });
    expect(read).not.toHaveBeenCalled();
    await runDebounce();
    expect(row.content).toBe("<p>甲追乙</p>");
    act(() => {
      editor.commands.deleteRange({ from: 2, to: 4 });
    });
    await runDebounce();
    expect(row.content).toBe("<p>甲</p>");
  });

  it("本文を戻しても題の予約は残り、保持で題だけを書く", async () => {
    const detail = typeInBody("甲");
    detail.editTitle();
    act(() => {
      detail.editor.commands.undo();
    });
    expect(hasAnyPendingOrFailedAutoSave()).toBe(true);
    await keep(detail, "外の本文");
    expect(row).toMatchObject({ title: draftTitle, content: "外の本文" });
    expect(write.mock.lastCall?.[0]).not.toHaveProperty("content");
  });

  async function startWrite() {
    const original = write.getMockImplementation()!;
    let finish!: () => void;
    write.mockImplementationOnce(
      (payload) =>
        new Promise((resolve) => {
          finish = () => resolve(original(payload));
        }),
    );
    await runDebounce();
    expect(write).toHaveBeenCalledOnce();
    return finish;
  }

  it("題の保存中に本文を打って戻しても、保存後に未保存の印が残らない", async () => {
    const detail = typeAndUndo("甲");
    detail.editTitle();
    const finish = await startWrite();
    await act(async () => {
      detail.editor.commands.insertContentAt(2, "追");
      detail.editor.commands.undo();
      finish();
    });
    await runDebounce();
    expect(row).toMatchObject({ title: draftTitle, content: "甲" });
    expect(write).toHaveBeenCalledOnce();
    expect(useEditorSessionStore.getState().isDocumentDirty(documentKey)).toBe(
      false,
    );
  });

  it("本文の保存中に戻した場合は、先の保存後に戻した本文を書く", async () => {
    const detail = typeInBody("甲");
    const finish = await startWrite();
    await act(async () => {
      detail.editor.commands.undo();
      finish();
    });
    await runDebounce();
    expect(write).toHaveBeenCalledTimes(2);
    expect(row.content).toBe("<p>甲</p>");
  });

  it("本文の保存中に戻して保持を押すと、先の保存後に戻した本文を書く", async () => {
    const detail = typeInBody("<p>甲</p>");
    const finish = await startWrite();
    expect(write.mock.lastCall?.[0].content).toBe("<p>甲追</p>");
    act(() => {
      detail.editor.commands.undo();
      pushConflict(documentKey);
    });
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    await act(async () => finish());
    await runDebounce();
    expect(row.content).toBe("<p>甲</p>");
    expect(write).toHaveBeenCalledTimes(2);
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    expect(useEditorSessionStore.getState().isDocumentDirty(documentKey)).toBe(
      false,
    );
  });

  it("本文の保存中に戻して保持を押し、先の保存が版違いで失敗しても外の本文を上書きしない", async () => {
    const detail = typeInBody("<p>甲</p>");
    const finish = await startWrite();
    expect(write.mock.lastCall?.[0]).toMatchObject({
      baseVersion: 3,
      content: "<p>甲追</p>",
    });
    row = { ...row, content: "外の本文", version: 7 };
    act(() => pushConflict(documentKey));
    act(() => {
      detail.editor.commands.undo();
    });
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    await act(async () => finish());
    await expect(write.mock.results[0].value).resolves.toEqual(rejectedWrite());
    await runDebounce();
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    expect(row.content).toBe("外の本文");

    const keepAgain = detail.getByTestId("external-edit-keep");
    expect(keepAgain).toBeEnabled();
    await act(async () => {
      fireEvent.click(keepAgain);
    });
    await runDebounce();
    expect(row.content).toBe("外の本文");
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([
    ["同じ文", "甲", "甲", false],
    ["打ち足した文", "甲", "<p>甲追</p>", false],
    ["平文から HTML に変わった文", "甲", "<p>甲</p>", true],
    ["別の文", "甲", "外の本文", true],
    ["末尾に空行を足した文", "<p>甲</p>", "<p>甲</p><p></p>", true],
    ["末尾の空行を消した文", "<p>甲</p><p></p>", "<p>甲</p>", true],
    ["打ち足した文と末尾の空行だけが違う文", "甲", "<p>甲追</p><p></p>", true],
  ] as const)(
    "保持後に打ち足す時、保存先が%sか照合する",
    async (_, before, content, conflict) => {
      const detail = typeAndUndo(before);
      await keep(detail, content);
      act(() => {
        detail.editor.commands.insertContentAt(2, "追");
      });
      await runDebounce();
      if (conflict) {
        expect(detail.getByTestId(banner)).toBeInTheDocument();
        expect(row.content).toBe(content);
        expect(write).not.toHaveBeenCalled();
      } else {
        expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
        expect(row.content).toBe(detail.editor.getHTML());
        expect(write).toHaveBeenCalledOnce();
      }
    },
  );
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

  it.each([
    ["共有A→共有B", "1行", documentKey, documentKey],
    ["専用A→専用B", "1行", draftKey, draftKey],
    ["共有に専用が後着", "1行", documentKey, draftKey],
    ["専用に共有が後着", "1行", draftKey, documentKey],
    ["共有A→共有B", "0行", documentKey, documentKey],
    ["専用A→専用B", "例外", draftKey, draftKey],
  ] as const)(
    "保持の読取り中に%s（%s）なら旧押下から保存しない",
    async (_label, result, first, next) => {
      const detail = openDetail();
      detail.editTitle();
      act(() => {
        pushConflict(first);
      });
      const finishRead = await pressKeepDuringRead(detail);
      const notify = vi.spyOn(toast, "error");
      const external = { ...row, content: "<p>外</p>" };
      row = external;
      act(() => {
        if (first === next)
          useExternalWriteStore.getState().shiftConflict(first);
        pushConflict(next);
      });
      const pending = useExternalWriteStore.getState().conflicts;
      await finishRead(result);

      expect(detail.onSave).not.toHaveBeenCalled();
      expect(row).toEqual(external);
      expect(detail.title).toHaveValue(draftTitle);
      expect(
        useEditorSessionStore.getState().isDocumentDirty(documentKey),
      ).toBe(true);
      expect(useExternalWriteStore.getState().conflicts).toBe(pending);
      for (const conflict of pending) {
        expect(
          hasExternalEditConflictForStateKey(
            externalDocumentStateKey(conflict.documentKey!),
          ),
        ).toBe(true);
      }
      expect(useExternalWriteStore.getState().reloadNonce).toEqual({});
      expect(detail.getByTestId("external-edit-keep")).toBeEnabled();
      expect(notify).not.toHaveBeenCalled();
      await runDebounce();
      await act(async () => {
        await expect(flushAllAutoSaves()).rejects.toThrow(
          "unresolved external edit conflict",
        );
      });
      expect(detail.onSave).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["0行", `Snippet '${snippet.id}' no longer exists`],
    ["例外", "read failed"],
  ] as const)(
    "同じ帯なら保持の読取り失敗（%s）を通知する",
    async (result, reason) => {
      const detail = openDetail();
      detail.editTitle();
      act(() => pushConflict(documentKey));
      const finishRead = await pressKeepDuringRead(detail);
      const notify = vi.spyOn(toast, "error");
      await finishRead(result);

      expect(notify).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(reason),
      );
      expect(detail.onSave).not.toHaveBeenCalled();
      expect(detail.title).toHaveValue(draftTitle);
      expect(detail.getByTestId("external-edit-keep")).toBeEnabled();
    },
  );

  it.each(["作品変更", "同じ作業場所を開き直す", "別断片", "欄を閉じる"])(
    "保持の読取り中の離脱（%s）で旧押下から保存しない",
    async (change) => {
      const detail = openDetail();
      detail.editTitle();
      act(() => {
        pushConflict(documentKey);
      });
      const finishRead = await pressKeepDuringRead(detail);
      if (change === "作品変更") publishCurrentProjectId("別作品");
      else if (change === "同じ作業場所を開き直す")
        setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
      else {
        detail.unmount(); // SnippetPanel は id を key にして詳細欄を開く。
        if (change === "別断片") openDetail({ ...snippet, id: "other" });
      }
      await finishRead();
      expect(detail.onSave).not.toHaveBeenCalled();
      expect(
        hasExternalEditConflictForStateKey(
          externalDocumentStateKey(documentKey),
        ),
      ).toBe(true);
    },
  );

  it("保持の読取り中に別断片へ通知されても本文だけを保存する", async () => {
    const detail = openDetail();
    const editor = detail.container.querySelector<
      HTMLElement & { editor: Editor }
    >(".ProseMirror")!.editor;
    act(() => {
      editor.commands.setContent("<p>手元</p>", { emitUpdate: true });
    });
    act(() => {
      pushConflict(draftKey);
    });
    const finishRead = await pressKeepDuringRead(detail);
    act(() => {
      pushConflict(detailDraftKey({ kind: "snippet", id: "other" }));
    });
    await finishRead();
    expect(detail.onSave).toHaveBeenCalledExactlyOnceWith(
      snippet.id,
      { content: "<p>手元</p>" },
      expect.objectContaining({ baseVersion: 7 }),
    );
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.lastCall?.[0]).not.toHaveProperty("title");
    expect(row).toMatchObject({
      title: "外の題",
      content: "<p>手元</p>",
      version: 8,
    });
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    expect(
      useExternalWriteStore.getState().conflicts.map((c) => c.entityId),
    ).toEqual(["other"]);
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

describe("帯の保持の途中に届く 2 件目（断片）", () => {
  afterEach(() => setUnseenWriteDelivery(null));

  it.each(["先", "後"])(
    "版の読みの間に書かれたら保持を取りやめ、1 回だけ知らせる（通知が%s）",
    async (order) => {
      const detail = openDetail();
      detail.editTitle();
      act(() => pushConflict(documentKey));
      let snippetRead = false;
      readSnippetRow.mockImplementationOnce(async () => {
        row = { ...row, title: "2 件目", version: 8 };
        if (order === "先") pushConflict(documentKey);
        snippetRead = true;
        return true;
      });
      setUnseenWriteDelivery(() => async () => {
        if (order === "後" && snippetRead) pushConflict(documentKey);
      });
      const notify = vi.spyOn(toast, "error");
      await act(async () => {
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      });
      await runDebounce();
      expect(row.title).toBe("2 件目");
      expect(detail.getByTestId(banner)).toBeInTheDocument();
      expect(notify).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["2 件目", "文書の切替", "閉じる", "無し"])(
    "題の保存の後、中央へ渡す直前の照合の間：%s",
    async (during) => {
      const detail = openDetail();
      const claim = claimCenterBody("snippet", snippet.id);
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(documentKey, center);
      try {
        await act(async () => claim.takeOver());
        detail.editTitle();
        act(() => pushConflict(documentKey));
        // 題の保存を待つ間に、帯の出ない外の書込みを poll が通り過ぎた。
        setUnseenWriteDelivery(() => async () => {
          if (write.mock.calls.length === 0) return;
          if (during === "2 件目") pushConflict(documentKey);
          if (during === "文書の切替") detail.switchSnippet();
          if (during === "閉じる") detail.unmount();
        });
        await act(async () => {
          fireEvent.click(detail.getByTestId("external-edit-keep"));
        });
        expect(row.title).toBe(draftTitle);
        expect(center).toHaveBeenCalledTimes(during === "無し" ? 1 : 0);
        expect(useExternalWriteStore.getState().conflicts).toHaveLength(
          during === "無し" ? 0 : 1,
        );
      } finally {
        unregister();
        await act(async () => claim.release());
      }
    },
  );

  it("中央の保持が取りやめられた時は、帯を残して自動保存を止める", async () => {
    const detail = openDetail();
    const claim = claimCenterBody("snippet", snippet.id);
    const center = vi.fn(async () => {
      throw new KeepInterruptedError("center cancelled");
    });
    const unregister = registerStandaloneKeepMine(documentKey, center);
    try {
      await act(async () => claim.takeOver());
      detail.editTitle();
      act(() => pushConflict(documentKey));
      await act(async () => {
        fireEvent.click(detail.getByTestId("external-edit-keep"));
      });
      expect(center).toHaveBeenCalledTimes(1);
      expect(detail.getByTestId(banner)).toBeInTheDocument();
      await act(async () => claim.release());
      const writes = write.mock.calls.length;
      detail.editTitle("後の題");
      await runDebounce();
      expect(write).toHaveBeenCalledTimes(writes);
    } finally {
      unregister();
      await act(async () => claim.release());
    }
  });

  it("題の保存の書込みの後に 2 件目が届いたら、保持を取りやめて帯を残し、次の打鍵で書かない", async () => {
    const detail = openDetail();
    detail.editTitle();
    act(() => pushConflict(documentKey));
    const original = write.getMockImplementation()!;
    write.mockImplementationOnce(async (payload) => {
      const result = await original(payload);
      pushConflict(documentKey);
      return result;
    });
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(detail.getByTestId(banner)).toBeInTheDocument();
    detail.editTitle("後の題");
    await runDebounce();
    expect(write).toHaveBeenCalledTimes(1);
  });

  /** 中央がある間に保持を押し、題の保存の後の照合で `during` を起こす。 */
  async function keepWithCenter(
    during: (detail: ReturnType<typeof openDetail>) => void,
  ) {
    const detail = openDetail();
    const claim = claimCenterBody("snippet", snippet.id);
    await act(async () => claim.takeOver());
    detail.editTitle();
    act(() => pushConflict(documentKey));
    setUnseenWriteDelivery(() => async () => {
      if (write.mock.calls.length > 0) during(detail);
    });
    await act(async () => {
      fireEvent.click(detail.getByTestId("external-edit-keep"));
    });
    expect(write).toHaveBeenCalledTimes(1);
    return { detail, claim };
  }

  it("中央へ渡す直前の照合の失敗と同時に帯が外れても、次の打鍵が保存される", async () => {
    const { detail, claim } = await keepWithCenter(() => {
      useExternalWriteStore.getState().shiftConflict(documentKey);
      throw new Error("read failed");
    });
    expect(detail.queryByTestId(banner)).not.toBeInTheDocument();
    detail.editTitle("後の題");
    await runDebounce();
    expect(row.title).toBe("後の題");
    await act(async () => claim.release());
  });

  it("中央へ渡す直前の照合の間に文書が替わったら、前の文書の 2 件目を知らせない", async () => {
    const notify = vi.spyOn(toast, "error");
    const { claim } = await keepWithCenter((detail) => {
      pushConflict(documentKey);
      detail.switchSnippet();
    });
    expect(notify).not.toHaveBeenCalled();
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
    await act(async () => claim.release());
  });
});
