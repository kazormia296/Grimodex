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
    eventsById: Map<string, Pick<EventRow, "title" | "kind">>;
  }) => (
    <>
      <output data-testid="listed-title">
        {eventsById.get("event-1")?.title}
      </output>
      <output data-testid="listed-kind">
        {eventsById.get("event-1")?.kind}
      </output>
      <output data-testid="other-title">
        {eventsById.get("event-2")?.title}
      </output>
    </>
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
    kind: "generic" as EventRow["kind"],
    ordinal: "a0",
    precision: "exact",
    startGranularity: "none",
    endGranularity: "none",
    secret: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const other = { ...row, id: "event-2", ordinal: "a1", title: "別の題" };
  const columns = Object.entries(getTableColumns(events));
  const readRows = () =>
    [row, other].map((event) =>
      Object.fromEntries(
        columns.map(([key, c]) => [c.name, Reflect.get(event, key) ?? null]),
      ),
    );
  const list = vi.fn(async () => readRows());
  const holdList = () => {
    const snapshot = readRows();
    let release!: (rows: typeof snapshot) => void;
    const gate = new Promise<typeof snapshot>((resolve) => {
      release = resolve;
    });
    list.mockImplementationOnce(() => gate);
    return () => act(async () => release(snapshot));
  };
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
        const rows = args?.sql?.includes('from "events"') ? await list() : [];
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
  return { row, other, list, holdList, update, title, unmount: view.unmount };
}

const mismatch = (id: string, base: number, actual: number) =>
  `event '${id}' version conflict: expected ${base}, found ${actual}`;
const failure = (error: string) => ({ ok: false, error });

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
const refresh = () =>
  act(async () => useChronicleStore.getState().bumpRevision());
