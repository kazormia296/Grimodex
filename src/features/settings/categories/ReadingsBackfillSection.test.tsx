// @vitest-environment happy-dom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReadingsBackfillSection } from "./ReadingsBackfillSection";
import {
  getCodexEntry,
  listCodexEntriesForReadings,
  updateCodexEntry,
} from "@/features/codex/api";
import { inferReadings } from "@/features/codex/codexYomi";
import { listCodexTypes } from "@/features/codex/typeApi";
import { attachWrittenVersion } from "@/features/codex/writtenVersion";
import { announceOwnWrite } from "@/features/codex/announceOwnWrite";
import { CodexEntryWriteUnverifiedError } from "@/features/codex/entryExclusion";
import { toast } from "sonner";

const { storeState } = vi.hoisted(() => ({
  storeState: {
    projectId: "project-1",
    entries: [] as unknown[],
    loadEntries:
      vi.fn<(options?: { afterWrite?: () => boolean }) => Promise<void>>(),
    selectedEntry: null as {
      id: string;
      version: number;
      projectId: string;
    } | null,
    completionTargetsProjectId: "project-1",
    completionTargets: [] as { id: string }[],
    setSelectedEntry: vi.fn(),
    updateShownSelectedEntry: vi.fn(),
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("sonner", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => storeState.projectId,
}));

vi.mock("@/features/ai-policy/policyGuard", () => ({
  blockIfPolicyOff: () => false,
}));

vi.mock("@/features/settings/settingsStore", () => ({
  useSettingsStore: (
    selector: (state: { projectLanguage: string }) => unknown,
  ) => selector({ projectLanguage: "ja" }),
}));

vi.mock("@/features/codex/api", () => ({
  getCodexEntry: vi.fn(),
  listCodexEntriesForReadings: vi.fn(),
  updateCodexEntry: vi.fn(),
}));

vi.mock("@/features/codex/codexYomi", () => ({
  inferReadings: vi.fn(),
  listYomiHiddenIds: vi.fn(async () => new Set<string>()),
  YOMI_MAX_ENTRIES: 20,
}));

vi.mock("@/features/codex/typeApi", () => ({
  listCodexTypes: vi.fn(),
}));

vi.mock("@/features/codex/announceOwnWrite", () => ({
  announceOwnWrite: vi.fn(),
}));

vi.mock("@/features/codex/codexStore", () => ({
  useCodexStore: { getState: () => storeState },
}));

describe("ReadingsBackfillSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeState.projectId = "project-1";
    storeState.entries = [];
    storeState.selectedEntry = null;
    storeState.completionTargets = [{ id: "entry-1" }];
    storeState.updateShownSelectedEntry.mockImplementation((row) => {
      storeState.selectedEntry = row;
    });
    storeState.loadEntries.mockResolvedValue(undefined);
    vi.mocked(listCodexEntriesForReadings).mockResolvedValue([
      {
        id: "entry-1",
        type: "character",
        name: "刹那",
        aliases: null,
        readings: null,
        contextMode: "mentioned",
      },
    ]);
    vi.mocked(listCodexTypes).mockResolvedValue([
      { slug: "character", label: "人物" },
    ] as never);
    vi.mocked(inferReadings).mockResolvedValue(
      new Map([["entry-1", [{ surface: "刹那", yomi: "せつな" }]]]),
    );
    vi.mocked(updateCodexEntry).mockResolvedValue({ id: "entry-1" } as never);
    vi.mocked(getCodexEntry).mockResolvedValue({
      projectId: "project-1",
      id: "entry-1",
      name: "刹那",
      aliases: null,
      readings: null,
      contextMode: "mentioned",
      version: 3,
    } as never);
  });

  afterEach(() => cleanup());

  it("Codex パネルが未表示でも書き込み後に全件照合キャッシュを再同期する", async () => {
    render(<ReadingsBackfillSection />);

    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    await waitFor(() => expect(updateCodexEntry).toHaveBeenCalledTimes(1));
    // 保存は、保存の直前に読み直した版（3）を baseVersion で渡す。
    expect(vi.mocked(updateCodexEntry).mock.calls[0]?.[3]).toEqual({
      baseVersion: 3,
    });
    expect(storeState.entries).toEqual([]);
    expect(storeState.loadEntries).toHaveBeenCalledTimes(1);
  });

  it("書き込み後の読み直しは、進行中の一覧に相乗りせず、書いた後の一覧を読む（絞り込みの扱いは保つ）", async () => {
    render(<ReadingsBackfillSection />);

    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    await waitFor(() =>
      expect(storeState.loadEntries).toHaveBeenCalledTimes(1),
    );
    const options = storeState.loadEntries.mock.calls[0]?.[0];
    // 書込みの後の一覧を読む口（afterWrite）を渡す。読んでいる間に項目が変わったら、読んだ結果は捨てられる。
    expect(options?.afterWrite?.()).toBe(true);
  });

  it("書いた後の読み取りが失敗した読みは、保存できなかった件数に数えず、成功の文は出さない", async () => {
    vi.mocked(listCodexEntriesForReadings).mockResolvedValue([
      {
        id: "entry-1",
        type: "character",
        name: "刹那",
        aliases: null,
        readings: null,
        contextMode: "mentioned",
      },
      {
        id: "entry-2",
        type: "character",
        name: "霧雨",
        aliases: null,
        readings: null,
        contextMode: "mentioned",
      },
    ] as never);
    vi.mocked(inferReadings).mockResolvedValue(
      new Map([
        ["entry-1", [{ surface: "刹那", yomi: "せつな" }]],
        ["entry-2", [{ surface: "霧雨", yomi: "きりさめ" }]],
      ]),
    );
    // entry-2 は、保存の応答が失敗し、その後の読み直し（二回目の読み）も失敗する。
    const reads = new Map<string, number>();
    vi.mocked(getCodexEntry).mockImplementation(async (_projectId, id) => {
      const n = (reads.get(id) ?? 0) + 1;
      reads.set(id, n);
      if (id === "entry-2" && n === 2) throw new Error("read failed");
      return {
        id,
        name: id === "entry-1" ? "刹那" : "霧雨",
        aliases: null,
        readings: null,
        contextMode: "mentioned",
        version: 3,
      } as never;
    });
    vi.mocked(updateCodexEntry).mockImplementation(async (_projectId, id) => {
      if (id === "entry-2") throw new Error("save failed");
      return attachWrittenVersion({ id, version: 4 }, 4) as never;
    });

    render(<ReadingsBackfillSection />);
    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    // 書けた 1 件は映すが、確かめられなかった 1 件は保存できなかった件数に入れず、成功の文も出さない。
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith(
      "codex.readings.backfillInterrupted",
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("保存の直前と連続する版だけを知らせる", async () => {
    const saved = attachWrittenVersion(
      { projectId: "project-1", id: "entry-1", version: 5 },
      5,
    );
    storeState.entries = [saved];
    vi.mocked(updateCodexEntry).mockResolvedValue(saved as never);
    render(<ReadingsBackfillSection />);
    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(vi.mocked(updateCodexEntry).mock.calls[0]?.[3]).toEqual({
      baseVersion: 3,
    });
    expect(announceOwnWrite).not.toHaveBeenCalled();
  });

  it.each(["確認", "一覧の再読込"])(
    "%sで削除が分かった項目は表示を戻さず通知しない",
    async (when) => {
      storeState.selectedEntry = {
        projectId: "project-1",
        id: "entry-1",
        version: when === "確認" ? 4 : 3,
      };
      if (when === "一覧の再読込") storeState.completionTargets = [];
      vi.mocked(updateCodexEntry).mockImplementationOnce(async () => {
        if (when === "確認")
          vi.mocked(getCodexEntry).mockResolvedValueOnce(undefined);
        else
          vi.mocked(getCodexEntry).mockRejectedValueOnce(
            new Error("read failed"),
          );
        throw new CodexEntryWriteUnverifiedError(
          "entry-1",
          4,
          new Error("read failed"),
        );
      });
      render(<ReadingsBackfillSection />);
      fireEvent.click(screen.getByTestId("readings-backfill-run"));

      await waitFor(() =>
        expect(storeState.loadEntries).toHaveBeenCalledOnce(),
      );
      expect(storeState.updateShownSelectedEntry).not.toHaveBeenCalled();
      expect(announceOwnWrite).not.toHaveBeenCalled();
      expect(updateCodexEntry).toHaveBeenCalledOnce();
    },
  );

  it("確認も一覧も読めない時は書いた版と読みを知らせ、再読込で別作品に持ち越さない", async () => {
    storeState.selectedEntry = {
      projectId: "project-1",
      id: "entry-1",
      version: 3,
    };
    storeState.loadEntries.mockRejectedValue(new Error("list failed"));
    vi.mocked(updateCodexEntry).mockImplementationOnce(async () => {
      vi.mocked(getCodexEntry).mockRejectedValueOnce(new Error("read failed"));
      throw new CodexEntryWriteUnverifiedError(
        "entry-1",
        4,
        new Error("read failed"),
      );
    });
    render(<ReadingsBackfillSection />);
    const run = screen.getByTestId("readings-backfill-run");
    fireEvent.click(run);
    await waitFor(() =>
      expect(run).toHaveTextContent("codex.readings.backfillReload"),
    );
    expect(storeState.selectedEntry).toMatchObject({
      version: 4,
      readings: '{"刹那":["せつな"]}',
    });
    expect(announceOwnWrite).toHaveBeenCalledWith("codex", "entry-1", 4);
    expect(toast.success).not.toHaveBeenCalled();

    storeState.projectId = "project-2";
    storeState.selectedEntry = {
      projectId: "project-2",
      id: "entry-1",
      version: 4,
    };
    storeState.loadEntries.mockResolvedValue(undefined);
    fireEvent.click(run);
    await waitFor(() =>
      expect(run).toHaveTextContent("codex.readings.backfillRun"),
    );
    expect(announceOwnWrite).toHaveBeenCalledOnce();
    expect(updateCodexEntry).toHaveBeenCalledOnce();
  });

  it("別作品の同じ ID・版の選択行には通知しない", async () => {
    storeState.selectedEntry = {
      projectId: "project-2",
      id: "entry-1",
      version: 4,
    };
    vi.mocked(updateCodexEntry).mockResolvedValueOnce(
      attachWrittenVersion(
        { projectId: "project-1", id: "entry-1", version: 4 },
        4,
      ) as never,
    );
    render(<ReadingsBackfillSection />);
    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(storeState.updateShownSelectedEntry).not.toHaveBeenCalled();
    expect(announceOwnWrite).not.toHaveBeenCalled();
  });

  it("選択中の行が絞り込みの外にあっても、版が新しい選択中の行を残す", async () => {
    storeState.selectedEntry = {
      projectId: "project-1",
      id: "entry-1",
      version: 5,
    };
    vi.mocked(updateCodexEntry).mockResolvedValue(
      attachWrittenVersion(
        {
          projectId: "project-1",
          id: "entry-1",
          name: "刹那",
          aliases: null,
          readings: "{}",
          version: 4,
        },
        4,
      ) as never,
    );

    render(<ReadingsBackfillSection />);
    fireEvent.click(screen.getByTestId("readings-backfill-run"));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(storeState.updateShownSelectedEntry).not.toHaveBeenCalled();
    expect(announceOwnWrite).not.toHaveBeenCalled();
    expect(storeState.setSelectedEntry).not.toHaveBeenCalledWith(
      expect.objectContaining({ version: 4 }),
    );
  });
});
