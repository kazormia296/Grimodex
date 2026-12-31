// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useWorkspaceStore } from "@/features/workspace/store";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import type { CodexEntry } from "../api";
import { useCodexStore } from "../codexStore";
import { isEntryUnverified, markEntryUnverified } from "../entryExclusion";
import { usePhaseStore } from "../phaseStore";
import {
  PhaseEntryWriteUnverifiedError,
  markPhaseUnverified,
} from "../phaseExclusion";
import type { CodexEntryPhase } from "../phaseApi";
import { PhaseVersionConflictError } from "../phaseOcc";
import { classifyRelations, previewRelations } from "./classifyRelations";

const io = vi.hoisted(() => ({
  entries: vi.fn(),
  targets: vi.fn(),
  snapshot: vi.fn(),
  search: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  updatePhase: vi.fn(),
  createPhase: vi.fn(),
  relations: vi.fn(),
  audit: vi.fn(),
  cancel: vi.fn(),
  send: vi.fn(),
}));
vi.mock("../api", () => ({
  listCodexEntries: io.entries,
  listCodexMatchTargets: io.targets,
  listCodexContextSnapshot: io.snapshot,
  updateCodexEntry: io.update,
  createCodexEntry: io.create,
}));
vi.mock("../typeApi", () => ({ listCodexTypes: async () => [] }));
vi.mock("../search", () => ({ searchCodexEntries: io.search }));
vi.mock("../phaseApi", () => ({
  updatePhase: io.updatePhase,
  createPhase: io.createPhase,
}));
vi.mock("../codexRelationApi", () => ({ listCodexRelations: io.relations }));
vi.mock("@/features/project/api", () => ({
  getProject: async () => ({ language: "ja" }),
}));
vi.mock("@/features/chat/modelRouting", () => ({
  resolveRoleSendOverride: () => ({}),
}));
vi.mock("@/features/chat/store", () => ({
  useAiSettingsStore: {
    getState: () => ({
      settings: {
        ...DEFAULT_AI_SETTINGS,
        provider: "openrouter",
        model: "default",
      },
    }),
  },
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
  isAiFeatureBlockedByPolicy: () => false,
}));
vi.mock("@/features/license/gate", () => ({
  blockIfUnlicensed: () => false,
  isWriteRestrictedByLicense: () => false,
}));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));
vi.mock("@/features/ai-audit/api", () => ({
  beginAiAuditExecution: io.audit,
  cancelAiAuditExecution: io.cancel,
  markAiAuditDispatched: vi.fn(),
  completeAiAuditExecution: vi.fn(),
  skipAiAuditExecution: vi.fn(),
  failAiAuditExecution: vi.fn(),
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: (
    cmd: string,
    args: unknown,
    guard?: { allow: () => boolean; cancelledValue: unknown },
  ) =>
    guard && !guard.allow()
      ? guard.cancelledValue
      : cmd === "send_chat_message"
        ? io.send(cmd, args)
        : undefined,
}));

function entry(name: string, type: string) {
  return {
    id: crypto.randomUUID(),
    projectId: "p",
    name,
    type,
    aliases: "[]",
    excludedAliases: "[]",
    contextMode: "mentioned",
    version: 1,
  } as CodexEntry;
}
const receipt = {
  changeEventUid: "event",
  maintenanceTransactionId: "transaction",
  undoJournalId: "journal",
};
const store = useCodexStore.getState;
const phases = usePhaseStore.getState;
let left: CodexEntry, right: CodexEntry, phaseId: string, open: boolean;
let request: Parameters<typeof classifyRelations>[0];
const release: (() => Promise<unknown>)[] = [];
function snapshot() {
  return {
    entries: [left, right],
    phases: [{ entryId: right.id, id: phaseId, contextModeOverride: null }],
  };
}

beforeEach(async () => {
  vi.resetAllMocks();
  publishCurrentProjectId("p");
  useWorkspaceStore.setState({ activeWorkspacePath: "work" });
  useGlobalHistoryStore.getState().clear();
  store().resetForProject();
  phases().resetForProject();
  left = entry("ミナ", "character");
  right = entry("都", "location");
  phaseId = crypto.randomUUID();
  open = true;
  useCodexStore.setState({
    filterType: "character",
    entries: [left],
    selectedEntry: right,
    completionTargets: [left, right],
    completionTargetsProjectId: "p",
  });
  io.entries.mockResolvedValue([left]);
  io.targets.mockImplementation(() => structuredClone([right, left]));
  io.snapshot.mockImplementation(snapshot);
  io.update.mockImplementation(async (_project, _id, patch) => ({
    ...right,
    ...patch,
    version: 2,
    __writeReceipt: receipt,
  }));
  io.relations.mockResolvedValue([
    {
      id: "edge",
      fromCodexId: left.id,
      toCodexId: right.id,
      label: "出身",
      version: 1,
      category: null,
    },
  ]);
  io.audit.mockImplementation(async (input) => ({
    ...input,
    executionId: "exec",
  }));
  io.send.mockResolvedValue({
    blocks: [{ type: "text", content: '{"assignments":[]}' }],
    stopReason: "end_turn",
    inputTokens: 5,
    outputTokens: 3,
  });
  request = {
    projectId: "p",
    preview: await previewRelations("p", new Set()),
    omitNames: new Set(),
    omitCategories: new Set(),
    isOpen: () => open,
  };
});
afterEach(async () => {
  for (const finish of release.splice(0)) await finish();
  useGlobalHistoryStore.getState().clear();
  publishCurrentProjectId(null);
});

