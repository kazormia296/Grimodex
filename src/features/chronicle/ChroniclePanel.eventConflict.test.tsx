// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { events } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { IpcInvokeError } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { ChroniclePanel } from "./ChroniclePanel";
import { useChronicleStore } from "./chronicleStore";
import type { EventRow } from "./api";

vi.mock("./ChronicleViewport", () => ({
  ChronicleViewport: ({
    eventsById,
  }: {
    eventsById: Map<string, EventRow>;
  }) => (
    <output
      data-testid="listed-title"
      data-kind={eventsById.get("event-1")?.kind}
    >
      {eventsById.get("event-1")?.title}
    </output>
  ),
}));

vi.mock("@/features/codex/components/CodexContentEditor", () => ({
  CodexContentEditor: ({
    onContentChange,
  }: {
    onContentChange: (value: string) => void;
  }) => (
    <button
      data-testid="edit-body"
      onClick={() => onContentChange(doc("下書き本文"))}
    />
  ),
}));

const EVENT_ID = "event-1";
const WORKSPACE = "/chronicle-conflict.gdx";
const DRAFT = "打ちかけの題";
const OUTSIDE_TITLE = "外で変更した題";
const doc = (text: string) =>
  JSON.stringify({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });

async function open() {
  const row = {
    id: EVENT_ID,
    projectId: "project-1",
    version: 1,
    title: "最初の題",
    detail: doc("最初の本文"),
    kind: "generic",
    ordinal: "a0",
    precision: "exact",
    startGranularity: "none",
    endGranularity: "none",
    secret: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const list = vi.fn(async () => [{ ...row }]);
  const columns = Object.entries(getTableColumns(events));
  const update = vi.fn(
    async (payload: {
      baseVersion: number;
      title?: string;
      detail?: string;
    }) => {
      if (payload.baseVersion !== row.version) {
        return {
          ok: false,
          error: mismatch(row.id, payload.baseVersion, row.version),
        };
      }
      if (payload.title !== undefined) row.title = payload.title;
      if (payload.detail !== undefined) row.detail = payload.detail;
      row.version += 1;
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
    },
  );
  vi.stubGlobal("grimodex", {
    shell: "electron",
    emit: async () => {},
    listen: async () => () => {},
    invoke: async (
      command: string,
      args?: { sql?: string; payload?: Parameters<typeof update>[0] },
    ) => {
      if (command === "db_execute") {
        const rows = args?.sql?.includes('from "events"')
          ? (await list()).map((r) =>
              Object.fromEntries(
                columns.map(([key, c]) => [
                  c.name,
                  Reflect.get(r, key) ?? null,
                ]),
              ),
            )
          : [];
        return { ok: true, value: { rows } };
      }
      if (command === "event_get_version")
        return { ok: true, value: row.version };
      if (command === "event_update") return update(args!.payload!);
      return { ok: true, value: null };
    },
  });
  publishCurrentProjectId(row.projectId);
  setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 1 });
  useWorkspaceStore.setState({
    activeWorkspaceId: WORKSPACE,
    activeWorkspacePath: WORKSPACE,
    workspaceOpenRevision: 1,
    workspaceHydrated: true,
    workspaceSwitchInProgress: false,
  });
  useProjectStore.setState({ currentProjectId: row.projectId });
  const view = render(<ChroniclePanel />);
  await screen.findByText(row.title);
  act(() => useChronicleStore.getState().setSelectedEventId(row.id));
  const title = await screen.findByDisplayValue<HTMLInputElement>(row.title);
  vi.useFakeTimers();
  return { row, list, update, title, unmount: view.unmount };
}

const mismatch = (id: string, base: number, actual: number) =>
  `event '${id}' version conflict: expected ${base}, found ${actual}`;
const failure = (error: string) => ({ ok: false, error });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function select(id: string | null) {
  act(() => useChronicleStore.getState().setSelectedEventId(id));
}

