import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isCurrentWorkspaceIdentity,
  setCurrentWorkspaceIdentity,
} from "@/runtime/workspaceIdentity";
import {
  resetCodexStructureExtractionStoreForTests,
  useCodexStructureExtractionStore,
  type CodexStructureExtractionReviewProjection,
} from "../codexStructureExtractionStore";
import {
  captureReapplyScope,
  useReapplyLedgerStore,
  workspaceKey,
} from "./reapplyLedgerStore";
import { reapplyRuleRevisions } from "./reapplyRuleRevisions";

const mocks = vi.hoisted(() => ({
  reapply: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("../identityCorrectionApi", () => ({
  reapplyIdentityCorrectionRule: mocks.reapply,
}));
vi.mock("@/features/settings/api", () => ({
  getProjectSetting: mocks.read,
  setProjectSetting: mocks.write,
  deleteProjectSetting: mocks.remove,
}));

const workspace = { path: "/ws", openRevision: 1 };
const key = workspaceKey("p", workspace.path);
const change = () =>
  setCurrentWorkspaceIdentity({ ...workspace, openRevision: 2 });
const isCurrent = () => isCurrentWorkspaceIdentity(workspace);
const entries = [
  { id: "first", kind: "learn" },
  { id: "second", kind: "learn" },
] as const;
const review = () => useCodexStructureExtractionStore.getState();
const ledger = () => useReapplyLedgerStore.getState();
const skipped = { summaries: {}, failed: false, reloadFailed: false };
const applied = { counts: { bound: 1, restored: 0, unbound: 0 } };

describe("reapplyRuleRevisions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    setCurrentWorkspaceIdentity(workspace);
    resetCodexStructureExtractionStoreForTests();
    review().setProjection({
      projectId: "p",
      runId: "run",
      workspacePath: workspace.path,
      openRevision: workspace.openRevision,
      proposals: [],
    } as unknown as CodexStructureExtractionReviewProjection);
    useReapplyLedgerStore.setState({ busy: {}, pending: { [key]: entries } });
    mocks.read.mockResolvedValue(JSON.stringify(entries));
    mocks.reapply.mockResolvedValue(applied);
  });
  afterEach(() => setCurrentWorkspaceIdentity(null));

  it("最初の版の前に替わっていれば何も当てず、画面を保つ", async () => {
    change();
    const result = await reapplyRuleRevisions("p", entries, { isCurrent });
    expect(mocks.reapply).not.toHaveBeenCalled();
    expect(review().projection).not.toBeNull();
    expect(result).toEqual(skipped);
    expect(ledger().busy[key]).toBe(false);
  });

  it.each(["当て直し", "控えの読み", "控えの書き"])(
    "%sの間に替わったら、次の版を当てず、結果も失敗も出さない",
    async (step) => {
      if (step === "当て直し")
        mocks.reapply.mockImplementationOnce(async () => {
          change();
          return applied;
        });
      if (step === "控えの読み")
        mocks.read.mockImplementationOnce(async () => {
          change();
          return JSON.stringify(entries);
        });
      if (step === "控えの書き") mocks.write.mockImplementationOnce(change);
      const refreshReview = vi.fn();
      const result = await reapplyRuleRevisions("p", entries, {
        isCurrent,
        refreshReview,
      });
      expect(mocks.reapply).toHaveBeenCalledExactlyOnceWith("p", "first");
      expect(mocks.write).toHaveBeenCalledTimes(step === "控えの書き" ? 1 : 0);
      expect(mocks.remove).not.toHaveBeenCalled();
      expect(ledger().pending[key]).toContainEqual(entries[1]);
      if (step === "当て直し") expect(ledger().pending[key]).toEqual(entries);
      expect(refreshReview).not.toHaveBeenCalled();
      expect(result).toEqual(skipped);
      expect(ledger().busy[key]).toBe(false);
    },
  );

  it.each(["追加", "削除"])(
    "控えの%s中に解析だけ替わっても作品設定を一度更新する",
    async (operation) => {
      mocks.read.mockImplementationOnce(async () => {
        review().setProjection({ ...review().projection!, runId: "other" });
        return JSON.stringify(entries);
      });
      const scope = captureReapplyScope("p")!;
      if (operation === "追加") await ledger().add(scope, "third", "learn");
      else await ledger().remove(scope, "first");
      expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
        "p",
        expect.any(String),
        JSON.stringify(
          operation === "追加"
            ? [...entries, { id: "third", kind: "learn" }]
            : [entries[1]],
        ),
      );
    },
  );

  it.each(["開く", "選び直す"])(
    "撤回の当て直し中に確認画面を%s場合も、完了時に捨てる",
    async (step) => {
      const before = review().projection!;
      if (step === "開く") review().clearProjection();
      mocks.reapply.mockImplementationOnce(async () => {
        review().setProjection({ ...before, runId: "other" });
        return applied;
      });
      await reapplyRuleRevisions("p", [{ id: "retired", kind: "retire" }]);
      expect(review().projection).toBeNull();
      expect(ledger().busy[key]).toBe(false);
    },
  );

  it("控えを追加するための読みの途中で替わったら作品設定に書かない", async () => {
    mocks.read.mockImplementationOnce(async () => {
      change();
      return null;
    });
    await ledger().add(captureReapplyScope("p")!, "third", "learn");
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it.each(["作業場", "版", "path", "作品", "解析"])(
    "確認画面を読み直す間に%sが替わったら、失敗しても画面を保つ",
    async (step) => {
      const refreshReview = async () => {
        const before = review().projection!;
        if (step === "作業場") change();
        review().setProjection({
          ...before,
          openRevision: step === "版" ? 2 : before.openRevision,
          workspacePath: step === "path" ? "/other" : before.workspacePath,
          projectId: step === "作品" ? "other" : before.projectId,
          runId: step === "解析" ? "other" : before.runId,
        });
        throw new Error("reload");
      };
      const result = await reapplyRuleRevisions("p", entries, {
        isCurrent,
        refreshReview,
      });
      expect(review().projection).not.toBeNull();
      expect(result).toEqual(skipped);
    },
  );
});
