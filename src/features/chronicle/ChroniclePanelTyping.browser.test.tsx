/**
 * 年表の出来事の詳細欄で打ち続ける間の自動保存（実 Chromium）。
 * 保存の後の一覧の読み直しで欄が作り直されると、フォーカスが外れ、続きの打鍵が消える。
 */
import { act, cleanup, render, waitFor, within } from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cdp, userEvent } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { events } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { claimCenterBody } from "@/features/editor/centerBodyClaims";
import { encodeDocumentKey } from "@/features/editor/document/documentKey";
import { _resetDocumentSaveCoordinatorForTests } from "@/features/editor/document/documentSaveCoordinator";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { registerStandaloneKeepMine } from "@/features/editor/standaloneKeepMine";
import { useProjectStore } from "@/features/project/projectStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
import i18n from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { ChroniclePanel } from "./ChroniclePanel";
import { useChronicleStore } from "./chronicleStore";

const STAMP = "2026-01-01T00:00:00.000Z";
const WORKSPACE = "/chronicle-typing.gdx";

const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
const docText = (raw: string) =>
  (JSON.parse(raw) as { content: { content?: { text?: string }[] }[] }).content
    .map((block) => (block.content ?? []).map((n) => n.text ?? "").join(""))
    .join("");

// cdp() の型は playwright の型を引き込むと全体の型検査が変わるので、使う口だけ書く。
const devtools = () =>
  cdp() as unknown as {
    send: (method: string, params: object) => Promise<unknown>;
  };
const compose = (text: string) =>
  devtools().send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
const commit = (text: string) => devtools().send("Input.insertText", { text });
const sleep = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