function pause(
  mock: typeof io.update,
  start: () => Promise<unknown>,
  value: unknown,
) {
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mock.mockImplementationOnce(async () => {
    await wait;
    return value;
  });
  const pending = start();
  const end = () => {
    finish();
    return pending;
  };
  release.push(end);
  return end;
}
const saveEntry = () => store().update(right.id, { contextMode: "hidden" });
const savePhase = () =>
  phases().updatePhase(
    phaseId,
    { contextModeOverride: "hidden" },
    { baseVersion: 1 },
  );
const reload = () => store().loadEntries({ afterWrite: () => true });
function duringAudit(change: () => unknown) {
  io.audit.mockImplementationOnce(async (input) => {
    await change();
    return { ...input, executionId: "exec" };
  });
}
async function check(
  kind: "result" | "changed" | "confirmationFailed" | "stopped",
  audited = kind === "result" || kind === "changed",
) {
  const output = await classifyRelations(request);
  expect(output.kind).toBe(kind);
  if (kind === "changed")
    expect(output).toMatchObject({ namesChanged: false, routeChanged: false });
  expect(io.send).toHaveBeenCalledTimes(Number(kind === "result"));
  expect(io.audit).toHaveBeenCalledTimes(Number(audited));
  expect(io.cancel).toHaveBeenCalledTimes(
    Number(audited && kind === "changed"),
  );
}

it.each([
  ["名前", { name: "王都" }],
  ["別名", { aliases: '["王都"]' }],
] as const)("送信前の確認：項目の%s", async (_, patch) => {
  duringAudit(() => store().update(right.id, patch));
  await check("changed");
  expect(io.update).toHaveBeenCalledTimes(1);
  expect(store().entries).toEqual([left]);
});

it("送信前の確認：項目の公開設定", async () => {
  io.targets.mockResolvedValue([{ ...right, contextMode: "always" }, left]);
  duringAudit(reload);
  await check("changed");
});

it("送信前の確認：項目の保存状態", async () => {
  pause(io.update, saveEntry, {
    ...right,
    contextMode: "hidden",
    __writeReceipt: receipt,
  });
  expect(io.update).toHaveBeenCalledTimes(1);
  await check("confirmationFailed");
  expect(io.snapshot).toHaveBeenCalledTimes(1);
});

it("送信前の確認：項目の保存回数", async () => {
  io.snapshot.mockImplementationOnce(async () => {
    io.update.mockResolvedValueOnce({
      ...right,
      version: 2,
      __writeReceipt: receipt,
    });
    await saveEntry();
    return snapshot();
  });
  await check("confirmationFailed");
  expect(io.update).toHaveBeenCalledTimes(1);
});

it.each(["項目", "時期"])("監査時の確認：%sの保存状態", async (target) => {
  duringAudit(() => {
    if (target === "項目")
      pause(io.update, saveEntry, {
        ...right,
        contextMode: "hidden",
        __writeReceipt: receipt,
      });
    else pause(io.updatePhase, savePhase, undefined);
  });
  await check("changed");
  expect(target === "項目" ? io.update : io.updatePhase).toHaveBeenCalledTimes(
    1,
  );
});

it.each(["確認待ち", "初回"])("項目の再取得：%sの読取エラー", async (mode) => {
  if (mode === "確認待ち") markEntryUnverified(right.id);
  else useCodexStore.setState({ completionTargetsProjectId: null });
  io.targets.mockRejectedValueOnce(new Error());
  await check("confirmationFailed");
  expect(io.targets).toHaveBeenCalledTimes(1);
});

it("送信前の確認：項目の確認待ち", async () => {
  markEntryUnverified(right.id);
  io.snapshot.mockImplementationOnce(() => {
    markEntryUnverified(right.id);
    return snapshot();
  });
  await check("confirmationFailed");
  expect(io.targets).toHaveBeenCalledTimes(1);
  expect(io.snapshot).toHaveBeenCalledTimes(2);
});

