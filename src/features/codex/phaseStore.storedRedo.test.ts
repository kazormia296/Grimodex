import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import {
  setHistoryDropHandler,
  useGlobalHistoryStore,
} from "@/store/globalHistoryStore";
import type { CodexEntryPhase } from "./phaseApi";
import { usePhaseStore } from "./phaseStore";

const { invoke, read } = vi.hoisted(() => ({ invoke: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/db/client", () => ({
  db: {
    select: (fields?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          if (!fields) return Object.assign(read(), { orderBy: read });
          if (fields.contextMode) return [{ contextMode: "always" }];
          if (fields.snapshotJson) return [];
          return { limit: () => [{ projectId: getCurrentProjectId() }] };
        },
      }),
    }),
  },
}));

const initial: CodexEntryPhase = {
  id: "phase",
  entryId: "entry",
  anchorNodeId: null,
  label: "段階",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const stored = JSON.stringify({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        {
          type: "text",
          text: "入力",
          marks: [{ type: "authorship", attrs: { source: "human" } }],
        },
      ],
    },
  ],
});
const history = useGlobalHistoryStore.getState;
const store = usePhaseStore.getState;
const dropped = vi.fn();
const update = () =>
  store().updatePhase(initial.id, { summaryOverride: "入力" });
const create = (summaryOverride: string | null) =>
  store().createPhase({
    entryId: initial.entryId,
    label: initial.label,
    summaryOverride,
  });
const lastPayload = () => invoke.mock.calls.at(-1)![1].payload;
let row: CodexEntryPhase;
let forwardReadback: string | undefined;
let forward: "normal" | "missing" | "different" | "unreadable";

beforeEach(() => {
  history().clear();
  dropped.mockClear();
  setHistoryDropHandler(dropped);
  store().resetForProject();
  row = { ...initial };
  usePhaseStore.setState({ phasesByEntry: { entry: [row] } });
  forward = "normal";
  forwardReadback = undefined;
  read.mockReset().mockImplementation(() => [{ ...row }]);
  invoke.mockReset().mockImplementation(async (command, { payload }) => {
    if (command === "editor_sticky_list") return [];
    expect(command).toBe("codex_mutate");
    const replay = payload.origin === "undo" || payload.origin === "redo";
    const version =
      payload.version ?? (payload.baseVersion ?? payload.expectedVersion) + 1;
    if (payload.operation !== "phase.delete") {
      const { summaryOverride = row.summaryOverride } = payload;
      row = {
        ...row,
        id: payload.phaseId,
        label: payload.label ?? row.label,
        summaryOverride: replay
          ? summaryOverride
          : (forwardReadback ?? summaryOverride),
        version: !replay && forward === "different" ? version + 1 : version,
      };
      if (!replay && forward === "unreadable") {
        const fail = () => {
          throw new Error("読込失敗");
        };
        read.mockImplementationOnce(fail).mockImplementationOnce(fail);
      }
    }
    return {
      entityId: payload.phaseId,
      ...(!replay && forward === "missing" ? {} : { version }),
      changeEventUid: payload.eventUid,
      maintenanceTransactionId: replay ? "replay-tx" : "forward-tx",
    };
  });
});

afterEach(() => setHistoryDropHandler(null));

async function undo(operation: "phase.update" | "phase.delete") {
  expect(history().past).toHaveLength(1);
  await history().undo();
  expect(lastPayload()).toMatchObject({
    operation,
    origin: "undo",
    originalTransactionId: "forward-tx",
  });
  expect(lastPayload()).not.toHaveProperty("summaryForm");
  expect(history().future).toHaveLength(1);
  expect(dropped).not.toHaveBeenCalled();
}

async function expectConflict() {
  const [step, ...later] = history().future;
  invoke.mockClear();
  await history().redo();
  expect(invoke).not.toHaveBeenCalled();
  expect(history().past).toEqual([]);
  expect(history().future).toEqual(later);
  expect(dropped).toHaveBeenCalledExactlyOnceWith(step);
}