function makeRow(id: string, projectId: string) {
  return {
    id,
    projectId,
    version: 0,
    title: `title ${id}`,
    detail: doc("body"),
    kind: "generic",
    ordinal: "a0",
    precision: "exact",
    startGranularity: "none",
    endGranularity: "none",
    secret: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
  } as Record<string, unknown> & {
    id: string;
    projectId: string;
    version: number;
    title: string;
    detail: string;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function open({
  extraRows = [],
  readDelay = 60,
}: {
  extraRows?: ReturnType<typeof makeRow>[];
  readDelay?: number;
} = {}) {
  const row = makeRow("event-1", "project-1");
  const rows = [row, makeRow("event-2", "project-2"), ...extraRows];
  const saved: string[] = [];
  const writes: Record<string, unknown>[] = [];
  const columns = Object.entries(getTableColumns(events));
  let heldRead: (() => Promise<number | string | undefined>) | undefined;
  const holdNextEventRead = () => {
    const started = deferred<void>();
    const reply = deferred<number | string | undefined>();
    heldRead = () => {
      heldRead = undefined;
      started.resolve();
      return reply.promise;
    };
    return {
      started: started.promise,
      finish: (versionOrError?: number | string) =>
        act(async () => reply.resolve(versionOrError)),
    };
  };
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args?: {
        sql?: string;
        params?: unknown[];
        payload?: Record<string, unknown>;
      },
    ) => {
      if (command === "db_execute") {
        const sql = args!.sql!;
        if (!sql.startsWith("select ") || !sql.includes('from "events"'))
          return { ok: true, value: { rows: [] } };
        const params = args!.params!;
        const eventId = sql.includes('"events"."id" = ?')
          ? params[0]
          : undefined;
        // 自動保存の既存試験だけ、一覧の読み直しに時間をかける。
        if (readDelay > 0)
          await new Promise((resolve) => setTimeout(resolve, readDelay));
        let matching = rows.filter(
          (r) =>
            params.includes(r.projectId) &&
            (eventId === undefined || r.id === eventId),
        );
        if (eventId === row.id && matching.length === 1 && heldRead) {
          const snapshot = { ...matching[0]! };
          const outcome = await heldRead();
          if (typeof outcome === "string") return { ok: false, error: outcome };
          matching = [{ ...snapshot, version: outcome ?? snapshot.version }];
        }
        const selected = sql.slice(7, sql.indexOf(" from ")).split(", ");
        return {
          ok: true,
          value: {
            rows: matching.map((r) =>
              Object.fromEntries(
                selected.map((field) => {
                  const name = /"([^"]+)"$/.exec(field)![1]!;
                  const key = columns.find(([, c]) => c.name === name)![0];
                  return [name, r[key] ?? null];
                }),
              ),
            ),
          },
        };
      }
      if (command === "event_get_version")
        return { ok: true, value: row.version };
      if (command === "event_update") {
        const payload = args!.payload!;
        writes.push(payload);
        if (payload.baseVersion !== row.version)
          return { ok: false, error: "event version conflict" };
        for (const [field] of columns) {
          if (payload[field] !== undefined) row[field] = payload[field];
        }
        row.version += 1;
        saved.push(
          payload.detail !== undefined ? docText(row.detail) : row.title,
        );
        return {
          ok: true,
          value: {
            entityId: row.id,
            version: row.version,
            changeEventUid: `event-${row.version}`,
            maintenanceTransactionId: `tx-${row.version}`,
            undoJournalId: `undo-${row.version}`,
          },
        };
      }
      if (command === "timelapse_append_batch")
        return { ok: true, value: { tailSequence: 1 } };
      return { ok: true, value: command === "editor_sticky_list" ? [] : null };
    },
  });
  publishCurrentProjectId("project-1");
  setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: WORKSPACE,
    activeWorkspacePath: WORKSPACE,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  useProjectStore.setState({ currentProjectId: "project-1" });
  useTreeStore.setState({ projectId: "project-1", nodes: [] });

  const panel = (isActive: boolean) => (
    <div style={{ width: 1400, height: 800, display: "flex" }}>
      <ChroniclePanel isActive={isActive} />
    </div>
  );
  const view = render(panel(true));
  await view.findAllByText("title event-1");
  act(() => useChronicleStore.getState().setSelectedEventId("event-1"));
  await view.findByTestId("chronicle-inspector");
  const field = () =>
    view
      .queryByTestId("chronicle-inspector")
      ?.querySelector<HTMLElement>(".tiptap") ?? null;
  await waitFor(() => expect(field()?.textContent).toBe("body"));
  const dom = field()!;
  /** 欄が同じ要素のまま、フォーカスを持っている。 */
  const expectSameFocusedField = () => {
    expect(field()).toBe(dom);
    expect(dom.contains(document.activeElement)).toBe(true);
  };
  const focusEnd = async () => {
    await userEvent.click(dom);
    await userEvent.keyboard("{End}");
  };
  return {
    row,
    rows,
    saved,
    writes,
    holdNextEventRead,
    setPanelActive: (active: boolean) => view.rerender(panel(active)),
    view,
    field,
    dom,
    focusEnd,
    expectSameFocusedField,
  };
}