const listedTitle = () => screen.getByTestId("listed-title");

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

  it.each(["成功前", "成功後"])(
    "題の再読込競合: %sに旧版を受けても題を戻さず続きは一度だけ保存する",
    async (order) => {
      const { row, other, list, holdList, update, title } = await open();
      const releaseSave = holdUpdate(update);
      fireEvent.change(title, { target: { value: "B" } });
      await advance(500);
      expect(update).toHaveBeenCalledTimes(1);
      expect(listedTitle()).toHaveTextContent(/^B$/);

      other.title = "一覧応答で届いた別の題";
      const releaseRead = holdList();
      await refresh();
      expect(list).toHaveBeenCalledTimes(2);
      if (order === "成功後") {
        // 保存の通知が起こす現世代にも、保存前に採った一覧を返す。
        const releaseCurrentRead = holdList();
        await releaseSave();
        expect(row).toMatchObject({ title: "B", version: 2 });
        expect(list).toHaveBeenCalledTimes(3);
        await releaseRead();
        expect(screen.getByTestId("other-title")).not.toHaveTextContent(
          other.title,
        );
        await releaseCurrentRead();
      } else {
        await releaseRead();
      }
      expect(screen.getByTestId("other-title")).toHaveTextContent(other.title);
      expect(listedTitle()).toHaveTextContent(/^B$/);
      expect(title).toHaveValue("B");

      const releaseNextSave = holdUpdate(update);
      fireEvent.change(title, { target: { value: "C" } });
      if (order === "成功前") await releaseSave();
      await advance(500);
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ baseVersion: 2, title: "C" }),
      );
      // B の保存版は C にとっては既知の旧版。
      await refresh();
      expect(listedTitle()).toHaveTextContent(/^C$/);
      expect(title).toHaveValue("C");
      await releaseNextSave();
      expect(row).toMatchObject({ title: "C", version: 3 });
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it("題の再読込競合: 旧版を受けて詳細を閉じた後の失敗は明示 flush で再保存する", async () => {
    const { row, update, title } = await open();
    const release = holdUpdate(update, "Disk full");
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    await refresh();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    act(() => useChronicleStore.getState().setSelectedEventId(null));
    expect(title).not.toBeInTheDocument();
    await release();
    const dirty = () =>
      useEditorSessionStore
        .getState()
        .isDocumentDirty({ kind: "chronicle-event", id: row.id });
    expect(dirty()).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => flushAllAutoSaves());
    expect(update).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({ title: "B", version: 2 });
    expect(dirty()).toBe(false);
  });

  it.each(["成功", "失敗"])(
    "題の再読込競合: 詳細だけ開き直し、先行保存が%sしても後続の題を所有する",
    async (outcome) => {
      const { row, update, title } = await open();
      const original = row.title;
      const releaseB = holdUpdate(
        update,
        outcome === "失敗" ? "Disk full" : undefined,
      );
      const releaseC = holdUpdate(
        update,
        outcome === "失敗" ? "Disk full" : undefined,
      );
      fireEvent.change(title, { target: { value: "B" } });
      await advance(500);
      act(() => useChronicleStore.getState().setSelectedEventId(null));
      act(() => useChronicleStore.getState().setSelectedEventId(row.id));
      const reopened = screen.getByPlaceholderText(title.placeholder);
      fireEvent.change(reopened, { target: { value: "C" } });
      await advance(500);
      expect(listedTitle()).toHaveTextContent(/^C$/);
      expect(update).toHaveBeenCalledTimes(1);
      await refresh();
      await releaseB();
      expect(update).toHaveBeenCalledTimes(2);
      await refresh();
      expect(listedTitle()).toHaveTextContent(/^C$/);
      expect(reopened).toHaveValue("C");
      await releaseC();
      const expected = outcome === "成功" ? "C" : original;
      expect(row.title).toBe(expected);
      expect(listedTitle()).toHaveTextContent(expected);
      expect(reopened).toHaveValue("C");
      expect(conflict()).not.toBeInTheDocument();
    },
  );

  it("題の再読込競合: 後続保存の成功後に先行成功の版を初めて読んでも戻さない", async () => {
    const { row, holdList, update, title } = await open();
    const releaseB = holdUpdate(update);
    const releaseC = holdUpdate(update);
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    const readA = holdList();
    await releaseB();
    await readA();
    fireEvent.change(title, { target: { value: "C" } });
    await advance(500);
    const readB = holdList();
    await releaseC();
    expect(row).toMatchObject({ title: "C", version: 3 });
    await readB();
    expect(listedTitle()).toHaveTextContent(/^C$/);
    expect(title).toHaveValue("C");
  });

  it("題の再読込競合: 後続保存の失敗後も先行成功の版より古い読みだけを覆う", async () => {
    const { row, holdList, update, title } = await open();
    const original = row.title;
    const releaseB = holdUpdate(update);
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    const releaseOldRead = holdList();
    await releaseB();
    expect(row).toMatchObject({ title: "B", version: 2 });
    update.mockResolvedValueOnce(failure("Disk full"));
    fireEvent.change(title, { target: { value: "C" } });
    await advance(500);
    expect(update).toHaveBeenCalledTimes(2);
    expect(listedTitle()).toHaveTextContent(/^B$/);
    await releaseOldRead();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    row.title = original;
    row.version = 3;
    await refresh();
    expect(listedTitle()).toHaveTextContent(original);
    expect(title).toHaveValue("C");
  });

  it("題の再読込競合: 成功後に外で旧題に変更された新しい版はそのまま通す", async () => {
    const { row, holdList, update, title } = await open();
    const originalTitle = row.title;
    const releaseSave = holdUpdate(update);
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    const releaseRead = holdList();
    await releaseSave();
    expect(row).toMatchObject({ title: "B", version: 2 });
    fireEvent.change(title, { target: { value: "C" } });
    row.title = originalTitle;
    row.version = 3;
    row.kind = "birth";
    await refresh();
    await releaseRead();
    expect(listedTitle()).toHaveTextContent(originalTitle);
    expect(screen.getByTestId("listed-kind")).toHaveTextContent(row.kind);
    expect(title).toHaveValue("C");
    await advance(500);
    expect(update).toHaveBeenCalledTimes(1);
    expect(conflict()).toBeInTheDocument();
  });

  it("題の再読込競合: 保存が失敗したら保護を解いて一覧の題を巻き戻す", async () => {
    const { row, holdList, update, title } = await open();
    const releaseSave = holdUpdate(update, "Disk full");
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    const releaseRead = holdList();
    await refresh();
    await releaseRead();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    await releaseSave();
    expect(listedTitle()).toHaveTextContent(row.title);
    await refresh();
    expect(listedTitle()).toHaveTextContent(row.title);
    expect(title).toHaveValue("B");
    expect(conflict()).not.toBeInTheDocument();
  });

  it("題の再読込競合: 拒否より先に届いた別の版を同じ題でも巻き戻さない", async () => {
    const { row, update, title } = await open();
    const releaseSave = holdUpdate(update);
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    row.title = "B";
    row.version = 2;
    await refresh();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    await releaseSave();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    expect(conflict()).toBeInTheDocument();
  });

  it("題の再読込競合: 開き直した作業場の同じ ID を古い読みや拒否で戻さない", async () => {
    const { row, other, holdList, update, title } = await open();
    const releaseOldSave = holdUpdate(update, "Disk full");
    fireEvent.change(title, { target: { value: "B" } });
    await advance(500);
    const releaseOldRead = holdList();
    await refresh();
    other.title = "開き直し後の別の題";
    await act(async () => {
      setCurrentWorkspaceIdentity({ path: WORKSPACE, openRevision: 2 });
      useWorkspaceStore.setState({ workspaceOpenRevision: 2 });
    });
    await releaseOldRead();
    expect(listedTitle()).toHaveTextContent(row.title);
    expect(screen.getByTestId("other-title")).toHaveTextContent(other.title);

    act(() => useChronicleStore.getState().setSelectedEventId(row.id));
    const newTitle = screen.getByDisplayValue<HTMLInputElement>(row.title);
    const releaseNewSave = holdUpdate(update);
    fireEvent.change(newTitle, { target: { value: "B" } });
    await advance(500);
    expect(update).toHaveBeenCalledTimes(2);
    expect(listedTitle()).toHaveTextContent(/^B$/);
    await releaseOldSave();
    expect(listedTitle()).toHaveTextContent(/^B$/);
    expect(newTitle).toHaveValue("B");
    await releaseNewSave();
    expect(row).toMatchObject({ title: "B", version: 2 });
    expect(conflict()).not.toBeInTheDocument();
  });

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