it("更新の Undo は元の文字列を、Redo は読み直した文書を送る", async () => {
  row.summaryOverride = " 更新前\r\n";
  forwardReadback =
    '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"入力"}]}]}';
  await update();
  expect(lastPayload()).not.toHaveProperty("summaryForm");
  await undo("phase.update");
  expect(lastPayload()).toMatchObject({
    baseVersion: 1,
    summaryOverride: " 更新前\r\n",
  });
  await history().redo();
  expect(lastPayload()).toMatchObject({
    origin: "redo",
    baseVersion: 2,
    summaryOverride: forwardReadback,
    summaryForm: "stored",
  });
});

it("更新のやり直しは前進で読み直した印つきの概要を送る", async () => {
  forwardReadback = stored;
  await update();
  expect(lastPayload().summaryOverride).toBe("入力");
  await undo("phase.update");
  await history().redo();
  expect(lastPayload()).toMatchObject({
    operation: "phase.update",
    origin: "redo",
    originalTransactionId: "forward-tx",
    baseVersion: 2,
    summaryOverride: stored,
    summaryForm: "stored",
  });
});

it.each(["missing", "different", "unreadable"] as const)(
  "更新で保存値を確認できなければやり直しを送らない（%s）",
  async (condition) => {
    forward = condition;
    await update();
    await undo("phase.update");
    await expectConflict();
  },
);

it.each([true, false])(
  "手元の版が違えばその段だけ外す（概要あり=%s）",
  async (summary) => {
    await store().updatePhase(
      initial.id,
      summary ? { summaryOverride: "入力" } : { label: "変更" },
    );
    await store().updatePhase(initial.id, { label: "後続" });
    await history().undo();
    await history().undo();
    expect(history().future).toHaveLength(2);
    usePhaseStore.setState({
      phasesByEntry: { entry: [{ ...row, version: row.version + 1 }] },
    });
    await expectConflict();
  },
);

it("未ロードの段階のやり直しは解決した版で送る", async () => {
  await update();
  await undo("phase.update");
  usePhaseStore.setState({ phasesByEntry: {} });
  await history().redo();
  expect(lastPayload()).toMatchObject({
    operation: "phase.update",
    origin: "redo",
    baseVersion: 2,
  });
});

it("概要に触れない更新は返った版がなくても概要を含めずやり直せる", async () => {
  forward = "missing";
  await store().updatePhase(initial.id, { label: "変更" });
  await undo("phase.update");
  await history().redo();
  expect(lastPayload()).toMatchObject({ origin: "redo", label: "変更" });
  expect(lastPayload()).not.toHaveProperty("summaryOverride");
  expect(lastPayload()).not.toHaveProperty("summaryForm");
});

it("更新で読み直した概要が null なら形式を指定せず null を送る", async () => {
  await store().updatePhase(initial.id, { summaryOverride: null });
  await undo("phase.update");
  await history().redo();
  expect(lastPayload()).toMatchObject({
    origin: "redo",
    summaryOverride: null,
  });
  expect("summaryForm" in lastPayload()).toBe(false);
});

it("作成のやり直しは前進で読み直した印つきの概要を送る", async () => {
  forwardReadback = stored;
  const phase = await create("入力");
  await undo("phase.delete");
  await history().redo();
  expect(lastPayload()).toMatchObject({
    operation: "phase.create",
    phaseId: phase.id,
    origin: "redo",
    originalTransactionId: "forward-tx",
    version: 1,
    summaryOverride: stored,
    summaryForm: "stored",
  });
});

it("作成の概要が null ならやり直しに形式を指定しない", async () => {
  await create(null);
  await undo("phase.delete");
  await history().redo();
  expect(lastPayload()).toMatchObject({
    operation: "phase.create",
    origin: "redo",
    summaryOverride: null,
  });
  expect("summaryForm" in lastPayload()).toBe(false);
});

it.each(["missing", "different"] as const)(
  "作成で保存値を確認できなければやり直しを送らない（%s）",
  async (condition) => {
    forward = condition;
    await create("入力");
    await undo("phase.delete");
    await expectConflict();
  },
);
