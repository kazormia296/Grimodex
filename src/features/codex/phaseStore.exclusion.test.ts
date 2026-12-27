import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  assertInlineAiPromptCanSend,
  bindInlineAiPrompt,
  InlineAiPhaseBodyBlockedError,
  isInlineAiPhaseBodyBlocked,
  recordLoadedPhaseBodySource,
} from "@/features/editor/inlineAi/inlineAiPhaseBody";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { useCodexStore } from "./codexStore";
import { codexSettingsStamp } from "./context/codexExclusionCheck";
import {
  beginEntryExclusion,
  clearEntryUnverified,
  isEntryExclusionPending,
  markEntryUnverified,
} from "./entryExclusion";
import * as api from "./phaseApi";
import {
  beginPhaseExclusion,
  clearPhaseUnverified,
  isPhaseExclusionPending,
  isPhaseUnverified,
  markPhaseUnverified,
  PhaseEntryWriteUnverifiedError,
} from "./phaseExclusion";
import { PhaseVersionConflictError } from "./phaseOcc";
import { writtenVersionOf } from "./writtenVersion";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import { usePhaseStore } from "./phaseStore";

const { capture, deletePhaseMock } = vi.hoisted(() => ({
  capture: vi.fn(),
  deletePhaseMock: vi.fn(),
}));
vi.mock("@/features/editor/stickies/ownerStickyMemory", () => ({
  createOwnerStickyMemory: () => ({ capture, restore: vi.fn() }),
}));
vi.mock("./phaseApi", () => ({
  getPhase: vi.fn(),
  listPhasesByEntry: vi.fn(),
  listDetailOverridesByPhaseIds: vi.fn(),
  createPhase: vi.fn(),
  updatePhase: vi.fn(),
  deletePhase: deletePhaseMock,
  deletePhaseWithReceipt: vi.fn(async (...args: unknown[]) => ({
    deleted: await deletePhaseMock(...args),
    maintenanceTransactionId: "phase-delete",
  })),

  patchPhaseAggregate: vi.fn(),
}));

const history = useGlobalHistoryStore.getState;
const store = usePhaseStore.getState;
const source = { kind: "codex", id: "entry", phaseId: "S" } as const;
const key = { ...source, phaseId: "P" };
const hidden = { contextModeOverride: "hidden" };
const visible = { contextModeOverride: "always" };
const failure = new Error("保存失敗");
const write = vi.fn<() => Promise<boolean>>();
let db: api.CodexEntryPhase;
const row = () => store().phasesByEntry.entry.find((p) => p.id === "S")!;
const stacks = () => [history().past.length, history().future.length];

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function pause(mock = write, outcome = "成功") {
  const entered = gate();
  const hold = gate();
  mock.mockImplementationOnce(async () => {
    entered.open();
    await hold.wait;
    if (outcome === "競合") throw new PhaseVersionConflictError("S");
    if (outcome === "失敗") throw failure;
    return outcome !== "対象なし";
  });
  return { entered: entered.wait, open: hold.open };
}

function show(phase = db, contentOverride: string | null = null) {
  usePhaseStore.setState({
    phasesByEntry: {
      entry: [
        phase,
        { ...phase, ...visible, id: "P", anchorNodeId: "P", contentOverride },
      ],
    },
  });
}

function commit(base: number | undefined, patch: Partial<api.CodexEntryPhase>) {
  if (base !== db.version) throw new PhaseVersionConflictError(db.id);
  db = { ...db, ...patch, version: base + 1 };
  return attachNativeMutationMetadata(
    { ...db },
    {
      maintenanceTransactionId: "phase-update",
    },
  );
}

