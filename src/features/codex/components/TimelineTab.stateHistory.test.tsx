// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import type { CodexEntryPhase } from "../phaseApi";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { TimelineTab } from "./TimelineTab";

// 旗は試験の中で切り替える。年表タブは定数を直接読むので、getter で今の値を返す。
const flag = vi.hoisted(() => ({ enabled: false }));
vi.mock("../stateHistoryAvailability", () => ({
  get CODEX_STATE_HISTORY_UI_ENABLED() {
    return flag.enabled;
  },
}));

vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

vi.mock("@/application/project/currentProjectAuthority", () => ({
  getCurrentProjectId: () => "project-1",
  subscribeCurrentProjectChange: () => () => false,
}));

const mockPhaseState = {
  phasesByEntry: {} as Record<string, CodexEntryPhase[]>,
  globalSceneOrder: new Map<string, number>(),
  sceneTimeIndex: buildSceneTimeIndex([]),
  resolutionMode: "auto" as "reading" | "story" | "auto",
  loadPhasesForEntry: vi.fn().mockResolvedValue(undefined),
  deletePhase: vi.fn().mockResolvedValue(undefined),
  createPhase: vi.fn(),
  updatePhase: vi.fn(),
};

vi.mock("../phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: Object.assign(
    (selector: (s: typeof mockPhaseState) => unknown) =>
      selector(mockPhaseState),
    { getState: () => mockPhaseState },
  ),
}));

const mockTreeState = { nodes: [], activeSceneId: "" };

vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: Object.assign(
    (selector: (s: typeof mockTreeState) => unknown) => selector(mockTreeState),
    { getState: () => mockTreeState },
  ),
}));

const invokeMock = vi.mocked(invoke);

const mockEntry: CodexEntry = {
  id: "entry-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "アリス",
  summary: "主人公",
  content: "{}",
  icon: null,
  aliases: "[]",
  excludedAliases: "[]",
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-01T00:00:00Z",
};

beforeEach(async () => {
  await i18next.changeLanguage("ja");
  flag.enabled = false;
  // 時期の一覧が読めていれば、年表タブは骨組み（読み込み中）を出さずに本体を描く。
  mockPhaseState.phasesByEntry = { "entry-1": [] };
  // 作業場が無い間は読まないので、作業場を開いた状態にしておく。
  setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 1 });
  invokeMock.mockReset();
  invokeMock.mockResolvedValue({ items: [], nextCursor: null });
  mockPhaseState.loadPhasesForEntry = vi.fn().mockResolvedValue(undefined);
});

describe("年表タブの変化の履歴の節（旗）", () => {
  // 節の module を先に読んでおく。遅延の読込みが解けた後でも描かれないことを確かめるため。
  beforeAll(async () => {
    await import("./StateHistorySection");
  });

  it("draws no history section and requests no history while the flag is closed", async () => {
    flag.enabled = false;

    render(<TimelineTab entry={mockEntry} />);
    // 旗を無視する誤りなら、遅延の節はここまでに描かれる。同期の確認では見逃すので、少し待つ。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.queryByRole("heading", { name: "変化の履歴" })).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "codex_state_history_list",
      expect.anything(),
    );
    cleanup();
  });

  it("draws the history section under the timeline and reads the entry once the flag is open", async () => {
    flag.enabled = true;

    render(<TimelineTab entry={mockEntry} />);

    // 節は lazy に読むので、最初の読込みは既定の 1 秒より長くかかりうる。
    expect(
      await screen.findByRole(
        "heading",
        { name: "変化の履歴" },
        { timeout: 8000 },
      ),
    ).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith(
      "codex_state_history_list",
      expect.objectContaining({ entryId: "entry-1", includeDeleted: false }),
    );
    cleanup();
  });

  // 時期が 1 件ある本体の枝にも節が出ることを確かめる（空の枝だけでは、本体の枝の欠落を見逃す）。
  it("keeps the history section under a timeline that already has a phase", async () => {
    flag.enabled = true;
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        {
          id: "phase-1",
          entryId: "entry-1",
          label: "出会い",
          anchorNodeId: "scene-1",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: null,
          version: 0,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        },
      ],
    };

    render(<TimelineTab entry={mockEntry} />);

    expect(
      await screen.findByRole(
        "heading",
        { name: "変化の履歴" },
        { timeout: 8000 },
      ),
    ).toBeTruthy();
    // 時期の空状態ではなく本体の枝で描かれたことを、空状態の文言が無いことで確かめる。
    expect(screen.queryByText(i18next.t("codex.timeline.noPhases"))).toBeNull();
    cleanup();
  }, 30_000);

  // 時期が 1 件ある本体の枝でも、旗が閉じている間は節を描かず、読みにも行かない。
  it("draws no history section with a phase while the flag is closed", async () => {
    flag.enabled = false;
    mockPhaseState.phasesByEntry = {
      "entry-1": [
        {
          id: "phase-1",
          entryId: "entry-1",
          label: "出会い",
          anchorNodeId: "scene-1",
          summaryOverride: null,
          contentOverride: null,
          contextModeOverride: null,
          version: 0,
          createdAt: "2024-01-01T00:00:00Z",
          updatedAt: "2024-01-01T00:00:00Z",
        },
      ],
    };

    render(<TimelineTab entry={mockEntry} />);
    // 遅延の読込みが解けてから確かめる（同期の確認では見逃す）。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.queryByRole("heading", { name: "変化の履歴" })).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith(
      "codex_state_history_list",
      expect.anything(),
    );
    cleanup();
  });
});