const savedAs = (saved: string[], text: string) =>
  waitFor(() => expect(saved.at(-1)).toBe(text), { timeout: 8000 });

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  _resetDocumentSaveCoordinatorForTests();
  useEditorSessionStore.getState().resetForProject();
  useExternalWriteStore.getState().clear();
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("年表の詳細欄で打ち続ける間の自動保存", () => {
  it("3 回の自動保存をまたいでも欄とカーソルが残り、打った分がすべて保存される", async () => {
    const w = await open();
    await w.focusEnd();
    await userEvent.keyboard(" a");
    let expected = "body a";
    for (const next of ["b", "c"]) {
      await savedAs(w.saved, expected);
      // 保存の直後（読み直しの間）と、その後に打つ。
      await userEvent.keyboard(next);
      await sleep(400);
      await userEvent.keyboard(next);
      expected += next + next;
      w.expectSameFocusedField();
    }
    await savedAs(w.saved, expected);
    // 途中に置いたカーソルは、保存の後も動かない。
    await userEvent.keyboard("{Home}X");
    await savedAs(w.saved, `X${expected}`);
    await sleep(300);
    await userEvent.keyboard("Y");
    await savedAs(w.saved, `XY${expected}`);
    w.expectSameFocusedField();
    expect(w.field()!.textContent).toBe(`XY${expected}`);
  }, 60_000);

  it("変換中の読みは保存せず、確定した後に保存する", async () => {
    const w = await open();
    await w.focusEnd();
    await userEvent.keyboard(" ");
    await compose("にほん");
    await sleep(3000);
    expect(w.saved).toEqual([]);
    w.expectSameFocusedField();
    await commit("日本");
    await savedAs(w.saved, "body 日本");
    expect(w.saved).toEqual(["body 日本"]);
    w.expectSameFocusedField();
  }, 30_000);

  it("題の変換中の読みも保存せず、保存の後もフォーカスが残る", async () => {
    const w = await open();
    const title = w.view.getByDisplayValue("title event-1") as HTMLInputElement;
    await userEvent.click(title);
    await userEvent.keyboard("{End} ");
    await compose("にほん");
    await sleep(1500);
    expect(w.saved.some((text) => text.includes("にほん"))).toBe(false);
    await commit("日本");
    await savedAs(w.saved, "title event-1 日本");
    await sleep(300);
    expect(title.isConnected).toBe(true);
    expect(document.activeElement).toBe(title);
  }, 30_000);

  it("通知の無い書き換えは、打っていない欄には取り込み、打った欄では帯で選ぶ", async () => {
    const w = await open();
    const rewrite = (text: string) => {
      w.row.detail = doc(text);
      w.row.version += 1;
      act(() => useChronicleStore.getState().bumpRevision());
    };
    rewrite("outside");
    await waitFor(() => expect(w.field()?.textContent).toBe("outside"));

    await userEvent.click(w.field()!);
    await userEvent.keyboard("{End} mine");
    rewrite("outside again");
    await waitFor(
      () =>
        expect(w.view.queryByTestId("external-edit-conflict")).not.toBeNull(),
      { timeout: 8000 },
    );
    expect(docText(w.row.detail)).toBe("outside again");
    expect(w.field()!.textContent).toBe("outside mine");
    expect(w.saved).toEqual([]);
  }, 30_000);

  it("出来事が無くなると、欄は残らない", async () => {
    const w = await open();
    w.rows.splice(0, 1);
    act(() => useChronicleStore.getState().bumpRevision());
    await waitFor(() =>
      expect(w.view.queryByTestId("chronicle-inspector")).toBeNull(),
    );
    expect(w.dom.isConnected).toBe(false);
  }, 30_000);

  it("作品を切り替えると、前の作品の欄は残らない", async () => {
    const w = await open();
    act(() => {
      publishCurrentProjectId("project-2");
      useTreeStore.setState({ projectId: "project-2", nodes: [] });
      useProjectStore.setState({ currentProjectId: "project-2" });
    });
    expect(w.view.queryByTestId("chronicle-inspector")).toBeNull();
    await w.view.findAllByText("title event-2");
    expect(w.dom.isConnected).toBe(false);
  }, 30_000);
});

