import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { toast } from "sonner";
import i18next from "i18next";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { projectCodexWrite } from "@/features/agent-writes/codex";
import { notifySameRendererDocumentWrite } from "@/features/concurrency/documentWriteNotification";
import {
  getExternalWriteCursorForTest,
  pollExternalWritesForTest,
  processExternalEventsForTest,
  stopExternalWriteFeed,
} from "@/features/concurrency/externalWriteFeed";
import { isInlineAiPhaseBodyBlocked } from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { scheduleImeExportRefresh } from "@/features/ime/scheduler";
import { scheduleCodexIndex } from "@/features/semantic-search/scheduler";
import { captureCodexDeletion } from "@/features/trash-bin/captureHooks";
import { restoreCodexEntry } from "@/features/trash-bin/restorers/codex";
import { useTrashBinStore } from "@/features/trash-bin/trashBinStore";
import {
  registerExternalEditConflict,
  unregisterExternalEditConflict,
} from "@/lib/externalEditConflictRegistry";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import {
  setHistoryDropHandler,
  setUndoConflictHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  CodexEntryWriteUnverifiedError,
  isEntryExclusionPending,
  isEntryUnverified,
} from "./entryExclusion";
import * as api from "./api";
import { useCodexStore } from "./codexStore";
import { CodexVersionConflictError } from "./occ";
import {
  codexSettingsStamp,
  shouldBlockCodexSend,
} from "./context/codexExclusionCheck";
import * as phaseApi from "./phaseApi";
import { PhaseEntryWriteUnverifiedError } from "./phaseExclusion";
import { hasUnverifiedPhaseList, usePhaseStore } from "./phaseStore";
import { searchCodexEntries } from "./search";
import { attachWrittenVersion } from "./writtenVersion";

const { capture, phases, rememberDeleted } = vi.hoisted(() => ({
  capture: vi.fn(),
  phases: vi.fn(),
  rememberDeleted: vi.fn(),
}));
vi.mock("@/features/concurrency/externalWriteFeedRead", async (load) => ({
  ...(await load<object>()),
  clearHistoryForRestore: vi.fn(),
  resetFeedReadState: vi.fn(),
  fetchExternalRows: async () => [
    { sequence: 1, domain: "codex", entityType: "codex_entry", entityId: id },
  ],
}));
vi.mock("@/application/externalWrites/externalWriteProjectors", () => ({
  getExternalWriteProjectors: () => ({}),
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: vi.fn(),
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({
    capture,
    restore: vi.fn(),
    rememberDeleted,
    captured: () => rememberDeleted.mock.calls.at(-1)?.[1] ?? [],
  }),
}));
vi.mock("./codexStickyKeys", () => ({
  codexStickyKeys: phases,
}));
vi.mock("@/features/trash-bin/captureHooks", { spy: true });
vi.mock("./search", () => ({ searchCodexEntries: vi.fn(async () => []) }));
vi.mock("./typeApi", () => ({ listCodexTypes: vi.fn(async () => []) }));
vi.mock("@/lib/a11y/announcer", () => ({ announce: vi.fn() }));
vi.mock("@/features/license/gate", async (load) => ({
  ...(await load<object>()),
  blockIfUnlicensed: () => false,
}));
vi.mock("./api", () => ({
  createCodexEntry: vi.fn(),
  updateCodexEntry: vi.fn(),
  deleteCodexEntry: vi.fn(),
  listCodexEntries: vi.fn(),
  listCodexMatchTargets: vi.fn(),
  getCodexEntry: vi.fn(),
}));

const store = useCodexStore.getState;
const history = useGlobalHistoryStore.getState;
const stacks = () => [history().past.length, history().future.length];
const receipt = {
  changeEventUid: "event",
  maintenanceTransactionId: "transaction",
  undoJournalId: "journal",
};
const hidden = { contextMode: "hidden" };
const visible = { contextMode: "always" };
const write = vi.fn();
const list = vi.fn();
const readback = vi.fn();
const response = vi.fn();
const dropped = vi.fn();
const conflict = vi.fn();
const targets = vi.fn();
const failure = new Error("保存失敗");
const absent = new Error("項目なし");
let id: string;
let db: Map<string, api.CodexEntry>;
const key = (project: string, entryId: string) => `${project}/${entryId}`;
const row = (entryId = id) => db.get(key("project", entryId))!;
const blocked = (phaseId: string | null = null, entryId = id) =>
  isInlineAiPhaseBodyBlocked({ kind: "codex", id: entryId, phaseId });

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function pause(mock = write, outcome = "成功") {
  const entered = gate();
  const hold = gate();
  mock.mockImplementationOnce(async () => {
    entered.open();
    await hold.wait;
    if (outcome === "競合") throw new CodexVersionConflictError(id);
    if (outcome === "失敗") throw failure;
    if (mock === phases) return [];
    return outcome !== "対象なし";
  });
  return { entered: entered.wait, open: hold.open };
}

function put(entry: api.CodexEntry) {
  db.set(key(entry.projectId, entry.id), entry);
  return attachWrittenVersion(
    { ...entry, __writeReceipt: receipt },
    entry.version,
  );
}

function show(entry = row()) {
  useCodexStore.setState({
    entries: [entry],
    completionTargets: [entry],
    selectedEntry: entry,
  });
}

function checkVersion(entry: api.CodexEntry, base?: number) {
  if (base !== undefined && entry.version !== base)
    throw new CodexVersionConflictError(entry.id);
}

