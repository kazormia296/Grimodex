// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import { makeNodeData } from "@/test-utils/nodeFixture";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { updatePhase, type CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { attachWrittenVersion } from "../writtenVersion";
import { DetailsTab } from "./DetailsTab";

vi.mock("./CodexContentEditor", () => ({ CodexContentEditor: () => null }));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./PhaseIndicator", () => ({ PhaseIndicator: () => null }));
const phaseRead = vi.hoisted(() => ({ row: null as CodexEntryPhase | null }));

vi.mock("../phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phaseApi")>()),
  getPhase: async (id: string) =>
    phaseRead.row?.id === id ? phaseRead.row : undefined,
  updatePhase: vi.fn(),
}));

const scene = makeNodeData({ id: "scene-1" });
const entry: CodexEntry = {
  id: "entry-1",
  projectId: scene.projectId,
  parentId: null,
  type: "character",
  name: "項目",
  summary: "Base",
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
  version: 0,
  createdAt: scene.createdAt,
  updatedAt: scene.updatedAt,
};
const phase: CodexEntryPhase = {
  id: "phase-1",
  entryId: entry.id,
  label: "Phase",
  anchorNodeId: scene.id,
  summaryOverride: "元の概要",
  contentOverride: null,
  contextModeOverride: null,
  version: 3,
  createdAt: scene.createdAt,
  updatedAt: scene.updatedAt,
};
const initialTree = useTreeStore.getState();
const initialPhases = usePhaseStore.getState();

beforeEach(() => {
  phaseRead.row = phase;
  useTreeStore.setState({ nodes: [scene], activeSceneId: scene.id });
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([scene]),
    phasesByEntry: { [entry.id]: [phase] },
  });
  vi.mocked(updatePhase).mockReset();
});
afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  // 帯で止めた下書きは外れる時に預けられる。次の試験の欄へ戻さない。
  discardDetachedDrafts(`codex-phase:${entry.id}:${phase.id}:summary`);
  vi.restoreAllMocks();
  useTreeStore.setState(initialTree);
  usePhaseStore.setState(initialPhases);
  useExternalWriteStore.getState().clear();
});

function view() {
  return render(
    <DetailsTab
      entry={entry}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: entry.contextMode }}
      summary="Base"
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />,
  );
}
function summaryField() {
  return screen.getByRole("textbox");
}
/** 画面が持つ一覧の行の概要。書込みの返値で置き換わる。 */
function storedSummary() {
  return usePhaseStore.getState().phasesByEntry[entry.id]?.[0]?.summaryOverride;
}
async function typeSummary(value: string) {
  fireEvent.change(summaryField(), { target: { value } });
  await act(async () => {
    try {
      await flushAllAutoSaves();
    } catch {
      // A rejected save is surfaced by the conflict assertions in these cases.
    }
  });
}
it("同じ書込み版では、読み直した概要を次の下書きの土台にする", async () => {
  view();
  vi.mocked(updatePhase)
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: summaryDocFromPlain("春"), version: 4 },
        4,
      ),
    )
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: "春夏", version: 5 },
        5,
      ),
    );
  await typeSummary("春");
  phaseRead.row = {
    ...phase,
    summaryOverride: summaryDocFromPlain("春"),
    version: 4,
  };
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
});

describe.each([
  ["版のみ異なる", { summaryOverride: "春", version: 5 }, 4],
  ["外の概要が異なる", { summaryOverride: "外の概要", version: 5 }, 4],
  [
    "出典 mark が異なる",
    {
      summaryOverride: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "春",
                marks: [{ type: "authorship", attrs: { source: "human" } }],
              },
            ],
          },
        ],
      }),
      version: 5,
    },
    4,
  ],
  ["旧平文と同じ値で版が進む", { summaryOverride: "春", version: 5 }, 4],
] as const)("返った版が異なる時: %s", (_name, returned, writtenVersion) => {
  it("外の値を維持して競合を知らせる", async () => {
    view();
    vi.mocked(updatePhase).mockResolvedValueOnce(
      attachWrittenVersion({ ...phase, ...returned }, writtenVersion),
    );
    await typeSummary("春");
    phaseRead.row = { ...phase, ...returned };
    await typeSummary("春夏");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(
      0,
    );
    expect(summaryField()).toHaveValue("春夏");
    expect(storedSummary()).toBe(returned.summaryOverride);
  });
});

