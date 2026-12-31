// @vitest-environment happy-dom
import { Profiler, StrictMode } from "react";
import { toast } from "sonner";
import { searchCodexEntries } from "../search";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  listCodexEntries,
  listCodexMatchTargets,
  updateCodexEntry,
  type CodexEntry,
  type CodexEntryWriteResult,
  type CodexMatchRow,
} from "../api";

// store は本物を使い、その下の IPC だけを差し替える。
vi.mock("../api", () => ({
  listCodexEntries: vi.fn(),
  listCodexMatchTargets: vi.fn(),
  getCodexEntry: vi.fn(),
  createCodexEntry: vi.fn(),
  updateCodexEntry: vi.fn(),
  deleteCodexEntry: vi.fn(),
  listCodexEntriesByMessageId: vi.fn(),
}));
vi.mock("../typeApi", () => ({ listCodexTypes: vi.fn(async () => []) }));
vi.mock("../search", () => ({ searchCodexEntries: vi.fn() }));
vi.mock("@/features/timelapse/recorder", () => ({
  recordChangeEvent: vi.fn(),
  getRecorderSessionId: () => "connections-test-session",
}));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));
const io = vi.hoisted(() => ({
  listRelations: vi.fn(),
  resolveHidden: vi.fn(),
}));
vi.mock("../codexRelationApi", () => ({
  listCodexRelations: (projectId: string) => io.listRelations(projectId),
}));
vi.mock("./readRelationRecordIds", () => ({
  readRelationRecordIds: vi.fn(async () => []),
}));
vi.mock("../codexRelationEvents", () => ({
  subscribeCodexRelationsChanged: () => () => {},
}));
vi.mock("./connectionsChatBridge", () => ({
  resolveConnectionsHiddenEntryIds: (
    projectId: string,
    entryIds: readonly string[],
  ) => io.resolveHidden(projectId, entryIds),
}));

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "../codexStore";
import { ConnectionsDialog } from "./ConnectionsDialog";

function row(id: string, name: string, version = 0) {
  return {
    id,
    projectId: "p",
    parentId: null,
    type: "character",
    name,
    aliases: "[]",
    excludedAliases: "[]",
    readings: null,
    contextMode: "mentioned",
    version,
  } as unknown as CodexEntry;
}
const self = row("self", "主人公");
const other = row("other", "ミナ");
const place = { ...row("place", "港町"), type: "location" };
const all = [self, other, place];
const targets = all.map(
  ({ id, name, type, aliases, excludedAliases, contextMode }) => ({
    id,
    name,
    type,
    aliases,
    excludedAliases,
    contextMode,
  }),
);
const relation = {
  id: "link",
  fromCodexId: "self",
  toCodexId: "other",
  directionality: "directed",
  relationType: "友人",
  label: "友人",
};

// 描き直しが止まらない場合に、試験が固まらず落ちるようにする上限。
const RENDER_LIMIT = 200;
let renders = 0;
const countRender = () => {
  renders += 1;
  if (renders > RENDER_LIMIT) throw new Error("描き直しが止まらない");
};
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

beforeEach(() => {
  renders = 0;
  publishCurrentProjectId("p");
  useGlobalHistoryStore.getState().clear();
  useCodexStore.getState().resetForProject();
  vi.mocked(listCodexEntries).mockReset().mockResolvedValue(all);
  vi.mocked(listCodexMatchTargets).mockReset().mockResolvedValue(targets);
  useCodexStore.setState({
    entries: [self, other],
    completionTargets: targets,
    completionTargetsProjectId: "p",
    selectedEntry: null,
    searchQuery: "",
    filterType: null,
  });
  io.listRelations.mockReset().mockResolvedValue([relation]);
  io.resolveHidden.mockReset().mockResolvedValue(new Set());
});
afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
});

function open() {
  const onOpenChange = vi.fn();
  const dialog = (open: boolean) => (
    <ConnectionsDialog entry={self} open={open} onOpenChange={onOpenChange} />
  );
  const view = render(dialog(true));
  return { onOpenChange, show: (open: boolean) => view.rerender(dialog(open)) };
}