beforeEach(() => {
  vi.clearAllMocks();
  publishCurrentProjectId("project");
  setCurrentWorkspaceIdentity({ path: "/a", openRevision: 1 });
  history().clear();
  store().resetForProject();
  vi.spyOn(toast, "info").mockReturnValue(1);
  vi.spyOn(toast, "error").mockReturnValue(1);
  vi.spyOn(useTrashBinStore.getState(), "enqueuePending").mockReturnValue(true);
  write.mockReset().mockResolvedValue(true);
  list.mockReset();
  readback.mockReset().mockResolvedValue(true);
  response.mockReset();
  vi.mocked(searchCodexEntries).mockReset();
  setHistoryDropHandler(dropped);
  setUndoConflictHandler(conflict);
  targets.mockReset();
  capture.mockReset().mockImplementation(async (_id, keys) => {
    await keys;
  });
  phases.mockReset().mockResolvedValue([]);
  id = crypto.randomUUID();
  db = new Map();
  const entry = {
    id,
    projectId: "project",
    name: "項目",
    type: "character",
    ...visible,
    parentId: null,
    summary: "概要",
    content: "{}",
    icon: null,
    aliases: null,
    excludedAliases: null,
    readings: null,
    tagsCache: null,
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    version: 1,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
  put(entry);
  show();
  usePhaseStore.setState({
    phasesByEntry: {
      [id]: [
        {
          id: "P",
          entryId: id,
          anchorNodeId: "P",
          label: "P",
          contextModeOverride: "always",
          contentOverride: "本文",
          summaryOverride: null,
          version: 1,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      ],
    },
  });
  const rows = (project: string) =>
    [...db.values()].filter((e) => e.projectId === project);
  vi.mocked(api.getCodexEntry).mockImplementation(async (project, entryId) =>
    db.get(key(project, entryId)),
  );
  vi.mocked(api.listCodexEntries).mockImplementation(async (project) => {
    const snapshot = rows(project);
    await list();
    return snapshot;
  });
  vi.mocked(api.listCodexMatchTargets).mockImplementation(async (project) => {
    const snapshot = rows(project);
    await targets();
    return snapshot;
  });
  vi.mocked(api.createCodexEntry).mockImplementation(async (data) =>
    put({ ...entry, ...data }),
  );
  vi.mocked(api.updateCodexEntry).mockImplementation(
    async (project, entryId, patch, opts) => {
      if (!(await write())) return undefined;
      const current = db.get(key(project, entryId));
      if (!current) return undefined;
      checkVersion(current, opts?.baseVersion);
      const mode = patch.contextMode;
      if (
        mode !== undefined &&
        !["always", "mentioned", "suppress", "hidden"].includes(mode)
      )
        throw new Error("設定値を確認してください");
      const fields = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      );
      const saved = put({
        ...current,
        ...fields,
        version: current.version + 1,
      });
      if (!(await readback()) && !(await readback()))
        throw new CodexEntryWriteUnverifiedError(
          entryId,
          saved.version,
          new Error("読込み失敗"),
        );
      await response();
      return saved;
    },
  );
  vi.mocked(api.deleteCodexEntry).mockImplementation(
    async (project, entryId, opts) => {
      const opened = db;
      await write();
      const current = opened.get(key(project, entryId));
      if (!current) {
        if (opts?.writeContext) throw absent;
        return undefined;
      }
      checkVersion(current, opts?.baseVersion);
      opened.delete(key(project, entryId));
      return {
        ...receipt,
        deletedEntry: current,
        deletedContextMode: current.contextMode,
        deletedReadings: current.readings,
      };
    },
  );
});

afterEach(() => {
  stopExternalWriteFeed();
  clearEntryUnverified(id);
  setHistoryDropHandler(null);
  setUndoConflictHandler(null);
  vi.restoreAllMocks();
  history().clear();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  expect(isEntryExclusionPending(id)).toBe(false);
});

const updates = ["非表示", "公開の取り消し", "非表示のやり直し"];
const reloads = ["削除", "削除のやり直し"];
const deletions = [...reloads, "作成の取り消し"];
const routes = [...updates, ...deletions];

async function prepare(route: string): Promise<() => Promise<unknown>> {
  switch (route) {
    case "公開の取り消し":
      put({ ...row(), ...hidden });
      show();
      await store().update(id, visible);
      return history().undo;
    case "非表示のやり直し":
      await store().update(id, hidden);
      await history().undo();
      return history().redo;
    case "削除":
      return () => store().remove(id);
    case "削除のやり直し":
      await store().remove(id);
      await history().undo();
      return history().redo;
    case "作成の取り消し": {
      const entry = await store().create({ type: "character", name: "新規" });
      const phase = usePhaseStore.getState().phasesByEntry[id][0];
      id = entry.id;
      usePhaseStore.setState({
        phasesByEntry: { [id]: [{ ...phase, entryId: id }] },
      });
      return history().undo;
    }
    case "null":
      return () => store().update(id, { contextMode: null as never });
    case "不明な値":
      return () => store().update(id, { contextMode: "unknown" });
    default:
      return () => store().update(id, hidden);
  }
}

it.each(
  routes.flatMap((route) => ["本体", "Phase"].map((view) => [route, view])),
)("保存の間は項目の本文を送れない（%s・%s）", async (route, view) => {
  const start = await prepare(route);
  const check = () => blocked(view === "本体" ? null : "P");
  expect(check()).toBe(false);
  const hold = pause();
  const done = start();
  await hold.entered;
  const during = check();
  hold.open();
  await done;
  expect([during, check()]).toEqual([true, true]);
});

it.each([...deletions, "削除失敗", "削除未確定", "作品切り替え"])(
  "時期の作成後の読み戻しが失敗しても、項目の削除確定後だけ比較を送れる（%s）",
  async (route) => {
    const committed = deletions.includes(route);
    const remove = await prepare(committed ? route : "削除");
    const phaseStore = usePhaseStore.getState();
    onTestFinished(phaseStore.resetForProject);
    vi.spyOn(phaseApi, "createPhase").mockRejectedValueOnce(
      new PhaseEntryWriteUnverifiedError("new", 1, failure),
    );
    await expect(
      phaseStore.createPhase({ entryId: id, label: "時期" }),
    ).rejects.toBeInstanceOf(PhaseEntryWriteUnverifiedError);
    expect(codexSettingsStamp()).toBeNull();

    if (route === "削除未確定") db.delete(key("project", id));
    const hold = pause(write, route === "削除失敗" ? "失敗" : "成功");
    const done = remove();
    await hold.entered;
    const pending = hasUnverifiedPhaseList([id]);
    if (route === "作品切り替え") switchScope("作品");
    hold.open();
    await done;
    expect(pending).toBe(true);
    const stamp = codexSettingsStamp();
    expect(shouldBlockCodexSend(stamp, codexSettingsStamp())).toBe(!committed);
  },
);

it.each([...deletions, "削除の Phase 読込み"])(
  "削除の準備を待つ間も本文を送れない（%s）",
  async (route) => {
    const phaseRead = route === "削除の Phase 読込み";
    const start = await prepare(phaseRead ? "削除" : route);
    vi.mocked(api.deleteCodexEntry).mockClear();
    const hold = pause(phaseRead ? phases : capture);
    const done = start();
    await hold.entered;
    const during = [
      blocked(),
      vi.mocked(api.deleteCodexEntry).mock.calls.length,
    ];
    hold.open();
    await done;
    expect(during).toEqual([true, 0]);
  },
);

it.each(routes)("応答から一覧の反映まで続けて止める（%s）", async (route) => {
  const start = await prepare(route);
  const hold = pause();
  list.mockClear();
  const reload = reloads.includes(route) ? pause(list) : undefined;
  let complete = false;
  const done = start().then(() => {
    complete = true;
  });
  await hold.entered;
  hold.open();
  const observations = [];
  do {
    await Promise.resolve();
    observations.push(blocked());
    if (reload && list.mock.calls.length > 0) reload.open();
  } while (!complete && observations.length < 100);
  await done;
  expect(complete).toBe(true);
  expect(observations).not.toContain(false);
});

it.each([
  ...["競合", "失敗"].flatMap((outcome) =>
    routes.map((route) => [outcome, route]),
  ),
  ...updates.map((route) => ["対象なし", route]),
  ["設定値の拒否", "null"],
  ["設定値の拒否", "不明な値"],
])("保存が%sで終わったら、元の設定で判定する（%s）", async (outcome, route) => {
  const start = await prepare(route);
  const undo = history().canUndo;
  const replay = undo || history().canRedo;
  const hold = pause(write, outcome);
  const done = start();
  await hold.entered;
  const during = blocked();
  hold.open();
  if (replay && outcome === "失敗") {
    await expect(done).rejects.toBe(failure);
  } else if (replay) await expect(done).resolves.toBeUndefined();
  else if (route === "削除") await expect(done).resolves.toBe(false);
  else await expect(done).resolves.toMatchObject({ persisted: false });
  expect(stacks()).toEqual(
    replay && outcome === "対象なし" ? [+!undo, +undo] : [0, 0],
  );
  expect([during, blocked()]).toEqual([true, false]);
});

it.each(["削除のやり直し", "作成の取り消し"])(
  "保存が行なしで終わったら、一覧に無い項目として判定する（%s）",
  async (route) => {
    const start = await prepare(route);
    db.clear();
    const hold = pause();
    const done = start();
    await hold.entered;
    const during = blocked();
    hold.open();
    await expect(done).rejects.toBe(absent);
    expect(store().completionTargets).toEqual([]);
    expect([during, blocked()]).toEqual([true, true]);
  },
);

it("対象なしで終わった後は、一覧に無い項目として判定する", async () => {
  db.clear();
  const hold = pause();
  const done = store().remove(id);
  await hold.entered;
  const during = blocked();
  hold.open();
  await done;
  expect(store().completionTargets).toEqual([]);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
  expect([during, blocked()]).toEqual([true, true]);
});

it.each(["先に開始", "後に開始", "削除と更新"])(
  "同じ項目への保存が重なったら、全部終わるまで止める（%s）",
  async (order) => {
    const first = order === "後に開始" ? 1 : 0;
    const holds = [0, 1].map((n) =>
      pause(write, n === first ? "競合" : "成功"),
    );
    const saves = [
      store().update(id, hidden),
      order === "削除と更新" ? store().remove(id) : store().update(id, hidden),
    ];
    await Promise.all(holds.map((h) => h.entered));
    holds[first].open();
    await saves[first];
    const during = blocked();
    holds[1 - first].open();
    await saves[1 - first];
    expect(during).toBe(true);
  },
);

it.each([
  "always",
  "mentioned",
  "suppress",
  "名前",
  "別名",
  "本文",
  "種別と概要",
])("公開への変更と、ほかの欄の保存では止めない（%s）", async (field) => {
  const hold = pause();
  const save = () => {
    switch (field) {
      case "本文":
        return store().updateText(id, { content: "本文" });
      case "種別と概要":
        return store().saveTypeAndSummary(
          id,
          { type: "item", summary: "設定" },
          row(),
        );
      case "名前":
        return store().update(id, { name: "名称" });
      case "別名":
        return store().update(id, { aliases: "[]" });
      default:
        return store().update(id, { contextMode: field });
    }
  };
  const done = save();
  await hold.entered;
  const during = blocked();
  hold.open();
  await done;
  expect([during, blocked()]).toEqual([false, false]);
});

it.each(["非表示", "削除"])(
  "保存の間に一覧を読み直しても止める（%s）",
  async (route) => {
    const start = await prepare(route);
    const hold = pause();
    const done = start();
    await hold.entered;
    await store().loadEntries();
    const during = [store().completionTargets[0].contextMode, blocked()];
    hold.open();
    await done;
    expect(during).toEqual(["always", true]);
  },
);

it.each(["非表示", "削除"])(
  "作品を切り替えても、保存が終わるまで止める（%s）",
  async (route) => {
    const start = await prepare(route);
    const hold = pause();
    const done = start();
    await hold.entered;
    store().resetForProject();
    show();
    const during = blocked();
    hold.open();
    await done;
    expect(during).toBe(true);
  },
);

it.each(
  ["相乗り", "検索", "失敗"].flatMap((reason) =>
    reloads.map((route) => [reason, route]),
  ),
)(
  "削除の後の読み直しが%sでも、一覧から外して判定する（%s）",
  async (reason, route) => {
    const start = await prepare(route);
    vi.clearAllMocks();
    const hold = pause(list, reason);
    const earlier = reason === "相乗り" ? store().loadEntries() : undefined;
    const load = vi.spyOn(store(), "loadEntries");
    const done = start();
    await hold.entered;
    if (earlier) await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    if (reason === "検索") await store().search("項目");
    hold.open();
    await Promise.all([earlier, done]);
    const reads = reason === "相乗り" ? 2 : 1;
    expect(api.listCodexEntries).toHaveBeenCalledTimes(reads);
    expect(api.listCodexMatchTargets).toHaveBeenCalledTimes(reads);
    expect(blocked()).toBe(true);
    if (reason === "相乗り") expect(store().entries).toEqual([]);
    expect(store().completionTargets).toEqual([]);
  },
);

it("削除と共有した一覧の再取得に失敗しても、両方の一覧から対象を外す", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  const joined = vi.spyOn(store(), "loadEntries");
  const removal = store().remove(id);
  await vi.waitFor(() => expect(joined).toHaveBeenCalledOnce());
  list.mockRejectedValueOnce(failure);
  hold.open();
  await Promise.all([load, removal]);
  expect(store().entries).toEqual([]);
  expect(store().completionTargets).toEqual([]);
});