it.each(["保存状態", "確認待ち", "保存回数"])(
  "送信前の確認：時期の%s",
  async (mode) => {
    if (mode === "保存状態") pause(io.updatePhase, savePhase, undefined);
    if (mode === "確認待ち") {
      io.updatePhase.mockRejectedValueOnce(
        new PhaseEntryWriteUnverifiedError(phaseId, 2, new Error()),
      );
      await savePhase();
    }
    if (mode === "保存回数") {
      io.snapshot.mockImplementationOnce(async () => {
        io.updatePhase.mockRejectedValueOnce(
          new PhaseVersionConflictError(phaseId),
        );
        await savePhase();
        return snapshot();
      });
    }
    await check("confirmationFailed");
    expect(io.updatePhase).toHaveBeenCalledTimes(1);
    expect(io.snapshot).toHaveBeenCalledTimes(2);
    expect(io.targets).not.toHaveBeenCalled();
  },
);

it("送信前の確認：読取対象の項目", async () => {
  const extra = entry("港", "location");
  markEntryUnverified(extra.id);
  io.snapshot.mockResolvedValueOnce({
    ...snapshot(),
    entries: [left, right, extra],
  });
  await check("confirmationFailed");
  expect(io.targets).not.toHaveBeenCalled();
});
it("送信前の確認：表示中の時期", async () => {
  const id = crypto.randomUUID();
  markPhaseUnverified(id);
  usePhaseStore.setState({
    phasesByEntry: {
      [right.id]: [{ id, entryId: right.id } as CodexEntryPhase],
    },
  });
  await check("confirmationFailed");
  expect(io.snapshot).toHaveBeenCalledTimes(1);
});
it("監査時の確認：項目の件数の減少", async () => {
  io.targets.mockResolvedValue([left]);
  duringAudit(reload);
  await check("changed");
});

it("監査時の確認：一覧の読込状態", async () => {
  duringAudit(() => {
    pause(io.targets, reload, [left, right]);
  });
  await check("changed");
});
it("再確認時の作品の照合", async () => {
  duringAudit(() => {
    markEntryUnverified(right.id);
    io.snapshot.mockImplementationOnce(() => {
      publishCurrentProjectId("other");
      throw new Error();
    });
  });
  expect(await classifyRelations(request)).toEqual({ kind: "stopped" });
  expect(io.send).not.toHaveBeenCalled();
  expect(io.cancel).toHaveBeenCalledTimes(1);
});

it("監査時の確認：同じ一覧の並び順", async () => {
  duringAudit(reload);
  await check("result");
  expect(io.targets).toHaveBeenCalledTimes(1);
});

it("項目の再取得：検索の語と結果", async () => {
  io.search.mockResolvedValue([left]);
  await store().search("ミナ");
  useCodexStore.setState({ completionTargetsProjectId: null });
  await check("result");
  expect(io.targets).toHaveBeenCalledTimes(1);
  expect(io.search).toHaveBeenCalledTimes(2);
  expect(io.entries).not.toHaveBeenCalled();
  expect(store().searchQuery).toBe("ミナ");
  expect(store().entries).toEqual([left]);
});

it.each(["画面", "作品"])("項目の再取得：%sの照合", async (mode) => {
  useCodexStore.setState({ completionTargetsProjectId: null });
  io.targets.mockImplementationOnce(async () => {
    if (mode === "画面") open = false;
    else publishCurrentProjectId("other");
    return [left, right];
  });
  await check("stopped");
  expect(io.targets).toHaveBeenCalledTimes(1);
});

it("送信前の確認：時期の一覧", async () => {
  const error = new PhaseEntryWriteUnverifiedError(phaseId, 1, new Error());
  io.createPhase.mockRejectedValueOnce(error);
  await expect(
    phases().createPhase({ entryId: right.id, label: "前期" }),
  ).rejects.toBe(error);
  await check("confirmationFailed");
  expect(io.targets).not.toHaveBeenCalled();
});

it("送信前の確認：項目の件数", async () => {
  io.create.mockImplementation(async (data) => ({
    ...entry("村", "location"),
    ...data,
    __writeReceipt: receipt,
  }));
  duringAudit(() => store().create({ name: "村", type: "location" }));
  await check("changed");
  expect(store().entries).toEqual([left]);
  expect(store().completionTargets).toHaveLength(3);
});

it("項目の再取得：確認の完了", async () => {
  markEntryUnverified(right.id);
  await check("result");
  expect(io.targets).toHaveBeenCalledTimes(1);
  expect(isEntryUnverified(right.id)).toBe(false);
});

it.each(["名前", "読込状態"])("一覧の照合：項目の%s", async (mode) => {
  io.snapshot.mockImplementationOnce(async () => {
    if (mode === "名前") await store().update(right.id, { name: "王都" });
    else pause(io.targets, reload, [left, right]);
    return snapshot();
  });
  await check("changed", false);
});
