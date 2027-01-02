// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { getTableColumns } from "drizzle-orm";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { events } from "@/db/schema";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import {
  KeepInterruptedError,
  setUnseenWriteDelivery,
} from "@/features/concurrency/keepConflictHold";
import { claimCenterBody } from "@/features/editor/centerBodyClaims";
import { registerStandaloneKeepMine } from "@/features/editor/standaloneKeepMine";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { discardAllAutoSaves } from "@/hooks/useAutoSave";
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
    <output data-testid="listed-title">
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

// 最初の一覧と詳細欄の表示は、混んだ機械だと Testing Library の既定では足りない。
const UI_WAIT = { timeout: 10_000 };
vi.setConfig({ testTimeout: 60_000 });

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
          ? [
              Object.fromEntries(
                columns.map(([key, c]) => [
                  c.name,
                  Reflect.get(row, key) ?? null,
                ]),
              ),
            ]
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
  await screen.findByText(row.title, undefined, UI_WAIT);
  act(() => useChronicleStore.getState().setSelectedEventId(row.id));
  const title = await screen.findByDisplayValue<HTMLInputElement>(
    row.title,
    undefined,
    UI_WAIT,
  );
  vi.useFakeTimers();
  return { row, update, title, unmount: view.unmount };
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

describe("帯の保持の途中に届く 2 件目（出来事）", () => {
  const documentKey = { kind: "chronicle-event", id: EVENT_ID } as const;
  const push = () =>
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId: EVENT_ID,
      domain: "event",
      opType: "event.update",
      entityId: EVENT_ID,
    });
  const keep = () =>
    act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
  /** 出来事の行を読むたびに、返す直前に呼ぶ。 */
  function onEventRead(before: () => void) {
    const bridge = Reflect.get(globalThis, "grimodex") as {
      invoke: (command: string, args?: { sql?: string }) => Promise<unknown>;
    };
    const { invoke } = bridge;
    bridge.invoke = async (command, args) => {
      if (command === "db_execute" && args?.sql?.includes('from "events"'))
        before();
      return invoke(command, args);
    };
  }
  let notify: MockInstance<typeof toast.error>;
  beforeEach(() => {
    notify = vi.spyOn(toast, "error");
  });
  afterEach(() => {
    notify.mockRestore();
    setUnseenWriteDelivery(null);
  });

  it.each(["先", "後"])(
    "版の読みの間に書かれたら保持を取りやめ、書かない（通知が%s）",
    async (order) => {
      const { row } = await open();
      fireEvent.click(screen.getByTestId("edit-body"));
      act(() => push());
      let eventRead = false;
      onEventRead(() => {
        if (eventRead) return;
        Object.assign(row, { version: 3, detail: doc("2 件目") });
        if (order === "先") push();
        eventRead = true;
      });
      setUnseenWriteDelivery(() => async () => {
        if (order === "後" && eventRead) push();
      });
      await keep();
      await advance(5000);
      fireEvent.click(screen.getByTestId("edit-body"));
      await advance(5000);
      expect(row.detail).toBe(doc("2 件目"));
      expect(conflict()).toBeInTheDocument();
      expect(notify).toHaveBeenCalledTimes(1);
    },
  );

  async function behindOwnTitle() {
    const panel = await open();
    const release = holdUpdate(panel.update);
    fireEvent.change(panel.title, { target: { value: DRAFT } });
    await advance(1000);
    expect(panel.update).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId("edit-body"));
    act(() => push());
    panel.row.detail = doc("1 件目");
    setUnseenWriteDelivery(() => async () => {});
    await keep();
    return { ...panel, release };
  }

  it.each(["詳細が替わる", "通知だけ届く"])(
    "順番待ちの間に%s時は書かず、1 回だけ知らせ、打っても書かない",
    async (kind) => {
      const { row, release } = await behindOwnTitle();
      const outside = kind === "詳細が替わる" ? doc("2 件目") : row.detail;
      row.detail = outside;
      if (kind === "通知だけ届く") act(() => push());
      await release();
      await advance(10);
      expect(notify).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByTestId("edit-body"));
      await advance(6000);
      expect(row.detail).toBe(outside);
      expect(conflict()).toBeInTheDocument();
      expect(notify).toHaveBeenCalledTimes(1);
    },
  );

  it("前に並ぶのが自分の題の保存だけなら保持で書く", async () => {
    const { row, release } = await behindOwnTitle();
    await release();
    await advance(3000);
    expect(row.detail).toBe(doc("下書き本文"));
    expect(conflict()).not.toBeInTheDocument();
    expect(notify).not.toHaveBeenCalled();
  });

  it.each(["2 件目", "打鍵", "無し"])(
    "中央へ渡す直前の照合の間：%s",
    async (during) => {
      const { row } = await open();
      row.version = 2;
      const claim = claimCenterBody("chronicle-event", EVENT_ID);
      const center = vi.fn(async () => {});
      const unregister = registerStandaloneKeepMine(documentKey, center);
      try {
        await act(async () => claim.takeOver());
        act(() => push());
        let checks = 0;
        setUnseenWriteDelivery(() => async () => {
          if (++checks !== 2) return;
          if (during === "2 件目") push();
          if (during === "打鍵")
            fireEvent.click(screen.getByTestId("edit-body"));
        });
        await keep();
        expect(center).toHaveBeenCalledTimes(during === "無し" ? 1 : 0);
        expect(checks).toBe(2);
        if (during === "無し") expect(conflict()).not.toBeInTheDocument();
        else expect(conflict()).toBeInTheDocument();
      } finally {
        unregister();
        await act(async () => claim.release());
      }
    },
  );

  it("中央の保持が取りやめられた時は、帯を残して自動保存を止める", async () => {
    const { update } = await open();
    fireEvent.click(screen.getByTestId("edit-body"));
    const claim = claimCenterBody("chronicle-event", EVENT_ID);
    await act(async () => claim.takeOver());
    act(() => push());
    const center = vi.fn(async () => {
      throw new KeepInterruptedError("center cancelled");
    });
    const unregister = registerStandaloneKeepMine(documentKey, center);
    try {
      await keep();
      expect(center).toHaveBeenCalledTimes(1);
      expect(conflict()).toBeInTheDocument();
      await act(async () => claim.release());
      update.mockClear();
      fireEvent.click(screen.getByTestId("edit-body"));
      await advance(6000);
      expect(update).not.toHaveBeenCalled();
    } finally {
      unregister();
      await act(async () => claim.release());
    }
  });

  it("保存の書込みの後に 2 件目が届いたら、保持を取りやめて帯を残し、次の打鍵で書かない", async () => {
    const { update } = await open();
    fireEvent.click(screen.getByTestId("edit-body"));
    act(() => push());
    const write = update.getMockImplementation()!;
    update.mockImplementationOnce(async (payload) => {
      const result = await write(payload);
      push();
      return result;
    });
    await keep();
    expect(update).toHaveBeenCalledTimes(1);
    expect(conflict()).toBeInTheDocument();
    update.mockClear();
    fireEvent.click(screen.getByTestId("edit-body"));
    await advance(6000);
    expect(update).not.toHaveBeenCalled();
  });

  it("中央へ渡す直前の照合の失敗と同時に帯が外れても、次の打鍵が保存される", async () => {
    const { row } = await open();
    row.version = 2;
    const claim = claimCenterBody("chronicle-event", EVENT_ID);
    await act(async () => claim.takeOver());
    act(() => push());
    let checks = 0;
    setUnseenWriteDelivery(() => async () => {
      if (++checks !== 2) return;
      useExternalWriteStore.getState().shiftConflict(documentKey);
      throw new Error("read failed");
    });
    await keep();
    expect(checks).toBe(2);
    expect(conflict()).not.toBeInTheDocument();
    await act(async () => claim.release());
    await advance(3000);
    fireEvent.click(screen.getByTestId("edit-body"));
    await advance(6000);
    expect(row.detail).toBe(doc("下書き本文"));
  });
});