function switchScope(change: string) {
  const entry = row();
  if (change === "作品") {
    publishCurrentProjectId("other");
    put({ ...entry, projectId: "other" });
  } else {
    setCurrentWorkspaceIdentity({ path: "/b", openRevision: 2 });
    db = new Map();
    put(entry);
  }
}

it.each(["作品", "作業場所"])(
  "%sが変わった後は、新しい一覧の項目を外さない",
  async (change) => {
    const hold = pause();
    const done = store().remove(id);
    await hold.entered;
    switchScope(change);
    hold.open();
    await done;
    expect(blocked()).toBe(false);
  },
);

it.each(["記録", "取り消し"])(
  "削除の記録と取り消しは、削除された行の設定を使う（%s）",
  async (route) => {
    const hold = pause(capture);
    const done = store().remove(id);
    await hold.entered;
    await store().update(id, hidden);
    hold.open();
    expect(await done).toBe(false);
    expect(captureCodexDeletion).not.toHaveBeenCalled();
    expect(row().contextMode).toBe("hidden");
    expect(await store().remove(id)).toBe(true);
    if (route === "記録") {
      expect(
        vi.mocked(captureCodexDeletion).mock.calls[0][0].entry.contextMode,
      ).toBe("hidden");
    } else {
      await history().undo();
      expect(vi.mocked(api.createCodexEntry).mock.calls[0][0].contextMode).toBe(
        "hidden",
      );
      expect(blocked()).toBe(true);
    }
  },
);

function capturedTrashItem() {
  const [data] = vi.mocked(useTrashBinStore.getState().enqueuePending).mock
    .calls[0];
  return {
    ...data,
    id: "trash",
    charCount: 2,
    isInteresting: true,
    deletedAt: "2026-01-01",
  };
}

it("一覧より版が進んだ行は削除せず、控えを作らない", async () => {
  put({ ...row(), ...hidden, version: 2 });
  expect(await store().remove(id)).toBe(false);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
  expect(useTrashBinStore.getState().enqueuePending).not.toHaveBeenCalled();
  expect(row()).toMatchObject({ ...hidden, version: 2 });
});

it("別の窓で非表示にした段階と付箋の控えを削除時の値から作る", async () => {
  const visiblePhase = usePhaseStore.getState().phasesByEntry[id][0];
  const deletedPhase = {
    ...visiblePhase,
    contextModeOverride: "hidden",
    version: 2,
    detailOverrides: [{ definitionId: "fact", value: "detail" }],
  };
  const note = {
    id: "note",
    projectId: "project",
    documentKey: { kind: "codex" as const, id, phaseId: "P" },
    body: "memo",
    paletteId: "paper",
    colorSlot: 0,
    inlineOffset: 0,
    blockOffset: 0,
    zIndex: 1,
    version: 2,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
  };
  phases.mockResolvedValueOnce([
    { kind: "codex", id, phaseId: visiblePhase.id },
  ]);
  vi.mocked(api.deleteCodexEntry).mockResolvedValueOnce({
    ...receipt,
    deletedEntry: row(),
    deletedPhases: [deletedPhase],
    deletedStickies: [note],
    deletedStickiesUnreadable: true,
  });
  await store().remove(id);
  expect(rememberDeleted).toHaveBeenCalledWith(id, [note], true);
  expect(capturedTrashItem().payload).toMatchObject({
    phases: [{ ...deletedPhase, stickies: [{ body: "memo" }] }],
    stickiesUnreadable: true,
  });
});

it("段階の控えを取得できない時は読み取り不可を記録する", async () => {
  vi.mocked(api.deleteCodexEntry).mockResolvedValueOnce(receipt);
  await store().remove(id);
  expect(capturedTrashItem().payload).toHaveProperty("phasesUnreadable", true);
  expect(capturedTrashItem().payload).not.toHaveProperty("phases");
});

it("削除の版が競合した時はゴミ箱と履歴をそのままにする", async () => {
  vi.mocked(api.deleteCodexEntry).mockRejectedValueOnce(
    new CodexVersionConflictError(id),
  );
  await store().remove(id);
  expect(captureCodexDeletion).not.toHaveBeenCalled();
  expect(stacks()).toEqual([0, 0]);
});

it.each(["取り消し", "ゴミ箱からの復元"])(
  "一覧が公開のままでも、削除した非表示の行を控えと%sに使う",
  async (route) => {
    const fields = {
      ...hidden,
      name: "霞",
      aliases: '["霞姫"]',
      excludedAliases: '["姫"]',
      readings: '{"霞":["かすみ"],"霞姫":["かすみひめ"]}',
      summary: "新しい概要",
      icon: "Moon",
      notes: "メモ",
      childrenBudget: "none",
      parentId: "parent",
    };
    const parent = { ...row(), id: fields.parentId };
    const type = "lore";
    const content = '{"type":"doc","content":[{"type":"paragraph"}]}';
    const undoOnly = { tagsCache: '["夜"]', sourceChatMessageId: "message" };
    put({ ...row(), ...fields, type, content, ...undoOnly, version: 1 });
    expect(store().entries[0]).toMatchObject({ ...visible, version: 1 });
    await store().remove(id);
    const item = capturedTrashItem();
    expect(item.payload).toMatchObject({
      ...fields,
      category: type,
      body: content,
    });
    expect(item.previewText).toBe(fields.name);
    expect(item.previewMeta).toMatchObject({ category: type });

    if (route === "取り消し") {
      await history().undo();
      expect(row()).toMatchObject({ ...fields, type, content, ...undoOnly });
      expect(blocked()).toBe(true);
    } else {
      vi.mocked(api.getCodexEntry).mockResolvedValueOnce(parent);
      const restored = await restoreCodexEntry(item, { projectId: "project" });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(db.get(key("project", restored.newId))).toMatchObject({
        ...fields,
        type,
        content,
      });
      await store().loadEntries();
      expect(blocked(null, restored.newId)).toBe(true);
    }
  },
);

it("削除した行と読みがない時は一覧の読みと受け取った非表示設定を使う", async () => {
  const readings = '{"項目":["こうもく"]}';
  show({ ...row(), readings });
  vi.mocked(api.deleteCodexEntry).mockResolvedValueOnce({
    ...receipt,
    deletedContextMode: "hidden",
  });
  await store().remove(id);
  expect(capturedTrashItem().payload).toMatchObject({ ...hidden, readings });
  await history().undo();
  expect(row()).toMatchObject({ ...hidden, readings });
});

it.each([
  '{"項目":["こうもく",42,"こうぼく"],"別名":["べつめい"]}',
  "{ broken",
  null,
])("ゴミ箱に削除時の読みを記録し、復元時に書く（%s）", async (readings) => {
  show({ ...row(), readings: '{"項目":["まえ"]}' });
  put({ ...row(), readings });
  await store().remove(id);
  const item = capturedTrashItem();
  expect(item.payload).toMatchObject({ readings });
  const restored = await restoreCodexEntry(item, { projectId: "project" });
  expect(restored.ok).toBe(true);
  if (!restored.ok) return;
  const created = db.get(key("project", restored.newId))!;
  expect(created.readings ?? null).toBe(readings);
});

it("ゴミ箱から復元した非表示の項目も本文を送れない", async () => {
  await store().update(id, hidden);
  await store().remove(id);
  const restored = await restoreCodexEntry(capturedTrashItem(), {
    projectId: "project",
  });
  expect(restored.ok).toBe(true);
  if (!restored.ok) return;
  await store().loadEntries();
  expect(store().completionTargets).toMatchObject([
    { ...hidden, id: restored.newId },
  ]);
  expect(blocked(null, restored.newId)).toBe(true);
});