function type(value: string) {
  fireEvent.change(screen.getByRole("textbox"), { target: { value } });
}
async function pick(name = "ミナ") {
  type(name);
  fireEvent.click(
    await screen.findByRole("button", { name: new RegExp(name) }),
  );
}
function viaPlace() {
  io.listRelations.mockResolvedValue([
    { ...relation, id: "first", toCodexId: place.id },
    { ...relation, id: "second", fromCodexId: place.id },
  ]);
}
async function searchList() {
  vi.mocked(searchCodexEntries).mockResolvedValue([self]);
  await useCodexStore.getState().search("主人公");
  expect(useCodexStore.getState().entries).toEqual([self]);
  expect(useCodexStore.getState().completionTargetsProjectId).toBe("p");
}
function pendingStore() {
  useCodexStore.setState({ completionTargetsProjectId: null });
  const before = useCodexStore.getState();
  return () => {
    const after = useCodexStore.getState();
    for (const key of [
      "isLoading",
      "entries",
      "completionTargets",
      "completionTargetsProjectId",
    ] as const)
      expect(after[key]).toBe(before[key]);
    expect(listCodexEntries).not.toHaveBeenCalled();
  };
}
function holdRead() {
  let resolve!: (rows: CodexMatchRow[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<CodexMatchRow[]>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => {});
  vi.mocked(listCodexMatchTargets).mockReturnValueOnce(promise);
  return {
    finish: (rows = targets) => act(async () => resolve(rows)),
    fail: () => act(async () => reject(new Error())),
  };
}
const readError = "内容を確かめられませんでした。もう一度お試しください";

describe("作品全体の項目でつながりを調べる", () => {
  it("人物の一覧から場所を経由するつながりを調べる", async () => {
    viaPlace();
    open();
    await pick();
    await screen.findByText("間に 1 項目");
    expect(screen.getByText("港町")).toBeTruthy();
  });
  it("人物の一覧から場所を相手に選べる", async () => {
    open();
    await pick("港町");
    expect(screen.getByText("相手の項目：港町")).toBeTruthy();
  });
  it("一覧を場所に切り替えても相手と結果を保つ", async () => {
    const { onOpenChange } = open();
    await pick();
    await screen.findByText("直接つながっている");
    vi.mocked(listCodexEntries).mockResolvedValue([place]);
    await act(() => useCodexStore.getState().setFilterType("location"));
    expect(useCodexStore.getState().entries).toEqual([place]);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByText("直接つながっている")).toBeTruthy();
  });
  it("一覧の読込中は直前の相手と結果を保ち、削除が確定した時に閉じる", async () => {
    const { onOpenChange } = open();
    await pick();
    await screen.findByText("直接つながっている");
    vi.mocked(listCodexEntries).mockResolvedValue([self]);
    const read = holdRead();
    let loaded!: Promise<void>;
    act(() => {
      loaded = useCodexStore.getState().loadEntries();
    });
    try {
      expect(useCodexStore.getState().completionTargetsProjectId).toBeNull();
      expect(screen.getByText("相手の項目：ミナ")).toBeTruthy();
      expect(screen.getByText("直接つながっている")).toBeTruthy();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(listCodexMatchTargets).toHaveBeenCalledTimes(1);
    } finally {
      await read.finish([targets[0]]);
      await act(() => loaded);
    }
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
  it("一覧が確定する前に小窓だけで一度読み、相手を選べる", async () => {
    const unchanged = pendingStore();
    const read = holdRead();
    open();
    try {
      unchanged();
      type("ミナ");
      expect(screen.queryByRole("button", { name: /ミナ/ })).toBeNull();
    } finally {
      await read.finish();
    }
    await pick();
    await screen.findByText("直接つながっている");
    expect(listCodexMatchTargets).toHaveBeenCalledTimes(1);
    expect(listCodexMatchTargets).toHaveBeenCalledWith("p");
    unchanged();
  });
  it("項目の読込中と失敗時は候補の位置だけで案内し、一覧の確定後に候補を出す", async () => {
    const unchanged = pendingStore();
    const error = vi.spyOn(toast, "error");
    const read = holdRead();
    open();
    try {
      expect(screen.getByRole("status")).toHaveTextContent("読み込み中…");
      for (const text of ["なし", "主人公"]) {
        type(text);
        expect(screen.getByRole("status")).toHaveTextContent("読み込み中…");
        expect(
          screen.queryByText(/一致する項目|同じ項目|つながっていません/),
        ).toBeNull();
      }
      unchanged();
    } finally {
      await read.fail();
    }
    type("なし");
    expect(screen.getByText(readError)).toBeTruthy();
    expect(
      screen.queryByText(/一致する項目|同じ項目|つながっていません/),
    ).toBeNull();
    expect(error).not.toHaveBeenCalled();
    expect(listCodexMatchTargets).toHaveBeenCalledTimes(1);
    unchanged();
    type("ミナ");
    await act(() => useCodexStore.getState().loadEntries());
    expect(screen.queryByText(readError)).toBeNull();
    expect(screen.getByRole("button", { name: /ミナ/ })).toBeTruthy();
  });
  it("別の作品の一覧からは候補を出さない", async () => {
    useCodexStore.setState({
      completionTargetsProjectId: "q",
      completionTargets: [{ ...targets[1], name: "別作品" }],
    });
    const read = holdRead();
    open();
    try {
      type("別作品");
      expect(screen.queryByRole("button", { name: /別作品/ })).toBeNull();
      expect(listCodexMatchTargets).toHaveBeenCalledWith("p");
    } finally {
      await read.finish();
    }
  });
  it("除外確認ができない時は一覧外の場所にも設定に従い除外の札を付ける", async () => {
    viaPlace();
    useCodexStore.setState({
      completionTargets: [
        ...targets.slice(0, 2),
        { ...targets[2], contextMode: "hidden" },
      ],
    });
    io.resolveHidden.mockRejectedValue(new Error());
    open();
    await pick();
    await screen.findByText("（AI から除外）");
    expect(screen.getByText("港町")).toBeTruthy();
  });
  it("設定が null の相手は候補でも結果でも除外の確認ができないと示す", async () => {
    useCodexStore.setState({
      completionTargets: [
        targets[0],
        { ...targets[1], contextMode: null } as unknown as CodexMatchRow,
      ],
    });
    io.resolveHidden.mockRejectedValue(new Error());
    open();
    type("ミナ");
    const button = screen.getByRole("button", { name: /ミナ/ });
    await within(button).findByText("確かめられません");
    expect(within(button).queryByText("（AI から除外）")).toBeNull();
    fireEvent.click(button);
    await screen.findByText("直接つながっている");
    expect(screen.getAllByText("確かめられません")).toHaveLength(2);
    expect(screen.queryByText("（AI から除外）")).toBeNull();
  });
  it("閉じた後の読みを使わず開くたびに小窓で読み直す", async () => {
    const unchanged = pendingStore();
    const read = holdRead();
    const { show } = open();
    try {
      unchanged();
      show(false);
    } finally {
      await read.finish([targets[0]]);
    }
    unchanged();
    show(true);
    await pick();
    expect(listCodexMatchTargets).toHaveBeenCalledTimes(2);
    unchanged();
  });
  it("StrictMode でも小窓の読みで候補を出す", async () => {
    const unchanged = pendingStore();
    render(
      <StrictMode>
        <ConnectionsDialog entry={self} open onOpenChange={() => {}} />
      </StrictMode>,
    );
    type("港町");
    await screen.findByRole("button", { name: /港町/ });
    unchanged();
  });
  it("一覧の検索対象外の相手と場所を使って調べる", async () => {
    viaPlace();
    await searchList();
    open();
    await pick();
    await screen.findByText("間に 1 項目");
    expect(screen.getByText("港町")).toBeTruthy();
  });
  it("一覧の検索対象外の場所も間の項目の種類で絞れる", async () => {
    viaPlace();
    await searchList();
    open();
    await pick();
    await screen.findByText("間に 1 項目");
    const group = within(
      screen.getByRole("group", { name: "間に入る項目の種類" }),
    );
    const location = group.getByRole("button", { name: "場所" });
    fireEvent.click(location);
    expect(location).toHaveAttribute("aria-pressed", "true");
    await screen.findByText("港町");
    fireEvent.click(location);
    fireEvent.click(group.getByRole("button", { name: "人物" }));
    await screen.findByText("絞り込みに合うつながりが見つかりません。");
  });
  it("先に確定した一覧を次の読込中も使い、遅れた小窓の行は使わない", async () => {
    pendingStore();
    const local = holdRead();
    open();
    type("ミナ");
    try {
      expect(listCodexMatchTargets).toHaveBeenCalledTimes(1);
      await act(() => useCodexStore.getState().loadEntries());
      expect(screen.getByRole("button", { name: /ミナ/ })).toBeTruthy();
      expect(listCodexMatchTargets).toHaveBeenCalledTimes(2);
    } finally {
      await local.finish([targets[0]]);
    }
    expect(screen.getByRole("button", { name: /ミナ/ })).toBeTruthy();
    const read = holdRead();
    let loaded!: Promise<void>;
    act(() => {
      loaded = useCodexStore.getState().loadEntries();
    });
    try {
      expect(screen.getByRole("button", { name: /ミナ/ })).toBeTruthy();
      expect(listCodexMatchTargets).toHaveBeenCalledTimes(3);
    } finally {
      await read.finish();
      await act(() => loaded);
    }
  });
  it("小窓の再読込では最新の行を使い、相手がいなくても一覧の確定を待つ", async () => {
    pendingStore();
    const { onOpenChange } = open();
    await pick();
    await screen.findByText("直接つながっている");
    const refresh = () =>
      act(async () =>
        useCodexStore.setState({ completionTargets: [...targets] }),
      );
    vi.mocked(listCodexMatchTargets).mockRejectedValueOnce(new Error());
    await refresh();
    expect(screen.getByText("直接つながっている")).toBeTruthy();
    expect(screen.queryByText(readError)).toBeNull();
    const slow = holdRead();
    try {
      await refresh();
      vi.mocked(listCodexMatchTargets).mockResolvedValue([self]);
      await refresh();
      await screen.findByText(
        "選んだつながりが見つかりません。もう一度調べてください",
      );
    } finally {
      await slow.finish();
    }
    await settle();
    expect(screen.getByText(/選んだつながりが見つかりません/)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    await act(() => useCodexStore.getState().loadEntries());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
  it("一覧の確定前に改名したら小窓で一度だけ読み直す", async () => {
    pendingStore();
    open();
    type("ミナ");
    await screen.findByRole("button", { name: /ミナ/ });
    const renamed = row("other", "ミナ改", 1);
    vi.mocked(listCodexMatchTargets).mockResolvedValue([self, renamed]);
    vi.mocked(updateCodexEntry).mockResolvedValue({
      ...renamed,
      __writeReceipt: {
        changeEventUid: "change-event-test",
        maintenanceTransactionId: "maintenance-transaction-test",
        undoJournalId: "undo-journal-test",
      },
    } as CodexEntryWriteResult);
    await act(async () => {
      await useCodexStore.getState().update("other", { name: renamed.name });
    });
    expect(useCodexStore.getState().completionTargetsProjectId).toBeNull();
    await screen.findByRole("button", { name: /ミナ改/ });
    await settle();
    expect(listCodexMatchTargets).toHaveBeenCalledTimes(2);
  });
});

describe("本物の store で項目の一覧が入れ替わる時", () => {
  it("保存と再読込の後に、描き直しと関係の読みが繰り返されない", async () => {
    const user = userEvent.setup();
    render(
      <Profiler id="connections" onRender={countRender}>
        <ConnectionsDialog entry={self} open onOpenChange={() => {}} />
      </Profiler>,
    );
    await user.type(
      screen.getByRole("textbox", { name: "相手の項目" }),
      "ミナ",
    );
    await user.click(screen.getByRole("button", { name: /ミナ/ }));
    await screen.findByText("直接つながっている");
    await settle();

    const expectStable = async (reads: number) => {
      await waitFor(() =>
        expect(io.listRelations).toHaveBeenCalledTimes(reads),
      );
      await screen.findByText("直接つながっている");
      await settle();
      const settledRenders = renders;
      const settledResolves = io.resolveHidden.mock.calls.length;
      await settle();
      expect(renders).toBe(settledRenders);
      expect(io.resolveHidden).toHaveBeenCalledTimes(settledResolves);
      expect(io.listRelations).toHaveBeenCalledTimes(reads);
    };
    await expectStable(1);

    const beforeSave = useCodexStore.getState().entries;
    vi.mocked(updateCodexEntry).mockResolvedValue({
      ...row("other", "ミナ改", 1),
      __writeReceipt: {
        changeEventUid: "change-event-test",
        maintenanceTransactionId: "maintenance-transaction-test",
        undoJournalId: "undo-journal-test",
      },
    } as CodexEntryWriteResult);
    renders = 0;
    await act(async () => {
      await useCodexStore.getState().update("other", { name: "ミナ改" });
    });
    expect(useCodexStore.getState().entries).not.toBe(beforeSave);
    expect(screen.getByText("相手の項目：ミナ改")).toBeTruthy();
    await expectStable(2);

    const beforeReload = useCodexStore.getState().entries;
    vi.mocked(listCodexEntries).mockResolvedValue([
      row("self", "主人公"),
      row("other", "ミナ再読込", 2),
    ]);
    vi.mocked(listCodexMatchTargets).mockResolvedValue([
      self,
      row("other", "ミナ再読込", 2),
    ]);
    renders = 0;
    await act(async () => {
      await useCodexStore.getState().loadEntries();
    });
    expect(useCodexStore.getState().entries).not.toBe(beforeReload);
    expect(screen.getByText("相手の項目：ミナ再読込")).toBeTruthy();
    await expectStable(3);
  });
});