beforeEach(() => {
  history().clear();
  store().resetForProject();
  useCodexStore.setState({
    completionTargets: [
      {
        id: "entry",
        name: "項目",
        type: "character",
        aliases: null,
        excludedAliases: null,
        contextMode: "always",
      },
    ],
  });
  store().recomputeSceneOrder(
    ["S", "P"].map((id, n) => makeNodeData({ id, sortOrder: `a${n}` })),
  );
  db = {
    id: "S",
    entryId: "entry",
    anchorNodeId: "S",
    label: "S",
    ...visible,
    contentOverride: "本文",
    summaryOverride: null,
    version: 1,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
  show();
  recordLoadedPhaseBodySource(key, db.id);
  vi.spyOn(toast, "info").mockReturnValue(1);
  vi.spyOn(toast, "error").mockReturnValue(1);
  write.mockReset().mockResolvedValue(true);
  capture.mockReset();
  vi.mocked(api.getPhase).mockImplementation(async () => db);
  vi.mocked(api.listPhasesByEntry).mockImplementation(async () => [db]);
  vi.mocked(api.listDetailOverridesByPhaseIds).mockResolvedValue([]);
  vi.mocked(api.createPhase).mockImplementation(async (data) => {
    db = { ...db, version: data.version ?? 0 };
    return attachNativeMutationMetadata(
      { ...db },
      {
        maintenanceTransactionId: "phase-create",
      },
    );
  });
  vi.mocked(api.updatePhase).mockImplementation(async (_, patch, opts) => {
    if (!(await write())) return undefined;
    return commit(opts.baseVersion, patch);
  });
  vi.mocked(api.deletePhase).mockImplementation(async (_, opts) => {
    if (!(await write())) return false;
    if (opts?.expectedVersion !== db.version)
      throw new PhaseVersionConflictError(db.id);
    return true;
  });
  vi.mocked(api.patchPhaseAggregate).mockImplementation(async (input) => {
    await write();
    return {
      phase: commit(input.baseVersion, {
        contextModeOverride: input.contextMode,
      }),
      overrides: [],
    };
  });
});

afterEach(() => {
  clearPhaseUnverified("S");
  clearEntryUnverified("entry");
  vi.restoreAllMocks();
  history().clear();
  useCodexStore.setState({ completionTargets: [] });
  expect(isPhaseExclusionPending("S")).toBe(false);
});

const updates = ["非表示", "不明な値", "公開の取り消し", "非表示のやり直し"];
const deletes = ["削除", "作成の取り消し", "削除のやり直し"];
const routes = [...updates, ...deletes, "一括更新"];

async function prepare(route: string): Promise<() => Promise<unknown>> {
  switch (route) {
    case "公開の取り消し":
      db = { ...db, ...hidden };
      show();
      await store().updatePhase("S", visible);
      return history().undo;
    case "非表示のやり直し":
      await store().updatePhase("S", hidden);
      await history().undo();
      return history().redo;
    case "作成の取り消し":
      usePhaseStore.setState({
        phasesByEntry: { entry: [store().phasesByEntry.entry[1]] },
      });
      await store().createPhase({
        entryId: "entry",
        label: "S",
        contentOverride: "本文",
      });
      return history().undo;
    case "削除のやり直し":
      await store().deletePhase("S");
      await history().undo();
      return history().redo;
    case "削除":
      return () => store().deletePhase("S");
    case "一括更新":
      return () =>
        store().patchPhaseAggregate({
          phaseId: "S",
          contextMode: "hidden",
          baseVersion: row().version,
          detailOverrides: [],
        });
    default:
      return () =>
        store().updatePhase(
          "S",
          route === "非表示" ? hidden : { contextModeOverride: "unknown" },
          { comparedRow: row() },
        );
  }
}

it.each(["作成", "作成のやり直し", "削除の取り消し"])(
  "%sで時期を保存する間は項目の印で照合を止める",
  async (route) => {
    let start: () => Promise<unknown> = () =>
      store().createPhase({ entryId: "entry", label: "新しい時期" });
    if (route === "作成のやり直し") {
      const undo = await prepare("作成の取り消し");
      await undo();
      start = history().redo;
    } else if (route === "削除の取り消し") {
      await store().deletePhase("S");
      start = history().undo;
    }
    const entered = gate();
    const hold = gate();
    vi.mocked(api.createPhase).mockImplementationOnce(async (data) => {
      entered.open();
      await hold.wait;
      return attachNativeMutationMetadata(
        { ...db, ...data },
        {
          maintenanceTransactionId: "phase-create",
        },
      );
    });
    const done = start();
    await entered.wait;
    const during = [isEntryExclusionPending("entry"), codexSettingsStamp()];
    hold.open();
    await done;
    expect(during).toEqual([true, null]);
    expect(isEntryExclusionPending("entry")).toBe(false);
    expect(codexSettingsStamp()).not.toBeNull();
  },
);

const blocked = () => isInlineAiPhaseBodyBlocked(source);
function observe(view: string) {
  if (view === "自身") return blocked;
  if (view === "継承") return () => isInlineAiPhaseBodyBlocked(key);
  const prompt = bindInlineAiPrompt([{}], key);
  show(row(), "自身の本文");
  return () => {
    expect(isInlineAiPhaseBodyBlocked(key)).toBe(false);
    try {
      assertInlineAiPromptCanSend(prompt, true);
      return false;
    } catch (error) {
      expect(error).toBeInstanceOf(InlineAiPhaseBodyBlockedError);
      return true;
    }
  };
}

it.each(
  routes.flatMap((route) =>
    ["自身", "継承", "控え"].map((view) => [route, view]),
  ),
)("保存の間は本文を送れない（%s・%s）", async (route, view) => {
  const start = await prepare(route);
  const check = observe(view);
  expect(check()).toBe(false);
  const hold = pause();
  const done = start();
  await hold.entered;
  const during = check();
  hold.open();
  await done;
  expect([during, check()]).toEqual([true, true]);
});

it.each(deletes)("付箋の控えを待つ間も本文を送れない（%s）", async (route) => {
  const start = await prepare(route);
  write.mockClear();
  const hold = pause(capture);
  const done = start();
  await hold.entered;
  const during = [blocked(), write.mock.calls.length];
  hold.open();
  await done;
  expect(during).toEqual([true, 0]);
});

it.each(routes)(
  "保存の応答から一覧の反映まで続けて止める（%s）",
  async (route) => {
    const start = await prepare(route);
    const hold = pause();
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
    } while (!complete && observations.length < 100);
    await done;
    expect(complete).toBe(true);
    expect(observations).not.toContain(false);
  },
);