it.each(["作品", "作業場所"])(
  "作業場所が変わった後は、削除を呼ばない（%s）",
  async (change) => {
    const original = db;
    const hold = pause(capture);
    const done = store().remove(id);
    await hold.entered;
    switchScope(change);
    hold.open();
    await done;
    expect(api.deleteCodexEntry).not.toHaveBeenCalled();
    expect(api.listCodexEntries).not.toHaveBeenCalled();
    expect(captureCodexDeletion).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(stacks()).toEqual([0, 0]);
    expect(blocked()).toBe(false);
    db = original;
    publishCurrentProjectId("project");
    setCurrentWorkspaceIdentity({ path: "/a", openRevision: 3 });
    await store().loadEntries();
    expect(store().entries[0].id).toBe(id);
  },
);

function failReadback() {
  readback.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
}

it("一覧の読込み中に非表示を保存すると、読み直した行で判定する", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  await store().update(id, hidden);
  expect(blocked()).toBe(true);
  hold.open();
  await load;
  expect(list).toHaveBeenCalledTimes(2);
  expect(store().entries).toMatchObject([hidden]);
  expectBlocked("entryBodyHidden");
});

it.each(["成功", "失敗"])(
  "保存の確認待ちになった項目を一覧で読み直し、結果を共有する（%s）",
  async (result) => {
    const hold = pause(list);
    const load = store().loadEntries();
    await hold.entered;
    const joined = store().loadEntries({ propagateError: true });
    failReadback();
    await store().update(id, hidden);
    expectBlocked("entryVisibilityUnavailable");
    if (result === "失敗") list.mockRejectedValueOnce(failure);
    hold.open();
    if (result === "失敗") await expect(joined).rejects.toBe(failure);
    else await joined;
    expectBlocked(
      result === "失敗" ? "entryVisibilityUnavailable" : "entryBodyHidden",
    );
    await load;
    expect(list).toHaveBeenCalledTimes(2);
    expect(isEntryUnverified(id)).toBe(result === "失敗");
  },
);

it.each(["成功", "失敗"])(
  "改名の応答より先に非表示を反映した場合は一覧で確認する（保存時の読込み%s）",
  async (result) => {
    const hold = pause(response);
    const rename = store().update(id, { name: "名称" });
    await hold.entered;
    expect(row().name).toBe("名称");
    if (result === "失敗") failReadback();
    await store().update(id, hidden, { seen: row() });
    const { entries, selectedEntry, completionTargets } = store();
    expect(isEntryUnverified(id)).toBe(result === "失敗");
    list.mockRejectedValueOnce(failure);
    hold.open();
    expect(await rename).toEqual({ persisted: true, version: 2 });
    await vi.waitFor(() => expect(store().isLoading).toBe(false));
    expectBlocked(
      result === "失敗" ? "entryVisibilityUnavailable" : "entryBodyHidden",
    );
    expect(isEntryUnverified(id)).toBe(true);
    expect(store().entries).toBe(entries);
    expect(store().selectedEntry).toBe(selectedEntry);
    expect(store().completionTargets).toBe(completionTargets);
    expect(list).toHaveBeenCalledOnce();
  },
);

it("改名の応答後、一覧の読込み開始から確認まで本文を送れない", async () => {
  const hold = pause(response);
  const rename = store().update(id, { name: "名称" });
  await hold.entered;
  failReadback();
  await store().update(id, hidden, { seen: row() });
  const reload = gate();
  const atStart: boolean[] = [];
  list.mockImplementationOnce(() => {
    atStart.push(isEntryUnverified(id));
    return reload.wait;
  });
  hold.open();
  await rename;
  expect(atStart).toEqual([true]);
  expect(store().isLoading).toBe(true);
  expectBlocked("entryVisibilityUnavailable");
  reload.open();
  await store().ensureEntriesLoaded();
  expectBlocked("entryBodyHidden");
});

it("保存の応答を待つ間に一覧が確定したら、確認待ちにしてから読み直す", async () => {
  const hold = pause(response);
  const rename = store().update(id, { name: "名称" });
  await hold.entered;
  put({ ...row(), ...hidden });
  await store().loadEntries();
  const atStart: boolean[] = [];
  list.mockImplementationOnce(() => {
    atStart.push(isEntryUnverified(id));
  });
  hold.open();
  await rename;
  expect(atStart).toEqual([true]);
  await vi.waitFor(() => expect(store().isLoading).toBe(false));
  expectBlocked("entryBodyHidden");
});

it.each(["一覧", "検索対象外"])(
  "中央の題の改名応答に先行して一覧を反映したら、再取得した名前と版を詳細に示す（%s）",
  async (view) => {
    const before = row();
    const hold = pause(response);
    const rename = store().update(id, { name: "新名称" }, { baseVersion: 1 });
    await hold.entered;
    await store().loadEntries();
    if (view === "検索対象外") await store().search("別の項目");
    expect(store().selectedEntry).toBe(before);
    const reload = pause(targets);
    hold.open();
    await rename;
    await reload.entered;
    reload.open();
    await store().ensureEntriesLoaded();
    expect(store().selectedEntry).toMatchObject({
      id,
      name: "新名称",
      version: 2,
    });
    expect(api.getCodexEntry).toHaveBeenCalledTimes(view === "一覧" ? 0 : 1);
    if (view === "検索対象外") expect(store().entries).toEqual([]);
  },
);

async function prepareRenameRefresh() {
  const hold = pause(response);
  const rename = store().update(id, { name: "新名称" });
  await hold.entered;
  await store().loadEntries();
  expect(store().selectedEntry?.name).toBe("項目");
  list.mockClear();
  return async () => {
    hold.open();
    await rename;
  };
}

it("通知の一覧と照合行は選択行の確認より先に反映し、読めない行だけ保存と送信を断る", async () => {
  await processExternalEventsForTest([], "project");
  const other = put({ ...row(), id: crypto.randomUUID(), name: "別の項目" });
  const release = await prepareRenameRefresh();
  await store().search(other.name);
  const detail = gate();
  const started = gate();
  vi.mocked(api.getCodexEntry).mockImplementationOnce(async () => {
    started.open();
    await detail.wait;
    throw failure;
  });
  const stale = store().selectedEntry;
  const reload = pause(targets);
  await release();
  await reload.entered;
  const initial = store().ensureEntriesLoaded();
  const excluded = put({ ...other, ...hidden });
  vi.mocked(searchCodexEntries).mockResolvedValue([excluded]);
  const poll = pollExternalWritesForTest();
  await started.wait;
  expect.soft(store().entries).toEqual([excluded]);
  expect.soft(blocked(null, other.id)).toBe(true);
  expect.soft(blocked()).toBe(true);
  detail.open();
  await poll;
  expect.soft(getExternalWriteCursorForTest()).toBe(1);
  expect.soft(blocked(null, other.id)).toBe(true);
  expect.soft(isEntryUnverified(id)).toBe(true);
  expect.soft(blocked()).toBe(true);
  const baseVersion = row().version;
  expect
    .soft(await store().update(id, { name: stale!.name }, { baseVersion }))
    .toEqual({ persisted: false });
  expect
    .soft(await store().updateText(id, { notes: "編集" }, { baseVersion }))
    .toEqual({ persisted: false });
  expect
    .soft(await store().saveTypeAndSummary(id, { summary: "編集" }, row()))
    .toEqual({ status: "failed" });
  expect.soft(write).toHaveBeenCalledOnce();
  expect.soft(row().name).toBe("新名称");
  expect(await store().update(other.id, { name: "別名" })).toMatchObject({
    persisted: true,
  });
  reload.open();
  await initial;
  expect(store().selectedEntry).toEqual(row());
  expect(isEntryUnverified(id)).toBe(false);
  expect(
    await store().update(id, { name: "確認後" }, { baseVersion }),
  ).toMatchObject({ persisted: true });
});

it.each(["検索", "空の検索", "絞り込み"])(
  "一覧の読込みに失敗した後は%sの反映時に選択行も差し替える",
  async (view) => {
    const release = await prepareRenameRefresh();
    list.mockRejectedValueOnce(failure);
    await release();
    await store().ensureEntriesLoaded();
    expect(store().selectedEntry?.name).toBe("項目");
    vi.mocked(searchCodexEntries).mockResolvedValueOnce([row()]);
    if (view === "絞り込み") await store().setFilterType("character");
    else await store().search(view === "検索" ? "新名称" : "");
    expect(store().entries).toEqual([row()]);
    expect(store().selectedEntry).toEqual(row());
    expect(api.getCodexEntry).not.toHaveBeenCalled();
    expect(isEntryUnverified(id)).toBe(true);
    put({ ...row(), name: "別名" });
    await store().loadEntries();
    expect(store().selectedEntry?.name).toBe("新名称");
    expect(isEntryUnverified(id)).toBe(false);
  },
);