it("返った版がない時は土台を進めず競合を知らせる", async () => {
  view();
  vi.mocked(updatePhase).mockResolvedValueOnce({
    ...phase,
    summaryOverride: "外の概要",
    version: 4,
  });
  await typeSummary("春");
  phaseRead.row = { ...phase, summaryOverride: "外の概要", version: 4 };
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(1);
  expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(0);
  expect(summaryField()).toHaveValue("春夏");
  expect(storedSummary()).toBe("外の概要");
});

it("保存の返事を待つ間に打ち足した下書きは、帯を出さずに続けて送る", async () => {
  view();
  const saved = summaryDocFromPlain("春");
  let reply!: () => void;
  vi.mocked(updatePhase)
    .mockImplementationOnce(
      () =>
        new Promise<CodexEntryPhase>((resolve) => {
          reply = () =>
            resolve(
              attachWrittenVersion(
                { ...phase, summaryOverride: saved, version: 4 },
                4,
              ),
            );
        }),
    )
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: "春夏", version: 5 },
        5,
      ),
    );
  fireEvent.change(summaryField(), { target: { value: "春" } });
  let flushing!: Promise<void>;
  act(() => {
    flushing = flushAllAutoSaves();
  });
  await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(1));
  phaseRead.row = { ...phase, summaryOverride: saved, version: 4 };
  fireEvent.change(summaryField(), { target: { value: "春夏" } });
  await act(async () => {
    reply();
    await flushing;
  });
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(updatePhase).toHaveBeenLastCalledWith(
    phase.id,
    { summaryOverride: "春夏" },
    expect.objectContaining({ baseVersion: 4 }),
  );
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
});

describe.each(["保存の返事を待つ間", "保存が返った後"] as const)(
  "版の違う保存で、%sに保存前の文へ打ち戻した下書き",
  (timing) => {
    it("帯で保持を選ぶと、打った文を送る", async () => {
      const outside = { ...phase, summaryOverride: "外の概要", version: 5 };
      const load = vi.fn(async () => {
        usePhaseStore.setState({ phasesByEntry: { [entry.id]: [outside] } });
      });
      usePhaseStore.setState({ loadPhasesForEntry: load });
      view();
      let reply!: () => void;
      vi.mocked(updatePhase)
        .mockImplementationOnce(
          () =>
            new Promise<CodexEntryPhase>((resolve) => {
              // 書込みが作った版（4）と、読み直した行の版（5）が違う返値。
              reply = () => resolve(attachWrittenVersion({ ...outside }, 4));
            }),
        )
        .mockResolvedValueOnce(
          attachWrittenVersion({ ...phase, version: 6 }, 6),
        );
      const deliver = (flushing: Promise<void>) =>
        act(async () => {
          reply();
          await flushing;
        });
      const typeBack = () =>
        fireEvent.change(summaryField(), { target: { value: "元の概要" } });

      fireEvent.change(summaryField(), { target: { value: "春" } });
      let flushing!: Promise<void>;
      act(() => {
        flushing = flushAllAutoSaves().catch(() => {});
      });
      await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(1));
      phaseRead.row = outside;
      if (timing === "保存が返った後") {
        await deliver(flushing);
        typeBack();
        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });
      } else {
        typeBack();
        await deliver(flushing);
      }
      expect(updatePhase).toHaveBeenCalledTimes(1);
      expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(
        0,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await waitFor(() =>
        expect(useExternalWriteStore.getState().conflicts).toHaveLength(0),
      );
      await act(async () => {
        await flushAllAutoSaves();
      });
      expect(load).toHaveBeenCalled();
      expect(updatePhase).toHaveBeenCalledTimes(2);
      expect(updatePhase).toHaveBeenLastCalledWith(
        phase.id,
        { summaryOverride: "元の概要" },
        expect.objectContaining({ baseVersion: 5 }),
      );
    });
  },
);
