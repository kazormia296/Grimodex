// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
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
vi.mock("../phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phaseApi")>()),
  getPhase: async (id: string) =>
    usePhaseStore.getState().phasesByEntry[entry.id]?.find((row) => row.id === id),
  updatePhase: vi.fn(),
}));

const scene = makeNodeData({ id: "scene-1" });
const entry: CodexEntry = {
  id: "entry-1", projectId: scene.projectId, parentId: null, type: "character",
  name: "項目", summary: "Base", content: "{}", icon: null, aliases: null,
  excludedAliases: null, readings: null, tagsCache: null, contextMode: "mentioned",
  childrenBudget: "compact", sourceChatMessageId: null, notes: null, version: 0,
  createdAt: scene.createdAt, updatedAt: scene.updatedAt,
};
const phase: CodexEntryPhase = {
  id: "phase-1", entryId: entry.id, label: "Phase", anchorNodeId: scene.id,
  summaryOverride: "元の概要", contentOverride: null, contextModeOverride: null,
  version: 3, createdAt: scene.createdAt, updatedAt: scene.updatedAt,
};
const initialTree = useTreeStore.getState();
const initialPhases = usePhaseStore.getState();

beforeEach(() => {
  useTreeStore.setState({ nodes: [scene], activeSceneId: scene.id });
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([scene]),
    phasesByEntry: { [entry.id]: [phase],
    },
  });
  vi.mocked(updatePhase).mockReset();
});
afterEach(() => {
  cleanup();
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
async function typeSummary(value: string) {
  fireEvent.change(summaryField(), { target: { value } });
  await act(async () => flushAllAutoSaves());
}
function returnedRow(row: CodexEntryPhase, writtenVersion?: number) {
  usePhaseStore.setState({ phasesByEntry: { [entry.id]: [row] } });
  return writtenVersion === undefined ? row : attachWrittenVersion(row, writtenVersion);
}

it("同じ書込み版では、読み直した概要を次の下書きの土台にする", async () => {
  view();
  vi.mocked(updatePhase)
    .mockResolvedValueOnce(attachWrittenVersion({ ...phase, summaryOverride: summaryDocFromPlain("春"), version: 4 }, 4))
    .mockResolvedValueOnce(attachWrittenVersion({ ...phase, summaryOverride: "春夏", version: 5 }, 5));
  await typeSummary("春");
  act(() => usePhaseStore.setState({ phasesByEntry: { [entry.id]: [{ ...phase, summaryOverride: summaryDocFromPlain("春"), version: 4 }] } }));
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
});

describe.each([
  ["版のみ異なる", { summaryOverride: "春", version: 5 }, 5],
  ["外の概要が異なる", { summaryOverride: "外の概要", version: 4 }, 4],
  ["出典 mark が異なる", { summaryOverride: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "春", marks: [{ type: "authorship", attrs: { source: "human" } }] }] }] }), version: 4 }, 4],
  ["旧平文と同じ値で版が進む", { summaryOverride: "春", version: 5 }, 5],
] as const)("返った版が異なる時: %s", (_name, returned, writtenVersion) => {
  it("外の値を維持して競合を知らせる", async () => {
    view();
    vi.mocked(updatePhase).mockResolvedValueOnce(
      attachWrittenVersion({ ...phase, ...returned }, writtenVersion),
    );
    await typeSummary("春");
    act(() => usePhaseStore.setState({ phasesByEntry: { [entry.id]: [{ ...phase, ...returned }] } }));
    await typeSummary("春夏");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(0);
    expect(summaryField()).toHaveValue("春夏");
    expect(usePhaseStore.getState().phasesByEntry[entry.id]?.[0].summaryOverride).toBe(phase.summaryOverride);
  });
});

it("返った版がない時は土台を進めず競合を知らせる", async () => {
  view();
  vi.mocked(updatePhase).mockResolvedValueOnce({ ...phase, summaryOverride: "外の概要", version: 4 });
  await typeSummary("春");
  act(() => usePhaseStore.setState({ phasesByEntry: { [entry.id]: [{ ...phase, summaryOverride: "外の概要", version: 4 }] } }));
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(1);
  expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(0);
});