it.each(["検索", "絞り込み"])(
  "%sの一覧外の選択行は確認まで保存と送信を断り、次の読込みで差し替える",
  async (view) => {
    const release = await prepareRenameRefresh();
    list.mockRejectedValueOnce(failure);
    await release();
    await store().ensureEntriesLoaded();
    vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
    vi.mocked(api.listCodexEntries).mockResolvedValueOnce([]);
    if (view === "検索") await store().search("別の項目");
    else await store().setFilterType("location");
    expect(store().entries).toEqual([]);
    expect(api.getCodexEntry).toHaveBeenCalledWith("project", id);
    expect(toast.error).toHaveBeenCalledOnce();
    expect(blocked()).toBe(true);
    expect(
      await store().update(id, { name: "項目" }, { baseVersion: 2 }),
    ).toEqual({ persisted: false });
    expect(row().name).toBe("新名称");
    await store().search("別の項目");
    expect(store().selectedEntry).toEqual(row());
    expect(isEntryUnverified(id)).toBe(true);
    expect(
      await store().updateText(id, { notes: "確認後" }, { baseVersion: 2 }),
    ).toMatchObject({ persisted: true });
  },
);

it("未選択で照合した項目も、選択後に一覧外で詳細が読めなければ確認待ちにする", async () => {
  const release = await prepareRenameRefresh();
  const selected = store().selectedEntry;
  store().setSelectedEntry(null);
  await release();
  await store().ensureEntriesLoaded();
  expect(isEntryUnverified(id)).toBe(false);
  store().setSelectedEntry(selected);
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await store().search("別の項目");
  expect(api.getCodexEntry).toHaveBeenCalledOnce();
  expect(isEntryUnverified(id)).toBe(true);
  expect(blocked()).toBe(true);
  expect(await store().registerRubyReading(id, row().name, "よみ")).toBe(false);
  expect(write).toHaveBeenCalledOnce();
  await store().loadEntries();
  expect(store().selectedEntry).toEqual(row());
  expect(blocked()).toBe(false);
});

it("一覧と照合行の公開設定が異なる選択行は一致するまで送らない", async () => {
  const release = await prepareRenameRefresh();
  const visibleTarget = row();
  put({ ...row(), ...hidden, version: 3 });
  vi.mocked(api.listCodexMatchTargets).mockResolvedValueOnce([visibleTarget]);
  await release();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toEqual(row());
  expectBlocked("entryBodyHidden");
});

it("非表示の照合行は一覧外の詳細が公開でも維持し、次の一致で確認を終える", async () => {
  const release = await prepareRenameRefresh();
  vi.mocked(api.listCodexEntries).mockResolvedValueOnce([]);
  vi.mocked(api.listCodexMatchTargets).mockResolvedValueOnce([
    { ...row(), ...hidden },
  ]);
  await release();
  await store().ensureEntriesLoaded();
  expectBlocked("entryBodyHidden");
  expect(isEntryUnverified(id)).toBe(true);
  expect(vi.mocked(api.getCodexEntry).mock.calls.length).toBeLessThanOrEqual(3);
  await store().loadEntries();
  expect(blocked()).toBe(false);
});

it("検索が三回尽きた後の詳細より後に始めた絞り込みの行を採用する", async () => {
  const release = await prepareRenameRefresh();
  list.mockRejectedValueOnce(failure);
  await release();
  await store().ensureEntriesLoaded();
  const stale = row();
  const started = gate();
  const detail = gate();
  vi.mocked(api.getCodexEntry).mockImplementationOnce(async () => {
    started.open();
    await detail.wait;
    return stale;
  });
  saveDuringThreeReads();
  vi.mocked(searchCodexEntries).mockImplementation(async () => {
    await list();
    return [];
  });
  const search = store().search("別の項目");
  await started.wait;
  put({ ...row(), name: "最新", version: 3 });
  const hold = pause(list);
  const filter = store().setFilterType("character");
  await hold.entered;
  detail.open();
  await search;
  expect.soft(store().selectedEntry?.name).toBe("項目");
  hold.open();
  await filter;
  expect(store().selectedEntry).toEqual(row());
});

it("詳細を読めなかった行は別の項目を選んだ後も一覧と照合行が揃えば送信と保存ができる", async () => {
  const other = put({ ...row(), id: crypto.randomUUID(), name: "別の項目" });
  const release = await prepareRenameRefresh();
  vi.mocked(api.listCodexEntries).mockResolvedValueOnce([other]);
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await release();
  await store().ensureEntriesLoaded();
  expect(blocked()).toBe(true);
  store().setSelectedEntry(other);
  vi.mocked(api.listCodexEntries).mockResolvedValueOnce([other]);
  await store().loadEntries();
  expect(blocked()).toBe(true);
  vi.mocked(api.listCodexMatchTargets).mockResolvedValueOnce([other]);
  await store().loadEntries();
  expect(isEntryUnverified(id)).toBe(true);
  vi.mocked(api.listCodexEntries).mockResolvedValueOnce([
    other,
    { ...row(), ...hidden },
  ]);
  await store().loadEntries();
  expect(blocked()).toBe(true);
  expect(await store().update(id, { name: "確認前" })).toEqual({
    persisted: false,
  });
  await store().loadEntries();
  expect(store().selectedEntry).toEqual(other);
  expect.soft(blocked()).toBe(false);
  expect(await store().update(id, { name: "確認後" })).toMatchObject({
    persisted: true,
  });
});

it("選択行と通知の読込みに続けて失敗しても、反映まで一度だけ知らせる", async () => {
  await processExternalEventsForTest([], "project");
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await release();
  await store().ensureEntriesLoaded();
  expect(toast.error).toHaveBeenCalledOnce();
  list.mockRejectedValueOnce(failure);
  await pollExternalWritesForTest();
  expect(getExternalWriteCursorForTest()).toBe(0);
  expect(toast.error).toHaveBeenCalledOnce();
  await pollExternalWritesForTest();
  list.mockRejectedValueOnce(failure);
  await pollExternalWritesForTest();
  expect(toast.error).toHaveBeenCalledTimes(2);
});

it("改名の応答と通知の読込みが重なったら、通知の反映時に選択行を更新する", async () => {
  await processExternalEventsForTest([], "project");
  const release = await prepareRenameRefresh();
  vi.useFakeTimers();
  try {
    list.mockImplementation(() => new Promise((done) => setTimeout(done, 100)));
    await release();
    await vi.advanceTimersByTimeAsync(30);
    const poll = pollExternalWritesForTest();
    await vi.advanceTimersByTimeAsync(270);
    expect(list).toHaveBeenCalledTimes(6);
    expect(isEntryUnverified(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(30);
    await poll;
    expect(getExternalWriteCursorForTest()).toBe(1);
    expect(isEntryUnverified(id)).toBe(false);
    expect(store().selectedEntry).toEqual(row());
  } finally {
    vi.useRealTimers();
  }
});

function saveDuringThreeReads() {
  const other = put({ ...row(), id: crypto.randomUUID() });
  for (let i = 1; i <= 3; i++) {
    list.mockImplementationOnce(() =>
      store().update(other.id, { name: `名称${i}` }, { seen: row(other.id) }),
    );
  }
}

it("改名後の各読込みと保存が重なったら、次の通常の一覧で選択行を一度更新する", async () => {
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  await release();
  await store().ensureEntriesLoaded();
  expect(list).toHaveBeenCalledTimes(3);
  expect(isEntryUnverified(id)).toBe(true);
  await store().loadEntries();
  expect(isEntryUnverified(id)).toBe(false);
  const confirmed = row();
  expect(store().selectedEntry).toEqual(confirmed);
  put({ ...confirmed, name: "別の名称" });
  await store().loadEntries();
  expect(store().selectedEntry).toEqual(confirmed);
});

it("作品の初期化後は同じ ID の選択行を通常の一覧で維持する", async () => {
  const release = await prepareRenameRefresh();
  const hold = pause(list);
  await release();
  await hold.entered;
  const pending = store().ensureEntriesLoaded();
  store().resetForProject();
  hold.open();
  await pending;
  const selected = row();
  show(selected);
  put({ ...selected, name: "別の名称" });
  await store().loadEntries();
  expect(store().selectedEntry).toBe(selected);
});

it("検索対象外の詳細を読んでいる間に選択が変わったら、その選択を維持する", async () => {
  const hold = pause(response);
  const rename = store().update(id, { name: "新名称" }, { baseVersion: 1 });
  await hold.entered;
  await store().loadEntries();
  await store().search("別の項目");
  const detail = gate();
  vi.mocked(api.getCodexEntry).mockImplementationOnce(async () => {
    await detail.wait;
    return row();
  });
  hold.open();
  await rename;
  await vi.waitFor(() => expect(api.getCodexEntry).toHaveBeenCalledOnce());
  store().setSelectedEntry(null);
  detail.open();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toBeNull();
});

it.each(["undo", "redo", "updateText"] as const)(
  "%s の応答より先に非表示を反映したら、確認待ちにして一覧を読む",
  async (route) => {
    if (route !== "updateText") await store().update(id, { name: "名称" });
    if (route === "redo") await history().undo();
    const hold = pause(response);
    const save =
      route === "updateText"
        ? store().updateText(id, { content: "本文" })
        : history()[route]();
    await hold.entered;
    await store().update(id, hidden, { seen: row() });
    const { entries, selectedEntry } = store();
    const reload = pause(list);
    hold.open();
    await save;
    expect(list).toHaveBeenCalledOnce();
    expect(isEntryUnverified(id)).toBe(true);
    expect(store().entries).toBe(entries);
    expect(store().selectedEntry).toBe(selectedEntry);
    expectBlocked("entryBodyHidden");
    reload.open();
    await store().ensureEntriesLoaded();
    expect(isEntryUnverified(id)).toBe(false);
    expectBlocked("entryBodyHidden");
  },
);

it("一覧の読込み中に削除が確定すると、一覧と照合行は空になる", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  const removal = store().remove(id);
  await vi.waitFor(() => expect(db.size).toBe(0));
  hold.open();
  await Promise.all([load, removal]);
  expect(store().entries).toEqual([]);
  expect(store().completionTargets).toEqual([]);
  expect(blocked()).toBe(true);
});

it("afterWrite は進行中の一覧とは別に確定後の行を読む", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  put({ ...row(), ...hidden });
  const next = store().loadEntries({ afterWrite: () => true });
  expect(list).toHaveBeenCalledTimes(2);
  await next;
  hold.open();
  await load;
  expect(store().entries).toMatchObject([hidden]);
  expectBlocked("entryBodyHidden");
});