it.each(
  ["競合", "失敗", "対象なし"].flatMap((outcome) =>
    (outcome === "対象なし" ? [...updates, "削除"] : routes).map((route) => [
      outcome,
      route,
    ]),
  ),
)("保存が%sで終わったら、元の設定で判定する（%s）", async (outcome, route) => {
  const start = await prepare(route);
  const replay = history().canRedo || history().canUndo;
  const undo = history().canUndo;
  const hold = pause(write, outcome);
  const done = start();
  await hold.entered;
  const during = blocked();
  hold.open();
  if (replay && outcome === "失敗") await expect(done).rejects.toBe(failure);
  else await done;
  expect(stacks()).toEqual(
    replay && outcome === "対象なし" ? [+!undo, +undo] : [0, 0],
  );
  expect([during, blocked()]).toEqual([true, false]);
});

it.each(deletes.slice(1))(
  "対象なしで終わった後は、一覧に無い Phase として判定する（%s）",
  async (route) => {
    const start = await prepare(route);
    const hold = pause(write, "対象なし");
    const done = start();
    await hold.entered;
    const during = blocked();
    hold.open();
    await done;
    expect(row()).toBeUndefined();
    expect(stacks()).toEqual(route === "作成の取り消し" ? [0, 1] : [1, 0]);
    expect([during, blocked()]).toEqual([true, true]);
  },
);