describe("保持中の詳細欄の切替", () => {
  const outside = "outside";
  const draft = "body mine";
  const readError = "テストの読取り失敗";
  const selectEvent = (id: string) =>
    act(() => {
      const chronicle = useChronicleStore.getState();
      // 選択の UI は帯で止まるので、外から選択が切り替わる経路を使う。
      chronicle.clearSelection();
      chronicle.setSelectedEventId(id);
    });

  async function startKeep() {
    const peer = { ...makeRow("event-3", "project-1"), detail: doc("peer") };
    const w = await open({ extraRows: [peer], readDelay: 0 });
    const toastError = vi.spyOn(toast, "error");
    await w.focusEnd();
    await userEvent.keyboard(" mine");
    w.row.detail = doc(outside);
    w.row.version += 1;
    act(() => useChronicleStore.getState().bumpRevision());
    await w.view.findByTestId("external-edit-conflict", {}, { timeout: 8000 });
    const conflict = () => w.view.queryByTestId("external-edit-conflict");
    const keep = () =>
      act(() => userEvent.click(w.view.getByTestId("external-edit-keep")));
    const read = w.holdNextEventRead();
    await keep();
    await read.started;
    expect(w.view.getByTestId("external-edit-keep")).toBeDisabled();
    expect(w.field()).toHaveTextContent(draft);
    expect(w.writes).toEqual([]);
    return { ...w, peer, toastError, read, conflict, keep };
  }

  it.each([
    "別の出来事のまま",
    "別の出来事から同じ ID に戻る",
    "同じパスの open revision が変わる",
  ])(
    "%s：旧い成功応答を適用しない",
    async (change) => {
      const w = await startKeep();
      const workspaceChanged = change === "同じパスの open revision が変わる";
      if (!workspaceChanged) {
        selectEvent(w.peer.id);
        await waitFor(() => expect(w.field()).toHaveTextContent("peer"));
        expect(w.dom).not.toBeInTheDocument();
        if (change === "別の出来事から同じ ID に戻る") {
          selectEvent(w.row.id);
          await waitFor(() => expect(w.field()).toHaveTextContent(draft));
          expect(w.field()).not.toBe(w.dom);
        }
      }
      const field = w.field();
      const band = w.conflict();
      const before = field?.textContent;
      try {
        if (workspaceChanged) {
          // store の再描画／欄の離脱より先に、作業場の authority が変わる。
          act(() =>
            setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 2 }),
          );
          expect(w.field()).toBe(w.dom);
        }
        await w.read.finish(99);
      } finally {
        if (workspaceChanged)
          act(() =>
            setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 1 }),
          );
      }
      expect(w.writes).toEqual([]);
      expect(docText(w.row.detail)).toBe(outside);
      expect(w.field()).toBe(field);
      expect(w.field()?.textContent).toBe(before);
      expect(w.conflict()).toBe(band);
      expect(w.toastError).not.toHaveBeenCalled();
      if (change === "別の出来事のまま") {
        selectEvent(w.row.id);
        await w.view.findByTestId("external-edit-conflict");
      } else {
        expect(band).not.toBeNull();
      }

      // 後続の本文以外の操作で、パネルの版が 99 に進んでいないことを観測する。
      const kind = within(
        w.view.getByTestId("chronicle-inspector"),
      ).getByRole<HTMLSelectElement>("combobox", {
        name: i18n.t("chronicle.kindLabel"),
      });
      const baseVersion = w.row.version;
      const nextKind = kind.options[1]!.value;
      await act(() => userEvent.selectOptions(kind, nextKind));
      await waitFor(() =>
        expect(w.writes).toEqual([
          expect.objectContaining({ baseVersion, kind: nextKind }),
        ]),
      );
    },
    20_000,
  );

  it("閉じて開き直した後は、旧い読取り失敗を通知しない", async () => {
    const w = await startKeep();
    w.setPanelActive(false);
    expect(w.dom).not.toBeInTheDocument();
    w.setPanelActive(true);
    const band = await w.view.findByTestId("external-edit-conflict");
    await waitFor(() => expect(w.field()).toHaveTextContent(draft));
    await w.read.finish(readError);
    expect(w.toastError).not.toHaveBeenCalled();
    expect(w.writes).toEqual([]);
    expect(w.conflict()).toBe(band);
    expect(w.field()).toHaveTextContent(draft);
  }, 20_000);

  it("同じ欄なら、保持で打った本文だけを最新の版に保存する", async () => {
    const w = await startKeep();
    const baseVersion = w.row.version;
    await w.read.finish();
    expect(w.saved).toEqual([draft]);
    expect(w.writes).toEqual([
      expect.objectContaining({ baseVersion, detail: w.row.detail }),
    ]);
    expect(w.conflict()).toBeNull();
    expect(w.field()).toHaveTextContent(draft);
    expect(w.toastError).not.toHaveBeenCalled();
  }, 20_000);

  it("保持中の変換取消しでは書かず、押し直したときだけ本文を保存する", async () => {
    const w = await startKeep();
    const band = w.conflict();
    await w.focusEnd();
    act(() => {
      // 候補を確定しない取消し。入力イベントは送らない。
      w.dom.dispatchEvent(
        new CompositionEvent("compositionstart", { bubbles: true }),
      );
      w.dom.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "" }),
      );
    });
    expect(w.dom.textContent).toBe(draft);

    await w.read.finish(99);
    expect(w.writes).toEqual([]);
    expect(docText(w.row.detail)).toBe(outside);
    expect(w.field()).toBe(w.dom);
    expect(w.dom.textContent).toBe(draft);
    expect(w.conflict()).toBe(band);
    expect(w.toastError).not.toHaveBeenCalled();
    expect(w.view.getByTestId("external-edit-keep")).toBeEnabled();

    const baseVersion = w.row.version;
    await w.keep();
    await waitFor(() => expect(w.conflict()).toBeNull());
    expect(w.saved).toEqual([draft]);
    expect(w.writes).toEqual([
      expect.objectContaining({ baseVersion, detail: w.row.detail }),
    ]);

    // 本文の保存は版を読み直すため、旧い応答の 99 がパネルに残っていないかは種別変更で見る。
    const kind = within(
      w.view.getByTestId("chronicle-inspector"),
    ).getByRole<HTMLSelectElement>("combobox", {
      name: i18n.t("chronicle.kindLabel"),
    });
    const nextKind = kind.options[1]!.value;
    const savedVersion = w.row.version;
    await act(() => userEvent.selectOptions(kind, nextKind));
    expect(w.writes.slice(1)).toEqual([
      expect.objectContaining({ baseVersion: savedVersion, kind: nextKind }),
    ]);
    expect(w.toastError).not.toHaveBeenCalled();
  }, 20_000);

  it.each(["入力", "入力して元に戻す", "未確定の変換を取り消す"])(
    "保持中の題の入力（%s）では、旧い押下で解決しない",
    async (activity) => {
      const w = await startKeep();
      const band = w.conflict();
      const originalTitle = w.row.title;
      const title = w.view.getByDisplayValue(originalTitle);
      const key = encodeDocumentKey({ kind: "chronicle-event", id: w.row.id });
      const dirtyCount = () =>
        useEditorSessionStore.getState().dirtyEditorInstances[key]?.size ?? 0;
      const cancelledComposition = activity === "未確定の変換を取り消す";
      const expectedTitle =
        activity === "入力" ? `${originalTitle}X` : originalTitle;
      await act(() => userEvent.click(title));
      if (cancelledComposition) {
        act(() => {
          // 確定しない変換では input を送らず、値も dirty も変えない。
          title.dispatchEvent(
            new CompositionEvent("compositionstart", { bubbles: true }),
          );
          title.dispatchEvent(
            new CompositionEvent("compositionend", { bubbles: true, data: "" }),
          );
        });
      } else {
        await act(() => userEvent.keyboard("{End}X"));
        expect(title).toHaveValue(`${originalTitle}X`);
        if (activity === "入力して元に戻す")
          await act(() => userEvent.keyboard("{Backspace}"));
      }
      expect(title).toHaveValue(expectedTitle);
      expect(dirtyCount()).toBe(cancelledComposition ? 1 : 2);

      const baseVersion = w.row.version;
      await w.read.finish(99);
      expect(w.writes).toEqual([]);
      expect(w.conflict()).toBe(band);
      expect(w.field()).toBe(w.dom);
      expect(w.dom).toHaveTextContent(draft);
      expect(title).toHaveValue(expectedTitle);
      expect(dirtyCount()).toBe(cancelledComposition ? 1 : 2);
      expect(w.row).toMatchObject({
        version: baseVersion,
        title: originalTitle,
        detail: doc(outside),
      });
      expect(w.toastError).not.toHaveBeenCalled();
      expect(w.view.getByTestId("external-edit-keep")).toBeEnabled();

      // 本文の保持は読み直すので、旧い応答の版をパネルが採用していないかは種別変更で見る。
      const kind = within(
        w.view.getByTestId("chronicle-inspector"),
      ).getByRole<HTMLSelectElement>("combobox", {
        name: i18n.t("chronicle.kindLabel"),
      });
      const nextKind = kind.options[1]!.value;
      await act(() => userEvent.selectOptions(kind, nextKind));
      expect(w.writes).toEqual([
        expect.objectContaining({ baseVersion, kind: nextKind }),
      ]);
      expect(w.conflict()).toBe(band);

      const retryVersion = w.row.version;
      await w.keep();
      await waitFor(() => expect(w.conflict()).toBeNull());
      await act(() => vi.waitFor(() => expect(dirtyCount()).toBe(0)));
      expect(w.writes.slice(1)).toEqual([
        expect.objectContaining({
          baseVersion: retryVersion,
          detail: w.row.detail,
        }),
        ...(activity === "入力"
          ? [
              expect.objectContaining({
                baseVersion: retryVersion + 1,
                title: expectedTitle,
              }),
            ]
          : []),
      ]);
      expect(docText(w.row.detail)).toBe(draft);
      expect(w.row.title).toBe(expectedTitle);
      expect(w.toastError).not.toHaveBeenCalled();
    },
    20_000,
  );

  it.each(["応答まで残る", "応答前に読まずに下りる"])(
    "出来事の保持中の中央登録が%s場合、旧い押下で解決しない",
    async (order) => {
      const w = await startKeep();
      const band = w.conflict();
      const key = { kind: "chronicle-event", id: w.row.id } as const;
      const isDirty = () =>
        useEditorSessionStore.getState().isDocumentDirty(key);
      const baseVersion = w.row.version;
      const delegate = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(key, delegate);
      let release: (() => void) | undefined;
      try {
        act(() => {
          const claim = claimCenterBody(key.kind, key.id);
          release = claim.release;
          if (order === "応答前に読まずに下りる") claim.release();
        });
        await w.read.finish(99);
        expect(w.writes).toEqual([]);
        expect(delegate).not.toHaveBeenCalled();
        expect(w.conflict()).toBe(band);
        expect(w.view.getByTestId("external-edit-keep")).toBeEnabled();
        expect(w.field()).toBe(w.dom);
        expect(w.dom).toHaveTextContent(draft);
        expect(isDirty()).toBe(true);
        expect(w.row).toMatchObject({
          version: baseVersion,
          detail: doc(outside),
        });
        expect(w.toastError).not.toHaveBeenCalled();
      } finally {
        act(() => release?.());
        unregister();
      }

      // 保持はもう一度版を読むので、その前に種別変更でパネルの版を確かめる。
      const kind = within(
        w.view.getByTestId("chronicle-inspector"),
      ).getByRole<HTMLSelectElement>("combobox", {
        name: i18n.t("chronicle.kindLabel"),
      });
      const nextKind = kind.options[1]!.value;
      await act(() => userEvent.selectOptions(kind, nextKind));
      expect(w.writes).toEqual([
        expect.objectContaining({ baseVersion, kind: nextKind }),
      ]);
      expect(w.conflict()).toBe(band);

      const retryVersion = w.row.version;
      expect(retryVersion).toBe(baseVersion + 1);
      await w.keep();
      await waitFor(() => expect(w.conflict()).toBeNull());
      expect(w.writes.slice(1)).toEqual([
        expect.objectContaining({
          baseVersion: retryVersion,
          detail: w.row.detail,
        }),
      ]);
      expect(docText(w.row.detail)).toBe(draft);
      expect(isDirty()).toBe(false);
      expect(w.toastError).not.toHaveBeenCalled();
    },
    20_000,
  );

  it("出来事の保持中の中央登録が別の出来事なら、保持を止めない", async () => {
    const w = await startKeep();
    const baseVersion = w.row.version;
    let release: (() => void) | undefined;
    try {
      act(() => {
        release = claimCenterBody("chronicle-event", w.peer.id).release;
      });
      await w.read.finish();
      expect(w.saved).toEqual([draft]);
      expect(w.writes).toEqual([
        expect.objectContaining({ baseVersion, detail: w.row.detail }),
      ]);
      expect(w.conflict()).toBeNull();
      expect(w.toastError).not.toHaveBeenCalled();
    } finally {
      act(() => release?.());
    }
  }, 20_000);

  it("同じ欄で読取りが失敗したら、通知し、下書きと帯を残して押し直せる", async () => {
    const w = await startKeep();
    const band = w.conflict();
    await w.read.finish(readError);
    expect(w.toastError).toHaveBeenCalledTimes(1);
    expect(w.toastError).toHaveBeenCalledWith(
      expect.stringContaining(readError),
    );
    expect(w.writes).toEqual([]);
    expect(w.field()).toHaveTextContent(draft);
    expect(w.conflict()).toBe(band);
    await w.keep();
    await waitFor(() => expect(w.conflict()).toBeNull());
    expect(w.saved).toEqual([draft]);
    expect(w.toastError).toHaveBeenCalledTimes(1);
  }, 20_000);
});