it("通知の読込みに続けて失敗したら、成功まで一度だけ知らせる", async () => {
  await processExternalEventsForTest([], "project");
  list.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
  await pollExternalWritesForTest();
  await pollExternalWritesForTest();
  expect(getExternalWriteCursorForTest()).toBe(0);
  expect(toast.error).toHaveBeenCalledTimes(1);
  await pollExternalWritesForTest();
  expect(getExternalWriteCursorForTest()).toBe(1);
  list.mockRejectedValueOnce(failure);
  await pollExternalWritesForTest();
  expect(toast.error).toHaveBeenCalledTimes(2);
});

it("確定後の一覧と三回の保存が重なっても、文書に通知し索引と IME を更新する", async () => {
  saveDuringThreeReads();
  await projectCodexWrite(
    "update_codex_entry",
    "project",
    id,
    "journal",
    true,
    () => true,
  );
  expect(list).toHaveBeenCalledTimes(3);
  expect(notifySameRendererDocumentWrite).toHaveBeenCalledWith(
    { kind: "codex", id, phaseId: null },
    expect.objectContaining({ entityId: id }),
  );
  expect(scheduleCodexIndex).toHaveBeenCalledWith(id);
  expect(scheduleImeExportRefresh).toHaveBeenCalledWith("project");
});

it("非表示の通知と三回の保存が重なると、次の巡回で同じ位置から反映する", async () => {
  await processExternalEventsForTest([], "project");
  put({ ...row(), ...hidden });
  saveDuringThreeReads();
  await pollExternalWritesForTest();
  expect(list).toHaveBeenCalledTimes(3);
  expect(getExternalWriteCursorForTest()).toBe(0);
  expect(store().isLoading).toBe(false);
  expect(toast.error).not.toHaveBeenCalled();
  await pollExternalWritesForTest();
  expect(getExternalWriteCursorForTest()).toBe(1);
  expectBlocked("entryBodyHidden");
});

it("通知の三回の読込みに相乗りした通常の一覧は、保存が重なっても正常に終了する", async () => {
  await processExternalEventsForTest([], "project");
  saveDuringThreeReads();
  const hold = pause(targets);
  const poll = pollExternalWritesForTest();
  await hold.entered;
  const joined = store().loadEntries({ propagateError: true });
  hold.open();
  await Promise.all([poll, joined]);
  expect(list).toHaveBeenCalledTimes(3);
  expect(getExternalWriteCursorForTest()).toBe(0);
});

it.each(["検索", "絞り込み"])(
  "非表示の通知の読込み中に%sを始めると、新しい条件で読み直してから位置を進める",
  async (view) => {
    await processExternalEventsForTest([], "project");
    put({ ...row(), ...hidden });
    const hold = pause(list);
    const poll = pollExternalWritesForTest();
    await hold.entered;
    if (view === "検索") await store().search("別の項目");
    else await store().setFilterType("character");
    hold.open();
    await poll;
    expect(getExternalWriteCursorForTest()).toBe(1);
    expectBlocked("entryBodyHidden");
    expect(targets).toHaveBeenCalledTimes(2);
    if (view === "検索") {
      expect(searchCodexEntries).toHaveBeenCalledTimes(2);
      expect(store().entries).toEqual([]);
    } else {
      expect(api.listCodexEntries).toHaveBeenLastCalledWith(
        "project",
        "character",
      );
    }
  },
);

it("検索と保存が交互に重なる通知の読込みも三回までとする", async () => {
  await processExternalEventsForTest([], "project");
  put({ ...row(), ...hidden });
  const other = put({ ...row(), id: crypto.randomUUID() });
  targets
    .mockImplementationOnce(() => store().search("最初"))
    .mockImplementationOnce(() =>
      store().update(other.id, { name: "名称" }, { seen: other }),
    )
    .mockImplementationOnce(() => store().search("次"));
  await pollExternalWritesForTest();
  expect(targets).toHaveBeenCalledTimes(3);
  expect(getExternalWriteCursorForTest()).toBe(0);
  expect(store().isLoading).toBe(false);
  expect(toast.error).not.toHaveBeenCalled();
});