it.each(["先に開始", "後に開始", "削除と更新"])(
  "同じ Phase への保存が重なったら、全部終わるまで止める（%s）",
  async (order) => {
    const first = order === "後に開始" ? 1 : 0;
    const holds = [0, 1].map((n) =>
      pause(write, first === n ? "競合" : "成功"),
    );
    const saves = [
      store().updatePhase("S", hidden),
      order === "削除と更新"
        ? store().deletePhase("S")
        : store().updatePhase("S", hidden),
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
  ["always", visible],
  ["mentioned", { contextModeOverride: "mentioned" }],
  ["suppress", { contextModeOverride: "suppress" }],
  ["継承", { contextModeOverride: null }],
  ["名前", { label: "名称" }],
  ["概要", { summaryOverride: "概要" }],
  ["本文", { contentOverride: "変更" }],
] as const)(
  "公開への変更と、ほかの項目の保存では止めない（%s）",
  async (_, patch) => {
    const hold = pause();
    const done = store().updatePhase("S", patch, { baseVersion: db.version });
    await hold.entered;
    const during = blocked();
    hold.open();
    await done;
    expect([during, blocked()]).toEqual([false, false]);
  },
);

it("保存の間に一覧を読み直しても止める", async () => {
  const hold = pause();
  const done = store().updatePhase("S", hidden);
  await hold.entered;
  await store().loadPhasesForEntry("entry");
  const during = [row().contextModeOverride, blocked()];
  hold.open();
  await done;
  expect(during).toEqual(["always", true]);
});

it("作品を切り替えても、保存が終わるまで止める", async () => {
  const hold = pause();
  const done = store().updatePhase("S", hidden);
  await hold.entered;
  store().resetForProject();
  show();
  const during = blocked();
  hold.open();
  await done;
  expect(during).toBe(true);
});

function failReadback() {
  vi.mocked(api.updatePhase).mockImplementationOnce(async (id, patch, opts) => {
    const fields = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    const written = commit(opts.baseVersion, fields);
    throw attachNativeMutationMetadata(
      new PhaseEntryWriteUnverifiedError(
        id,
        written.version,
        new Error("読込失敗"),
      ),
      { maintenanceTransactionId: "committed-update" },
    );
  });
}

function expectBlocked(reason: string) {
  expect(blocked()).toBe(true);
  expect(toast.info).toHaveBeenLastCalledWith(expect.anything(), {
    id: `inlineAi.${reason}`,
  });
}

it("確定後の読み直しに失敗した時は、保存を成功として返し、知らせを出さず、本文の送信を止める（隠す向き）", async () => {
  const onFailure = vi.fn();
  failReadback();
  const result = await store().updatePhase(
    "S",
    { ...hidden, label: undefined },
    { comparedRow: row(), onFailure },
  );
  expect.soft(toast.error).not.toHaveBeenCalled();
  expect.soft(onFailure).not.toHaveBeenCalled();
  expect
    .soft(result)
    .toMatchObject({ ...hidden, label: "S", version: db.version });
  expect.soft(row()).toMatchObject(hidden);
  expect.soft(stacks()).toEqual([1, 0]);
  expectBlocked("phaseBodyHidden");
  expect(isPhaseUnverified("S")).toBe(true);
  const saved = await store().updatePhase(
    "S",
    { summaryOverride: "概要" },
    { comparedRow: row() },
  );
  expect(saved).not.toBeNull();
  await history().undo();
  await history().undo();
  expect(db).toMatchObject(visible);
  expect(row()).toMatchObject(visible);
  expect(stacks()).toEqual([0, 2]);
});

it.each(["取り消し", "やり直し"])(
  "確定後の読み直しに失敗した履歴の段は、例外で止めず完了として扱い、本文の送信を止める（%s）",
  async (direction) => {
    const undo = direction === "取り消し";
    const start = await prepare(undo ? "公開の取り消し" : "非表示のやり直し");
    failReadback();
    await expect(start()).resolves.toBeUndefined();
    expect(stacks()).toEqual(undo ? [0, 1] : [1, 0]);
    expect(row()).toMatchObject({ ...hidden, version: db.version });
    expect(isPhaseUnverified("S")).toBe(true);
    expectBlocked("phaseBodyHidden");
  },
);

it.each(["公開", "名前だけ"])(
  "公開へ変える・名前だけの確定後の読み直しの失敗でも、判定は止まる（確かめられない → 止める・%s）",
  async (change) => {
    if (change === "公開") {
      db = { ...db, ...hidden };
      show();
    }
    failReadback();
    await store().updatePhase(
      "S",
      change === "公開" ? visible : { label: "名称" },
    );
    expectBlocked("phaseVisibilityUnavailable");
    expect(row()).toEqual(db);
    expect(isPhaseUnverified("S")).toBe(true);
  },
);

it.each(["隠す", "公開"])(
  "開き直す（一覧の読込みが成功する）と、確かめられない印が外れ、その時の値で判定する（%s）",
  async (direction) => {
    failReadback();
    await store().updatePhase("S", hidden);
    if (direction === "隠す") expect(isPhaseUnverified("S")).toBe(true);
    else db = { ...db, ...visible };
    for (let attempt = 0; attempt < 2; attempt++) {
      vi.mocked(api.listPhasesByEntry).mockRejectedValueOnce(
        new Error("読込失敗"),
      );
      await store().loadPhasesForEntry("entry");
      expect(blocked()).toBe(true);
    }
    await store().loadPhasesForEntry("entry");
    expect(isPhaseUnverified("S")).toBe(false);
    if (direction === "隠す") expectBlocked("phaseBodyHidden");
    else expect(blocked()).toBe(false);
  },
);

it.each(["隠す", "公開"])(
  "保存し直して読み直しが成功すると、その時の値で判定し、印が外れる（%s）",
  async (direction) => {
    failReadback();
    await store().updatePhase("S", hidden);
    if (direction === "隠す") expect(isPhaseUnverified("S")).toBe(true);
    const result = await store().updatePhase(
      "S",
      direction === "隠す" ? hidden : visible,
      { comparedRow: row() },
    );
    expect(result).not.toBeNull();
    expect(isPhaseUnverified("S")).toBe(false);
    if (direction === "隠す") expectBlocked("phaseBodyHidden");
    else expect(blocked()).toBe(false);
  },
);

it("確かめられない印の付いた間は、行が公開に変わっても止まる（印の確認）", async () => {
  failReadback();
  await store().updatePhase("S", hidden);
  show({ ...row(), ...visible });
  expectBlocked("phaseVisibilityUnavailable");
  expect(isInlineAiPhaseBodyBlocked(key)).toBe(true);
  const check = observe("控え");
  expect(check()).toBe(true);
});

async function saveFromOtherVersion() {
  db = { ...db, version: 7 };
  failReadback();
  return store().updatePhase("S", hidden, { baseVersion: db.version });
}

it("書込みに使った版が前の行の版と違う時は、行の版を進めない（次の保存は版の競合で止まる）", async () => {
  const old = row().version;
  const result = await saveFromOtherVersion();
  expect(row()).toMatchObject(hidden);
  expect(isPhaseUnverified("S")).toBe(true);
  expect(row().version).toBe(old);
  expect(writtenVersionOf(result!)).toBe(db.version);
  const onConflict = vi.fn();
  expect(
    await store().updatePhase("S", visible, { comparedRow: row(), onConflict }),
  ).toBeNull();
  expect(onConflict).toHaveBeenCalledWith(
    expect.any(PhaseVersionConflictError),
  );
  expect(blocked()).toBe(true);
});

it("baseVersion が店の行の版と違う時は、行の版を進めず、確かめられない印（未保存の扱い）を付けたままにする（送信は止まる）", async () => {
  const old = row().version;
  await saveFromOtherVersion();
  expect(row().version).toBe(old);
  expect(isPhaseUnverified("S")).toBe(true);
  expect(blocked()).toBe(true);
  await store().loadPhasesForEntry("entry");
  expect(isPhaseUnverified("S")).toBe(false);
  expect(row().version).toBe(db.version);
});

it("同じ印を 2 回外しても、同じ Phase のほかの印は残る", () => {
  const first = beginPhaseExclusion("S");
  const second = beginPhaseExclusion("S");
  try {
    first();
    first();
    expect(isPhaseExclusionPending("S")).toBe(true);
    expect(isPhaseExclusionPending("P")).toBe(false);
  } finally {
    second();
  }
});

it("一覧に無い Phase の読込みを待つ間も印がある", async () => {
  usePhaseStore.setState({ phasesByEntry: {} });
  const hold = gate();
  vi.mocked(api.getPhase).mockImplementationOnce(async () => {
    await hold.wait;
    return db;
  });
  const done = store().updatePhase("S", hidden);
  const pending = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect(pending).toBe(true);
});

it.each(["公開の取り消し", "非表示のやり直し"])(
  "履歴の読み直しの成功で印が外れる（%s）",
  async (route) => {
    const start = await prepare(route);
    markPhaseUnverified("S");
    await start();
    expect(isPhaseUnverified("S")).toBe(false);
  },
);

function holdThenFailReadback() {
  const entered = gate();
  const hold = gate();
  vi.mocked(api.updatePhase).mockImplementationOnce(async (id, patch, opts) => {
    entered.open();
    await hold.wait;
    const fields = Object.fromEntries(
      Object.entries(patch).filter(([, value]) => value !== undefined),
    );
    const written = commit(opts.baseVersion, fields);
    throw new PhaseEntryWriteUnverifiedError(
      id,
      written.version,
      new Error("読込失敗"),
    );
  });
  return { entered: entered.wait, open: hold.open };
}

async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

// 書込みの途中に始めた読込みは、書込み前の行を控えたまま、確定後の読み直しの
// 失敗の後に返す。出し直しの読込みは失敗させ、印と隠す行が残ることを見る。
async function readLateAcrossFailedReadback(start: () => Promise<unknown>) {
  const hold = holdThenFailReadback();
  const done = start();
  await hold.entered;
  const late = gate();
  vi.mocked(api.listPhasesByEntry)
    .mockImplementationOnce(async () => {
      const beforeWrite = [db];
      await late.wait;
      return beforeWrite;
    })
    .mockRejectedValue(new Error("読込失敗"));
  const loading = store().loadPhasesForEntry("entry");
  hold.open();
  await done;
  expect(isPhaseUnverified("S")).toBe(true);
  expect(row()).toMatchObject(hidden);
  late.open();
  await loading;
  await settle();
  expect(isPhaseUnverified("S")).toBe(true);
  expect(row()).toMatchObject({ ...hidden, version: db.version });
  expectBlocked("phaseBodyHidden");
}

it("隠す向きの undo の書込みの途中に始めた読込みは、確定後の読み直しの失敗の後に返っても、隠す行と印を変えない", async () => {
  await readLateAcrossFailedReadback(await prepare("公開の取り消し"));
});

it("隠す向きの updatePhase の書込みの途中に始めた読込みは、確定後の読み直しの失敗の後に返っても、隠す行と印を変えない", async () => {
  await readLateAcrossFailedReadback(() => store().updatePhase("S", hidden));
});

it("一覧に無い Phase の確定後の読み直しが失敗した時も、確かめられない印を付けて null を返す", async () => {
  usePhaseStore.setState({ phasesByEntry: {} });
  failReadback();
  const result = await store().updatePhase("S", hidden, {
    baseVersion: db.version,
  });
  expect(result).toBeNull();
  expect(isPhaseUnverified("S")).toBe(true);
  expect(toast.error).not.toHaveBeenCalled();
  expect(stacks()).toEqual([0, 0]);
  show({ ...db, ...visible });
  expectBlocked("phaseVisibilityUnavailable");
});

function setBase(contextMode: string | null) {
  useCodexStore.setState({
    completionTargets: useCodexStore
      .getState()
      .completionTargets.map((target) => ({
        ...target,
        // 行の型は null を含まない。読み込みで null が来た時の扱いを見るため、型を外して入れる。
        contextMode: contextMode as never,
      })),
  });
}

it("基本が非公開の項目で、Phase の公開を継承へ戻す保存の間は印を付ける", async () => {
  setBase("hidden");
  const hold = pause();
  const done = store().updatePhase(
    "S",
    { contextModeOverride: null },
    { baseVersion: db.version },
  );
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本が非公開の項目で、Phase の起点を外す保存の間は印を付ける", async () => {
  setBase("hidden");
  const hold = pause();
  const done = store().updatePhase(
    "S",
    { anchorNodeId: null },
    { baseVersion: db.version },
  );
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本が公開の項目で、Phase の公開を継承へ戻す保存は印を付けない", async () => {
  setBase("always");
  const hold = pause();
  const done = store().updatePhase(
    "S",
    { contextModeOverride: null },
    { baseVersion: db.version },
  );
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([false, false]);
});

it("基本が非公開の項目で、公開が広がるだけの保存は印を付けない", async () => {
  setBase("hidden");
  db = { ...db, ...hidden };
  show();
  const hold = pause();
  const done = store().updatePhase("S", visible, { baseVersion: db.version });
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([false, false]);
});

it("基本が非公開の項目で、継承へ戻す保存が失敗したら、保存中の印を残さない", async () => {
  setBase("hidden");
  const hold = pause(write, "失敗");
  const done = store()
    .updatePhase(
      "S",
      { contextModeOverride: null },
      { baseVersion: db.version },
    )
    .catch(() => undefined);
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本が非公開の項目で、Phase の公開を継承へ戻す保存の間は、送信前の設定の確認が止まる", async () => {
  setBase("hidden");
  const before = codexSettingsStamp(["entry"]);
  const hold = pause();
  const done = store().updatePhase(
    "S",
    { contextModeOverride: null },
    { baseVersion: db.version },
  );
  await hold.entered;
  const during = codexSettingsStamp(["entry"]);
  hold.open();
  await done;
  expect([
    before !== null,
    during,
    codexSettingsStamp(["entry"]) !== null,
  ]).toEqual([true, null, true]);
});

it("基本が非公開の項目で、公開が広がるだけの保存の間は、送信前の設定の確認が止まらない", async () => {
  setBase("hidden");
  db = { ...db, ...hidden };
  show();
  const hold = pause();
  const done = store().updatePhase("S", visible, { baseVersion: db.version });
  await hold.entered;
  const during = codexSettingsStamp(["entry"]);
  hold.open();
  await done;
  expect(during !== null).toBe(true);
});

// 基本設定が不明な状態を作る。項目の行が無いか、公開範囲が null。
function setUnknownBase(kind: string) {
  if (kind === "行が無い") useCodexStore.setState({ completionTargets: [] });
  else setBase(null);
}

// 基本設定の保存中・未確認の印を立て、外す関数を返す（codexStore が保存の前後に行うのと同じ）。
function setUnsettledBase(state: string): () => void {
  if (state === "保存中") return beginEntryExclusion("entry");
  markEntryUnverified("entry");
  return () => clearEntryUnverified("entry");
}

it.each(["行が無い", "公開範囲が null"])(
  "基本設定が不明（%s）の項目で、Phase の公開を継承に変える保存の間は印を付ける",
  async (kind) => {
    setUnknownBase(kind);
    const hold = pause();
    const done = store().updatePhase(
      "S",
      { contextModeOverride: null },
      { baseVersion: db.version },
    );
    await hold.entered;
    const during = isPhaseExclusionPending("S");
    hold.open();
    await done;
    expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
  },
);

it.each(["保存中", "未確認"])(
  "基本設定が%sの間は、Phase の公開を継承に変える保存で印を付ける",
  async (state) => {
    setBase("always");
    const unsettle = setUnsettledBase(state);
    try {
      const hold = pause();
      const done = store().updatePhase(
        "S",
        { contextModeOverride: null },
        { baseVersion: db.version },
      );
      await hold.entered;
      const during = isPhaseExclusionPending("S");
      hold.open();
      await done;
      expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
    } finally {
      unsettle();
    }
  },
);

it("基本が非公開の項目で、継承から公開に変えた保存を取り消す間は印を付ける", async () => {
  setBase("hidden");
  db = { ...db, contextModeOverride: null };
  show();
  await store().updatePhase("S", visible);
  const hold = pause();
  const done = history().undo();
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本が非公開の項目で、Phase の公開を継承に変えた保存をやり直す間は印を付ける", async () => {
  setBase("hidden");
  await store().updatePhase(
    "S",
    { contextModeOverride: null },
    { baseVersion: db.version },
  );
  await history().undo();
  const hold = pause();
  const done = history().redo();
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本が非公開の項目で、Phase の起点を別の場面へ動かす保存の間は印を付ける", async () => {
  setBase("hidden");
  const hold = pause();
  const done = store().updatePhase(
    "S",
    { anchorNodeId: "P" },
    { baseVersion: db.version },
  );
  await hold.entered;
  const during = isPhaseExclusionPending("S");
  hold.open();
  await done;
  expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
});

it("基本設定が保存中の項目で、Phase の起点を別の場面へ動かす保存の間は印を付ける", async () => {
  setBase("always");
  const unsettle = setUnsettledBase("保存中");
  try {
    const hold = pause();
    const done = store().updatePhase(
      "S",
      { anchorNodeId: "P" },
      { baseVersion: db.version },
    );
    await hold.entered;
    const during = isPhaseExclusionPending("S");
    hold.open();
    await done;
    expect([during, isPhaseExclusionPending("S")]).toEqual([true, false]);
  } finally {
    unsettle();
  }
});
