import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { listCodexEntries, type CodexEntry } from "@/features/codex/api";
import { useCodexStore } from "@/features/codex/codexStore";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { executeTool } from "./toolExecutors";

vi.mock("@/lib/tauri", async (original) => ({
  ...(await original<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));
vi.mock("@/features/codex/api", () => ({
  listCodexEntries: vi.fn(),
  listCodexMatchTargets: async () => [],
}));
vi.mock("@/features/codex/typeApi", () => ({ listCodexTypes: async () => [] }));
vi.mock("@/features/codex/version", () => ({
  getCodexEntryVersion: async () => 1,
}));
vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));
vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleCodexIndex: vi.fn(),
}));
vi.mock("@/features/ime/scheduler", () => ({
  scheduleImeExportRefresh: vi.fn(),
}));
vi.mock("@/features/concurrency/documentWriteNotification", () => ({
  notifySameRendererDocumentWrite: vi.fn(),
}));

const old: CodexEntry = {
  id: "row",
  projectId: "project",
  name: "旧",
  type: "place",
  version: 1,
  parentId: null,
  summary: null,
  content: "{}",
  icon: null,
  aliases: null,
  excludedAliases: null,
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
};
const fresh = { ...old, name: "新", version: 2 };
const list = vi.mocked(listCodexEntries);
const grant = {
  capability: "cap",
  executionId: "exec",
  chatMessageId: "message",
  mainOwnedProvenanceId: "audit",
};

beforeEach(() => {
  publishCurrentProjectId(old.projectId);
  setCurrentWorkspaceIdentity({ path: "/fixture", openRevision: 1 });
  useCodexStore.setState({ entries: [old] });
  vi.mocked(invoke).mockReset().mockResolvedValue({
    entityId: old.id,
    undoJournalId: "journal",
    version: 2,
  });
  list.mockReset();
});
afterEach(() => {
  useCodexStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  publishCurrentProjectId(null);
  setCurrentWorkspaceIdentity(null);
});

describe.each(["create_codex_entry", "update_codex_entry"] as const)(
  "%s の確定後の反映",
  (name) => {
    const run = (record = true) =>
      executeTool(
        name,
        "call",
        name === "create_codex_entry"
          ? { type: old.type, name: fresh.name }
          : { id: old.id, name: fresh.name },
        grant,
        { includeSourceBasis: record },
      );

    function checkCommit() {
      expect(invoke).toHaveBeenCalledExactlyOnceWith(
        name === "create_codex_entry"
          ? "agent_codex_create"
          : "agent_codex_update",
        expect.anything(),
      );
      expect(
        useGlobalHistoryStore.getState().past.map((c) => c.operationId),
      ).toEqual(["journal"]);
    }
    function checkFailure(result: Awaited<ReturnType<typeof run>>) {
      expect(result.error).toBeTruthy();
      expect(result.content).toBeNull();
      expect(result.tokensUsed).toBe(0);
      expect(result).not.toHaveProperty("exposure");
    }

    it.each([true, false])(
      "一覧取得失敗で古い行が残っても記録の証拠にしない（記録 %s）",
      async (record) => {
        list.mockRejectedValueOnce(new Error("一覧失敗"));
        const result = await run(record);
        expect(list).toHaveBeenCalledTimes(1);
        expect(useCodexStore.getState().entries).toEqual([old]);
        checkCommit();
        if (record) checkFailure(result);
        else {
          expect(result.error).toBeUndefined();
          expect(result.content).toEqual({
            id: old.id,
            name: old.name,
            type: old.type,
          });
          expect(result).not.toHaveProperty("exposure");
        }
      },
    );

    it("別の更新が同じ ID を一覧に戻しても、この再読込が対象を含まなければ通知しない", async () => {
      const applied: CodexEntry[] = [];
      list.mockResolvedValueOnce(applied);
      const stop = useCodexStore.subscribe(({ entries }) => {
        if (entries === applied) useCodexStore.setState({ entries: [old] });
      });
      try {
        const result = await run();
        checkCommit();
        checkFailure(result);
      } finally {
        stop();
      }
    });

    it("確定前から進行中の読取りに相乗りしない", async () => {
      let release!: (rows: CodexEntry[]) => void;
      list
        .mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        )
        .mockResolvedValueOnce([fresh]);
      const earlier = useCodexStore.getState().ensureEntriesLoaded();
      const pending = run();
      try {
        await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      } finally {
        release([old]);
        await earlier;
        await pending;
      }
      const result = await pending;
      checkCommit();
      expect(list).toHaveBeenCalledTimes(2);
      expect(useCodexStore.getState().entries).toEqual([fresh]);
      expect(result.exposure).toEqual([]);
      expect(result.error).toBeUndefined();
    });

    it("後発の絞り込みに抜かれた再読込は受領通知にならない", async () => {
      let release!: (rows: CodexEntry[]) => void;
      list
        .mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        )
        .mockResolvedValueOnce([old]);
      const pending = run();
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await useCodexStore.getState().setFilterType(old.type);
      release([fresh]);
      const result = await pending;
      expect(useCodexStore.getState().entries).toEqual([old]);
      checkCommit();
      checkFailure(result);
    });
  },
);