it.each(["作品の初期化", "通知の終了"])(
  "%s の後は確定後の読込みを終了する",
  async (reason) => {
    const hold = pause(list);
    let active = true;
    const load = store().loadEntries({
      afterWrite: () => active,
      propagateError: true,
    });
    await hold.entered;
    if (reason === "作品の初期化") store().resetForProject();
    else active = false;
    hold.open();
    await load;
    expect(list).toHaveBeenCalledOnce();
    expect(store().isLoading).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it("保存と重ならない一覧は一度で全行を反映し、確認を終える", async () => {
  failReadback();
  await store().update(id, hidden);
  expect(isEntryUnverified(id)).toBe(true);
  put({ ...row(), ...visible, name: "新名称" });
  put({ ...row(), id: crypto.randomUUID() });
  await store().loadEntries();
  expect(list).toHaveBeenCalledOnce();
  expect(targets).toHaveBeenCalledOnce();
  expect(store().entries).toEqual([...db.values()]);
  expect(store().completionTargets).toEqual([...db.values()]);
  expect(isEntryUnverified(id)).toBe(false);
  expect(blocked()).toBe(false);
});

it("一覧の読込み中に作成した項目を一覧と照合行に含める", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  const created = await store().create({ type: "character", name: "新規" });
  hold.open();
  await load;
  expect(store().entries.map((e) => e.id)).toContain(created.id);
  expect(store().completionTargets.map((e) => e.id)).toContain(created.id);
});

it("各読込み中に保存が確定したら、三回で一覧を終了し確認待ちを維持する", async () => {
  list.mockImplementation(async () => {
    if (list.mock.calls.length > 3) return;
    failReadback();
    await store().update(id, hidden);
  });
  await store().loadEntries();
  expect(list).toHaveBeenCalledTimes(3);
  expect(targets).toHaveBeenCalledTimes(3);
  expect(store().isLoading).toBe(false);
  expect(store().entries).toEqual([row()]);
  expect(isEntryUnverified(id)).toBe(true);
  expectBlocked("entryVisibilityUnavailable");
});

it.each(["検索", "空の検索", "絞り込み"])(
  "%sの間に保存が確定したら、同じ条件で読み直す",
  async (route) => {
    const hold = pause(list);
    if (route === "検索") {
      vi.mocked(searchCodexEntries).mockImplementation(async () => {
        const snapshot = row();
        await list();
        return [snapshot];
      });
    }
    const load =
      route === "絞り込み"
        ? store().setFilterType("character")
        : store().search(route === "検索" ? "項目" : "");
    await hold.entered;
    await store().update(id, hidden);
    hold.open();
    await load;
    const calls = vi.mocked(
      route === "検索" ? searchCodexEntries : api.listCodexEntries,
    ).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect(store().entries).toEqual([row()]);
  },
);

function expectBlocked(reason: string, phaseId: string | null = null) {
  expect(blocked(phaseId)).toBe(true);
  expect(toast.info).toHaveBeenLastCalledWith(expect.anything(), {
    id: `inlineAi.${reason}`,
  });
}

it("確定後の読み直しに失敗した時は、保存を成功として返し、知らせを出さず、本文の送信を止める", async () => {
  failReadback();
  const outcome = await store().update(
    id,
    { ...hidden, name: undefined },
    { baseVersion: 1 },
  );
  expect.soft(outcome).toEqual({ persisted: true, version: 2 });
  expect.soft(toast.error).not.toHaveBeenCalled();
  expect.soft(store().completionTargets[0].contextMode).toBeNull();
  expect.soft(store().entries[0]).toEqual(row());
  expect.soft(store().selectedEntry).toEqual(row());
  expect.soft(isEntryUnverified(id)).toBe(true);
  expect(stacks()).toEqual([0, 0]);
  expectBlocked("entryVisibilityUnavailable");
  expectBlocked("entryVisibilityUnavailable", "P");
});

it.each(["取り消し", "やり直し"])(
  "確定後の読み直しに失敗した履歴の段は、その段だけを履歴から外し、完了として扱わず、版の無い再生を作らない（%s）",
  async (direction) => {
    const prior = {
      kind: "codex",
      label: "別の項目",
      undo: vi.fn(),
      redo: vi.fn(),
    } as const;
    history().push(prior);
    const undo = direction === "取り消し";
    const start = await prepare(undo ? "公開の取り消し" : "非表示のやり直し");
    expect(stacks()).toEqual(undo ? [2, 0] : [1, 1]);
    failReadback();
    await expect(start()).resolves.toBeUndefined();
    expect(stacks()).toEqual([1, 0]);
    expect(history().past[0]).toBe(prior);
    expect(dropped).not.toHaveBeenCalled();
    expect(conflict).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(store().entries[0]).toMatchObject({
      ...hidden,
      version: row().version,
    });
    expect(store().completionTargets[0].contextMode).toBeNull();
    expect(isEntryUnverified(id)).toBe(true);
    expectBlocked("entryVisibilityUnavailable");
  },
);

it.each(["隠す", "公開"])(
  "次の一覧の読込みが成功すると、保存された設定で判定する（%s）",
  async (mode) => {
    failReadback();
    await store().update(id, hidden);
    if (mode === "公開") put({ ...row(), ...visible });
    await store().loadEntries();
    expect(api.listCodexEntries).toHaveBeenCalledOnce();
    expect(api.listCodexMatchTargets).toHaveBeenCalledOnce();
    expect(isEntryUnverified(id)).toBe(false);
    if (mode === "公開") expect(blocked()).toBe(false);
    else expectBlocked("entryBodyHidden");
  },
);

it("設定を運ばない更新でも、読み直しが失敗したら送信を止める（確かめられない → 止める）", async () => {
  failReadback();
  await store().update(id, { name: "名称" });
  expectBlocked("entryVisibilityUnavailable");
  expect(isEntryUnverified(id)).toBe(true);
});

it.each(["隠す", "公開"])(
  "項目を選び直すと一覧を読み直し、読めた時の設定で判定する。読めない間は止まったまま（%s）",
  async (mode) => {
    failReadback();
    await store().update(id, hidden);
    if (mode === "公開") put({ ...row(), ...visible });
    list.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    for (let attempt = 1; attempt <= 3; attempt++) {
      store().setSelectedEntry(null);
      expect(api.listCodexEntries).toHaveBeenCalledTimes(attempt - 1);
      store().setSelectedEntry(store().entries[0]);
      expect(api.listCodexEntries).toHaveBeenCalledTimes(attempt);
      await vi.waitFor(() => expect(store().isLoading).toBe(false));
      if (attempt < 3) {
        expect(toast.error).toHaveBeenCalledTimes(attempt);
        expect(toast.error).toHaveBeenLastCalledWith(
          i18next.t("codex.store.loadFailed"),
        );
        expectBlocked("entryVisibilityUnavailable");
      }
    }
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(isEntryUnverified(id)).toBe(false);
    if (mode === "公開") expect(blocked()).toBe(false);
    else expectBlocked("entryBodyHidden");
  },
);

it.each(["隠す", "公開"])(
  "保存し直して読み直しが成功すると、その時の設定で判定し、確かめられない印が外れる（%s）",
  async (mode) => {
    failReadback();
    const result = await store().update(id, hidden, { baseVersion: 1 });
    if (mode === "隠す") expect(isEntryUnverified(id)).toBe(true);
    await store().update(id, mode === "公開" ? visible : hidden, {
      baseVersion: result.persisted ? result.version : 1,
    });
    expect(isEntryUnverified(id)).toBe(false);
    if (mode === "公開") expect(blocked()).toBe(false);
    else expectBlocked("entryBodyHidden");
  },
);

it("確かめられない印の付いた間は、店の行が公開に変わっても止まる", async () => {
  failReadback();
  await store().update(id, hidden);
  useCodexStore.setState({ completionTargets: [{ ...row(), ...visible }] });
  expectBlocked("entryVisibilityUnavailable");
});

it("1 版より古い行は、版も中身も変えず、印で送信を止める", async () => {
  const previous = row();
  put({ ...previous, version: 2 });
  failReadback();
  await store().update(id, hidden, { baseVersion: 2 });
  expect(store().entries[0]).toBe(previous);
  expect(store().selectedEntry).toBe(previous);
  expect(isEntryUnverified(id)).toBe(true);
  expectBlocked("entryVisibilityUnavailable");
});

it("読み直しの失敗の後の改名を取り消すと、確定済みの値（B名）を取り消し先にし、画面も同じ値を示す", async () => {
  function check(name: string, version: number, past: number, future: number) {
    for (const current of [row(), store().entries[0], store().selectedEntry])
      expect.soft(current).toMatchObject({ name, version });
    expect.soft(stacks()).toEqual([past, future]);
  }
  await store().update(id, { name: "A名" });
  check("A名", 2, 1, 0);
  failReadback();
  const result = await store().update(id, { name: "B名" });
  expect.soft(result.persisted).toBe(true);
  check("B名", 3, 1, 0);
  await store().update(id, { name: "C名" });
  check("C名", 4, 2, 0);
  await history().undo();
  check("B名", 5, 1, 1);
  await history().redo();
  check("C名", 6, 2, 0);
});

it("同じ項目の前の段は、版が合わなければ既存の版の競合で止まり、古い値を書かない。別の項目の段は、そのまま使える", async () => {
  const other = put({ ...row(), id: crypto.randomUUID() });
  await store().loadEntries();
  await store().update(id, { name: "A名" });
  await store().update(id, { name: "B名" });
  failReadback();
  await history().undo();
  expect(stacks()).toEqual([1, 0]);
  expect(row()).toMatchObject({ name: "A名", version: 4 });
  await store().update(other.id, { name: "別の名前" });
  expect(db.get(key("project", other.id))?.name).toBe("別の名前");
  await history().undo();
  expect(db.get(key("project", other.id))).toMatchObject({
    name: other.name,
    version: 3,
  });
  expect(stacks()).toEqual([1, 1]);
  await history().undo();
  expect(vi.mocked(api.updateCodexEntry).mock.lastCall?.[3]?.baseVersion).toBe(
    2,
  );
  expect(conflict).toHaveBeenCalledOnce();
  expect(dropped).toHaveBeenCalledOnce();
  expect(stacks()).toEqual([0, 1]);
  expect(row()).toMatchObject({ name: "A名", version: 4 });
});

it("型以外の例外では履歴を全部外し、例外を外へ出す", async () => {
  const command = {
    kind: "codex",
    label: "項目",
    undo: async () => {},
    redo: async () => {},
  } as const;
  history().push(command);
  history().push({
    ...command,
    undo: async () => {
      throw failure;
    },
  });
  history().push(command);
  await history().undo();
  expect(stacks()).toEqual([2, 1]);
  await expect(history().undo()).rejects.toBe(failure);
  expect(stacks()).toEqual([0, 0]);
});

it("同じ印を 2 回外しても、同じ項目のほかの印は残る", () => {
  const first = beginEntryExclusion(id);
  const second = beginEntryExclusion(id);
  try {
    first();
    first();
    expect(isEntryExclusionPending(id)).toBe(true);
  } finally {
    second();
  }
});

it.each(["非表示", "削除"])(
  "一覧に無い項目の保存の間も印がある（%s）",
  async (route) => {
    const seen = row();
    useCodexStore.setState({ entries: [], selectedEntry: null });
    const hold = pause();
    const done =
      route === "削除"
        ? store().remove(id, seen)
        : store().update(id, hidden, { seen });
    const pending = isEntryExclusionPending(id);
    await hold.entered;
    const during = blocked();
    hold.open();
    await done;
    expect([pending, during]).toEqual([true, true]);
  },
);

it("一覧の読込みを止めたまま非表示の保存が確定し、読み直しが失敗した後、項目を選び直して古い読込みを開けても、送信の判定は止まったまま", async () => {
  const hold = pause(list);
  const stale = store().loadEntries();
  await hold.entered;
  failReadback();
  expect(await store().update(id, hidden)).toEqual({
    persisted: true,
    version: 2,
  });
  expectBlocked("entryVisibilityUnavailable");
  store().setSelectedEntry(null);
  store().setSelectedEntry(store().entries[0]);
  hold.open();
  await stale;
  expect(blocked()).toBe(true);
  await vi.waitFor(() => expect(store().isLoading).toBe(false));
  expectBlocked("entryBodyHidden");
});

it("改名の応答と通知の読込みが重なり、一覧の読込みが三回尽きた時点で、選択行を新しい行に置き換える", async () => {
  await processExternalEventsForTest([], "project");
  const release = await prepareRenameRefresh();
  vi.useFakeTimers();
  try {
    list.mockImplementation(() => new Promise((done) => setTimeout(done, 100)));
    await release();
    await vi.advanceTimersByTimeAsync(30);
    const poll = pollExternalWritesForTest();
    await vi.advanceTimersByTimeAsync(270);
    expect(list).toHaveBeenCalledTimes(6);
    expect(store().selectedEntry).toEqual(row());
    expect(isEntryUnverified(id)).toBe(true);
    expect(blocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(30);
    await poll;
    expect(getExternalWriteCursorForTest()).toBe(1);
    expect(isEntryUnverified(id)).toBe(false);
    expect(store().selectedEntry).toEqual(row());
  } finally {
    vi.useRealTimers();
  }
});

it("改名の応答後の読込みが保存の重なりで三回尽きたら、選択行を 1 行の読みで新しい行に置き換え、送信は止めたまま", async () => {
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  await release();
  await store().ensureEntriesLoaded();
  expect(list).toHaveBeenCalledTimes(3);
  expect(api.getCodexEntry).toHaveBeenCalledOnce();
  expect(store().selectedEntry).toMatchObject({
    id,
    name: "新名称",
    version: 2,
  });
  expect(row()).toMatchObject({ name: "新名称", version: 2 });
  expect(isEntryUnverified(id)).toBe(true);
  expect(blocked()).toBe(true);
});

it("一覧の読込みが尽きた後の 1 行の読みの間に別の読込みが選択行を反映したら、遅れて読み終えた 1 行で選択を外さない", async () => {
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  const detail = gate();
  vi.mocked(api.getCodexEntry).mockImplementationOnce(
    async (project, entryId) => {
      await detail.wait;
      return db.get(key(project, entryId));
    },
  );
  await release();
  await vi.waitFor(() => expect(api.getCodexEntry).toHaveBeenCalledOnce());
  await store().loadEntries({ afterWrite: () => true });
  expect(store().selectedEntry).toEqual(row());
  expect(isEntryUnverified(id)).toBe(false);
  detail.open();
  await new Promise<void>((done) => setTimeout(done, 0));
  expect(store().selectedEntry).toEqual(row());
  expect(isEntryUnverified(id)).toBe(false);
});

it("一覧の読込みが尽きた後の 1 行の読みが失敗したら、選択を外し、失敗の知らせは続く間一度だけにする", async () => {
  const release = await prepareRenameRefresh();
  const stale = store().selectedEntry;
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await release();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toBeNull();
  expect(isEntryUnverified(id)).toBe(true);
  expect(blocked()).toBe(true);
  expect(toast.error).toHaveBeenCalledTimes(1);
  useCodexStore.setState({ selectedEntry: stale });
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await store().loadEntries();
  expect(store().selectedEntry).toBeNull();
  expect(toast.error).toHaveBeenCalledTimes(1);
  // 一覧が反映できた後の失敗は、もう一度知らせる。
  await store().loadEntries();
  useCodexStore.setState({ selectedEntry: stale });
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await store().loadEntries();
  expect(store().selectedEntry).toBeNull();
  expect(toast.error).toHaveBeenCalledTimes(2);
});

it("一覧の読込みが尽きた後の 1 行の読みの間に同じ項目が保存されたら、選択を外す", async () => {
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockImplementationOnce(
    async (project, entryId) => {
      await store().updateText(id, { content: "途中" }, { baseVersion: 2 });
      return db.get(key(project, entryId));
    },
  );
  await release();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toBeNull();
  expect(isEntryUnverified(id)).toBe(true);
  expect(blocked()).toBe(true);
});

it("一覧の読込みが尽きた後の 1 行の読みの間に別の項目が保存されても、選択行は新しい行に置き換える", async () => {
  const release = await prepareRenameRefresh();
  saveDuringThreeReads();
  const other = put({ ...row(), id: crypto.randomUUID() });
  vi.mocked(api.getCodexEntry).mockImplementationOnce(
    async (project, entryId) => {
      await store().updateText(
        other.id,
        { content: "別" },
        { baseVersion: other.version },
      );
      return db.get(key(project, entryId));
    },
  );
  await release();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toMatchObject({
    id,
    name: "新名称",
    version: 2,
  });
  expect(isEntryUnverified(id)).toBe(true);
});

it("一覧の読込みが尽きた後に 1 行の読みが失敗して選択が外れたら、選び直すと読み直して置き換える", async () => {
  const release = await prepareRenameRefresh();
  const stale = store().selectedEntry;
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  await release();
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toBeNull();
  store().setSelectedEntry(stale);
  await store().ensureEntriesLoaded();
  expect(store().selectedEntry).toMatchObject({
    id,
    name: "新名称",
    version: 2,
  });
  expect(isEntryUnverified(id)).toBe(false);
});

it.each(["成功", "失敗"])(
  "作品の初期化の後に、初期化の前に始まった 1 行の読みを開けても、選択行を入れ替えない（%s）",
  async (result) => {
    const release = await prepareRenameRefresh();
    saveDuringThreeReads();
    const detail = gate();
    vi.mocked(api.getCodexEntry).mockImplementationOnce(
      async (project, entryId) => {
        await detail.wait;
        if (result === "失敗") throw failure;
        return db.get(key(project, entryId));
      },
    );
    await release();
    await vi.waitFor(() => expect(api.getCodexEntry).toHaveBeenCalledOnce());
    store().resetForProject();
    const selected = { ...row(), name: "次の作品の項目" };
    show(selected);
    detail.open();
    await new Promise<void>((done) => setTimeout(done, 0));
    expect(store().selectedEntry).toBe(selected);
    expect(store().entries).toEqual([selected]);
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it("通知の読込みが三回で反映できない間も、別の項目の保存は通り、結果を返す", async () => {
  await processExternalEventsForTest([], "project");
  const other = put({ ...row(), id: crypto.randomUUID() });
  const saved: unknown[] = [];
  for (let i = 1; i <= 3; i++) {
    list.mockImplementationOnce(async () => {
      saved.push(
        await store().update(
          other.id,
          { name: `名称${i}` },
          { seen: row(other.id) },
        ),
      );
    });
  }
  await pollExternalWritesForTest();
  expect(list).toHaveBeenCalledTimes(3);
  expect(saved).toEqual([
    { persisted: true, version: 2 },
    { persisted: true, version: 3 },
    { persisted: true, version: 4 },
  ]);
  expect(getExternalWriteCursorForTest()).toBe(0);
  expect(toast.error).not.toHaveBeenCalled();
});

it("一覧の読込みが失敗した後も反映待ちの選択行は残り、次に成功した一覧で新しい行に置き換わる", async () => {
  const release = await prepareRenameRefresh();
  list.mockRejectedValueOnce(failure);
  await release();
  await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(store().selectedEntry?.name).toBe("項目");
  expect(isEntryUnverified(id)).toBe(true);
  await store().loadEntries();
  expect(store().selectedEntry).toEqual(row());
  expect(isEntryUnverified(id)).toBe(false);
});

it("作品を切り替えた後は、切り替え前に始まった一覧の読込みが返っても、一覧と選択を入れ替えない", async () => {
  const hold = pause(list);
  const load = store().loadEntries();
  await hold.entered;
  store().resetForProject();
  const selected = {
    ...row(),
    id: crypto.randomUUID(),
    name: "次の作品の項目",
  };
  show(selected);
  hold.open();
  await load;
  expect(store().selectedEntry).toBe(selected);
  expect(store().entries).toEqual([selected]);
});

it("競合の知らせが出ている選択行は、一覧の読込みが尽きた後の 1 行の読みが失敗しても外さない", async () => {
  const release = await prepareRenameRefresh();
  const stale = store().selectedEntry;
  saveDuringThreeReads();
  vi.mocked(api.getCodexEntry).mockRejectedValueOnce(failure);
  registerExternalEditConflict("codex-conflict", {
    documentId: id,
    documentKind: "codex",
  });
  try {
    await release();
    await store().ensureEntriesLoaded();
    expect(store().selectedEntry).toBe(stale);
    expect(isEntryUnverified(id)).toBe(true);
    expect(blocked()).toBe(true);
  } finally {
    unregisterExternalEditConflict("codex-conflict");
  }
});