function typeTitle(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

const refresh = () =>
  act(async () => useChronicleStore.getState().bumpRevision());
const listed = () => screen.getByTestId("listed-title");

function holdUpdate(
  update: Awaited<ReturnType<typeof open>>["update"],
  error?: string,
) {
  const write = update.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  update.mockImplementationOnce(async (payload) => {
    await gate;
    return error === undefined ? write(payload) : failure(error);
  });
  return () => act(async () => release());
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const conflict = () => screen.queryByTestId("external-edit-conflict");

async function editAgainstRefreshedTitle() {
  const panel = await open();
  fireEvent.change(panel.title, { target: { value: DRAFT } });
  await act(async () => {
    panel.row.title = OUTSIDE_TITLE;
    panel.row.version = 2;
    useChronicleStore.getState().bumpRevision();
  });
  expect(screen.getByTestId("listed-title")).toHaveTextContent(OUTSIDE_TITLE);
  expect(panel.title).toHaveValue(DRAFT);
  await advance(500);
  return panel;
}

afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
  useGlobalHistoryStore.setState({ isReplaying: false });
  useGlobalHistoryStore.getState().clear();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("出来事の詳細欄の外部編集の衝突", () => {
  it.each([
    ["満了前", "旧行のみ"],
    ["満了後", "旧行のみ"],
    ["満了前", "B/v2 も受理"],
    ["満了後", "B/v2 も受理"],
  ])(
    "旧行で保存中の題を戻さず、開き直した次稿は先行の実版を継ぐ（%sに応答・%s）",
    async (timing, snapshot) => {
      const { row, list, update, title } = await open();
      const initial = { ...row };
      const apply = deferred<void>();
      const receipt = deferred<void>();
      const read = deferred<(typeof initial)[]>();
      const write = update.getMockImplementation()!;
      update.mockImplementationOnce(async (payload) => {
        await apply.promise;
        const result = await write(payload);
        await receipt.promise;
        return result;
      });
      typeTitle(title, "B");
      await advance(500);
      list.mockReturnValueOnce(read.promise);
      await refresh();
      await act(async () => apply.resolve());
      expect(row).toMatchObject({ title: "B", version: 2 });
      await act(async () => read.resolve([initial]));
      expect(listed()).toHaveTextContent(/^B$/);
      expect(title).toHaveValue("B");
      select(null);
      select(row.id);
      const reopened = screen.getByDisplayValue("B");
      typeTitle(reopened, "C");
      if (timing === "満了後") await advance(500);
      if (snapshot === "B/v2 も受理") await refresh();
      expect(listed()).toHaveTextContent(timing === "満了前" ? /^B$/ : /^C$/);
      expect(update).toHaveBeenCalledTimes(1);
      list.mockResolvedValueOnce([initial]); // B の応答による再読込も旧行
      await act(async () => receipt.resolve());
      expect(reopened).toHaveValue("C");
      if (timing === "満了前") {
        expect(listed()).toHaveTextContent(/^B$/);
        await advance(500);
      }
      await act(async () => flushAllAutoSaves());
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ title: "C", baseVersion: 2 }),
      );
      expect(row).toMatchObject({ title: "C", version: 3 });
      expect(listed()).toHaveTextContent(/^C$/);
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it("成功後の旧行でも開き直した欄は戻さず、題以外の更新版は次の保存に使う", async () => {
    const { row, list, title, update } = await open();
    const initial = { ...row };
    const stale = deferred<(typeof initial)[]>();
    list.mockReturnValueOnce(stale.promise);
    typeTitle(title, "B");
    await advance(500);
    expect(row).toMatchObject({ title: "B", version: 2 });
    select(null);
    select(row.id);
    const reopened = screen.getByDisplayValue("B");
    await act(async () => stale.resolve([initial]));
    expect(listed()).toHaveTextContent(/^B$/);
    expect(reopened).toHaveValue("B");
    typeTitle(reopened, "C");
    Object.assign(row, { version: 3, kind: "birth" });
    await refresh();
    expect(listed()).toHaveAttribute("data-kind", "birth");
    const release = holdUpdate(update);
    await advance(500);
    await refresh(); // C の実際の基底 B/v3 が返っても C を表示し続ける
    expect(listed()).toHaveTextContent(/^C$/);
    const reads = list.mock.calls.length;
    await release();
    await act(async () => flushAllAutoSaves());
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "C", baseVersion: 3 }),
    );
    expect(row).toMatchObject({ title: "C", kind: "birth", version: 4 });
    expect(list).toHaveBeenCalledTimes(reads + 1); // 通常の成功による一覧再読込だけ
  });

  it("同じ欄で元の題に戻して閉じても、先行保存の実版で戻す", async () => {
    const { row, update, title } = await open();
    const a = row.title;
    const release = holdUpdate(update);
    typeTitle(title, "B");
    await advance(500);
    typeTitle(title, a);
    select(null);
    await release();
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: a, baseVersion: 2 }),
    );
    expect(row).toMatchObject({ title: a, version: 3 });
  });

  it("後続稿がない旧欄の失敗は明示 flush でだけ再試行する", async () => {
    const { row, update, title } = await open();
    const release = holdUpdate(update, "Disk full");
    typeTitle(title, "B");
    await advance(500);
    select(null);
    await release();
    await advance(2000);
    expect(update).toHaveBeenCalledTimes(1);
    expect(listed()).toHaveTextContent(row.title);
    await act(async () => flushAllAutoSaves());
    expect(update).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({ title: "B", version: 2 });
  });

  it.each(["成功", "失敗"])(
    "閉じた欄が失敗し、開き直した次稿が%sしても、旧稿は再送しない",
    async (outcome) => {
      const { row, update, title } = await open();
      const initial = { ...row };
      const release = holdUpdate(update, "Disk full");
      typeTitle(title, "B");
      await advance(500);
      select(null);
      select(row.id);
      const reopened = screen.getByDisplayValue("B");
      typeTitle(reopened, "C");
      if (outcome === "失敗")
        update.mockResolvedValueOnce(failure("Disk full"));
      await advance(500);
      await release();
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "C", baseVersion: 1 }),
      );
      expect(reopened).toHaveValue("C");
      if (outcome === "失敗") {
        expect(row).toEqual(initial);
        expect(listed()).toHaveTextContent(initial.title);
        expect(
          useEditorSessionStore
            .getState()
            .isDocumentDirty({ kind: "chronicle-event", id: row.id }),
        ).toBe(true);
      }
      await act(async () => flushAllAutoSaves());
      expect(update).toHaveBeenCalledTimes(outcome === "成功" ? 2 : 3);
      expect(update.mock.calls.slice(1).map(([patch]) => patch.title)).toEqual(
        outcome === "成功" ? ["C"] : ["C", "C"],
      );
      expect(row).toMatchObject({ title: "C", version: 2 });
      expect(listed()).toHaveTextContent(/^C$/);
    },
  );

  it("失敗した次稿を残し、旧行ではなく新版で戻された題だけを通す", async () => {
    const { row, list, update, title } = await open();
    const initial = { ...row };
    typeTitle(title, "B");
    await advance(500);
    update.mockResolvedValueOnce(failure("Disk full"));
    typeTitle(title, "C");
    await advance(500);
    list.mockResolvedValueOnce([initial]);
    await refresh();
    expect(listed()).toHaveTextContent(/^B$/);
    expect(title).toHaveValue("C");
    Object.assign(row, { title: initial.title, version: 3 });
    await refresh();
    expect(listed()).toHaveTextContent(initial.title);
    expect(title).toHaveValue("C");
    fireEvent.blur(title);
    await advance(0);
    expect(conflict()).toBeInTheDocument();
    expect(update).toHaveBeenCalledTimes(2);
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    await advance(500);
    expect(update).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "C", baseVersion: 3 }),
    );
    expect(row).toMatchObject({ title: "C", version: 4 });
  });

  it.each(["欠行", "別作品"])(
    "遅い応答で%sに題を投影しない",
    async (boundary) => {
      const { row, list, update, title } = await open();
      const done = deferred<void>();
      const write = update.getMockImplementation()!;
      update.mockImplementationOnce(async (payload) => {
        const result = await write(payload);
        await done.promise;
        return result;
      });
      typeTitle(title, "B");
      await advance(500);
      if (boundary === "欠行") {
        list.mockResolvedValue([]);
        await refresh();
      } else {
        Object.assign(row, { projectId: "p2", version: 1, title: "X" });
        await act(async () => {
          publishCurrentProjectId(row.projectId);
          useProjectStore.setState({ currentProjectId: row.projectId });
        });
        select(row.id);
        expect(screen.getByDisplayValue("X")).toBeInTheDocument();
      }
      await act(async () => done.resolve());
      if (boundary === "欠行") {
        expect(screen.queryByTestId("listed-title")).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue("B")).not.toBeInTheDocument();
        expect(useChronicleStore.getState().selectedEventId).toBeNull();
      } else expect(listed()).toHaveTextContent(/^X$/);
      expect(update).toHaveBeenCalledTimes(1);
    },
  );

  it("一覧で外の題が届くと書かず、保持で最新の版に書く（帯は出直さない）", async () => {
    const { row, update, title } = await editAgainstRefreshedTitle();

    expect(update).not.toHaveBeenCalled();
    expect(conflict()).toBeInTheDocument();
    expect(title).toHaveValue(DRAFT);

    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-keep")),
    );
    expect(conflict()).not.toBeInTheDocument();
    await advance(2000);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ baseVersion: 2, title: DRAFT }),
    );
    expect(row.title).toBe(DRAFT);
    expect(conflict()).not.toBeInTheDocument();
  });

  it("一覧で外の題が届いた後に再読み込みを選ぶと、下書きを書かず外の題に戻す", async () => {
    const { row, update, title } = await editAgainstRefreshedTitle();
    expect(conflict()).toBeInTheDocument();
    await act(async () =>
      fireEvent.click(screen.getByTestId("external-edit-reload")),
    );
    await advance(2500);
    expect(title).toHaveValue(OUTSIDE_TITLE);
    expect(row.title).toBe(OUTSIDE_TITLE);
    expect(update).not.toHaveBeenCalled();
    expect(conflict()).not.toBeInTheDocument();
  });

  it.each(["題", "本文"])(
    "native に%sの古い版を拒まれたら帯を出し、保持で最新の版に書く",
    async (field) => {
      const { row, update, title } = await open();
      row.version = 2; // 保存先だけ進む。まだ一覧を読み直していない。
      const patch =
        field === "題" ? { title: DRAFT } : { detail: doc("下書き本文") };
      if (field === "題") fireEvent.change(title, { target: { value: DRAFT } });
      else fireEvent.click(screen.getByTestId("edit-body"));
      await advance(2000);
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ baseVersion: 1, ...patch }),
      );
      expect(conflict()).toBeInTheDocument();

      await act(async () =>
        fireEvent.click(screen.getByTestId("external-edit-keep")),
      );
      await advance(2500);
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ baseVersion: 2, ...patch }),
      );
      expect(row).toMatchObject({ version: 3, ...patch });
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it.each([
    ["通信障害", "IPC_BACKEND_UNAVAILABLE"],
    ["ライセンス", "License does not allow this operation"],
    ["隔離", "WORKSPACE_QUARANTINED"],
    ["別 id", mismatch("other-event", 1, 2)],
    ["別の基底版", mismatch(EVENT_ID, 0, 2)],
    ["同じ版", mismatch(EVENT_ID, 1, 1)],
    ["似た文言", `${mismatch(EVENT_ID, 1, 2)} (cache)`],
  ])(
    "native の版違い以外（%s）の拒否や楽観更新の巻き戻しでは帯を出さない",
    async (_name, message) => {
      const { row, update, title } = await open();
      update.mockResolvedValueOnce(failure(message));
      fireEvent.change(title, { target: { value: DRAFT } });
      await advance(2500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("listed-title")).toHaveTextContent(row.title);
      expect(title).toHaveValue(DRAFT);
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it.each(["別の command", "別の code", "型のない拒否"])(
    "文言が一致しても%sでは帯を出さない",
    async (kind) => {
      const { update, title } = await open();
      const message = mismatch(EVENT_ID, 1, 2);
      update.mockRejectedValueOnce(
        kind === "型のない拒否"
          ? { message }
          : new IpcInvokeError(
              kind === "別の command" ? "agent_event_update" : "event_update",
              {
                message,
                code:
                  kind === "別の code" ? "IPC_BACKEND_UNAVAILABLE" : "UNKNOWN",
                retryable: false,
                outcome: "failed",
              },
            ),
      );
      fireEvent.change(title, { target: { value: DRAFT } });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it.each(["成功", "失敗"])(
    "自分の楽観更新中に打ち足しても帯を出さない（先の保存が%s）",
    async (outcome) => {
      const { row, update, title } = await open();
      const release = holdUpdate(
        update,
        outcome === "失敗" ? "Disk full" : undefined,
      );
      fireEvent.change(title, { target: { value: DRAFT } });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("listed-title")).toHaveTextContent(DRAFT);
      fireEvent.change(title, { target: { value: `${DRAFT}の続き` } });
      await advance(2500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(conflict()).not.toBeInTheDocument();
      await release();
      await advance(500);
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ title: `${DRAFT}の続き` }),
      );
      expect(conflict()).not.toBeInTheDocument();
      expect(row.title).toBe(`${DRAFT}の続き`);
    },
  );

  it.each(["開始時", "拒否時"])(
    "取り消し・やり直しが%sに返事待ちなら帯を出さない",
    async (phase) => {
      const { row, update, title } = await open();
      row.version = 2;
      const release = holdUpdate(update);
      useGlobalHistoryStore.setState({ isReplaying: phase === "開始時" });
      fireEvent.change(title, { target: { value: DRAFT } });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      useGlobalHistoryStore.setState({ isReplaying: phase === "拒否時" });
      await release();
      expect(title).toHaveValue(DRAFT);
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it.each(["閉じた", "対象を外した", "作業場を開き直した"])(
    "拒否を受けた時に詳細欄を%sなら帯を登録しない",
    async (change) => {
      const { row, update, title, unmount } = await open();
      row.version = 2;
      const release = holdUpdate(update);
      fireEvent.change(title, { target: { value: DRAFT } });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      act(() => {
        if (change === "閉じた") unmount();
        else if (change === "対象を外した")
          useChronicleStore.getState().setSelectedEventId(null);
        else setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 2 });
      });
      await release();
      expect(useExternalWriteStore.getState().conflicts).toEqual([]);
    },
  );

  it("native 拒否の帯が出ている間は打ち足しても題と本文の自動保存をしない", async () => {
    const { row, update, title } = await open();
    row.version = 2;
    fireEvent.change(title, { target: { value: DRAFT } });
    await advance(500);
    expect(update).toHaveBeenCalledTimes(1);
    expect(conflict()).toBeInTheDocument();
    fireEvent.change(title, { target: { value: `${DRAFT}の続き` } });
    fireEvent.click(screen.getByTestId("edit-body"));
    await advance(4000);
    expect(update).toHaveBeenCalledTimes(1);
    expect(conflict()).toBeInTheDocument();
  });
});
