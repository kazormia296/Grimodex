// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { toast } from "sonner";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useEditorSessionStore } from "@/features/editor/editorSessionStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { flushAllAutoSaves } from "@/hooks/useAutoSave";
import { attachNativeMutationMetadata } from "@/lib/nativeMutationMetadata";
import i18next from "@/lib/i18n";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { makeNodeData } from "@/test-utils/nodeFixture";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { updatePhase, type CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { DetailsTab } from "./DetailsTab";
import { PhaseDialog } from "./PhaseDialog";
import { summaryDraftFromPlain } from "./summaryDraft";

vi.mock("./CodexContentEditor", () => ({ CodexContentEditor: () => null }));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./PhaseIndicator", () => ({ PhaseIndicator: () => null }));
vi.mock("../phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phaseApi")>()),
  getPhase: async (id: string) =>
    usePhaseStore
      .getState()
      .phasesByEntry[entry.id]?.find((row) => row.id === id),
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
  summaryOverride: "P",
  contentOverride: null,
  contextModeOverride: null,
  version: 3,
  createdAt: scene.createdAt,
  updatedAt: scene.updatedAt,
};
const key = { kind: "codex", id: entry.id, phaseId: phase.id } as const;
const jsonText = '{"type":"doc"}';
const treeState = useTreeStore.getState();
const phaseState = usePhaseStore.getState();

beforeEach(() => {
  useTreeStore.setState({ nodes: [scene], activeSceneId: scene.id });
  usePhaseStore.setState({ sceneTimeIndex: buildSceneTimeIndex([scene]) });
  vi.mocked(updatePhase).mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTreeStore.setState(treeState);
  usePhaseStore.setState(phaseState);
  useGlobalHistoryStore.getState().clear();
  useExternalWriteStore.getState().clear();
  useEditorSessionStore.getState().resetForProject();
});

function showPhases(...rows: CodexEntryPhase[]) {
  usePhaseStore.setState({ phasesByEntry: { [entry.id]: rows } });
}

function details(summary = "Base", bodyReloadToken = 0) {
  return (
    <DetailsTab
      entry={entry}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: entry.contextMode }}
      summary={summaryDraftFromPlain(summary)}
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
      bodyReloadToken={bodyReloadToken}
    />
  );
}

const field = () =>
  screen.getByPlaceholderText(
    i18next.t("codex.detail.phaseSummaryPlaceholder"),
  );

it("D1: 詳細欄は Phase の文書形の概要を平文で表示する", () => {
  showPhases({ ...phase, summaryOverride: summaryDocFromPlain("P") });
  render(details());
  expect(field()).toHaveValue("P");
});

it("D1: Phase の切替と中央を閉じた後の読み直しでも平文を一度だけ取り出す", () => {
  showPhases(phase);
  const view = render(details());
  const next = { ...phase, id: "phase-2", summaryOverride: null };
  act(() => {
    showPhases(
      { ...phase, summaryOverride: summaryDocFromPlain(jsonText) },
      next,
    );
  });
  expect(field()).toHaveValue(jsonText);
  act(() => {
    showPhases({
      ...next,
      summaryOverride: summaryDocFromPlain("Q"),
      version: 4,
    });
  });
  view.rerender(details("Base", 1));
  expect(field()).toHaveValue("Q");
});

it("D2: 継承中は Base の下書きに含まれる文書形の文字列をそのまま表示する", () => {
  showPhases({ ...phase, summaryOverride: null });
  render(details(jsonText));
  expect(field()).toHaveValue(jsonText);
});

it("D3: 明示の空文字は Base を継承しない", () => {
  showPhases({ ...phase, summaryOverride: "" });
  render(details());
  expect(field()).toHaveValue("");
});

describe.each(["reload", "keep"])("D4: 競合帯の %s", (action) => {
  it.each(["editState", "latest", "Base 継承"])(
    "%s の概要を平文で取り込む",
    async (source) => {
      showPhases(phase);
      const latest = {
        ...phase,
        summaryOverride:
          source === "Base 継承" ? null : summaryDocFromPlain(jsonText),
        version: 4,
        anchorNodeId: source === "latest" ? null : scene.id,
      };
      const load = vi.fn(async () => {
        // 読み直しで起点が外れた場合も、再描画前の欄で latest の反映を観測する。
        vi.spyOn(usePhaseStore, "getState").mockReturnValue({
          ...usePhaseStore.getState(),
          phasesByEntry: { [entry.id]: [latest] },
        });
      });
      usePhaseStore.setState({ loadPhasesForEntry: load });
      render(details(source === "Base 継承" ? jsonText : "Base"));
      expect(field()).toHaveValue("P");
      act(() => {
        useExternalWriteStore.getState().pushConflict({
          documentKey: key,
          sceneId: entry.id,
          domain: "codex",
          opType: "phase.update",
          entityId: phase.id,
        });
      });
      await act(async () => {
        fireEvent.click(screen.getByTestId(`external-edit-${action}`));
      });
      expect(load).toHaveBeenCalledExactlyOnceWith(entry.id);
      expect(field()).toHaveValue(jsonText);
      expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
    },
  );
});

it("D5: PhaseDialog は平文を表示し、入力後に別の文書に変わったら競合を知らせて書かない", async () => {
  const opened = { ...phase, summaryOverride: summaryDocFromPlain("P") };
  showPhases(opened);
  const error = vi.spyOn(toast, "error");
  const save = vi.spyOn(usePhaseStore.getState(), "updatePhase");
  const close = vi.fn();
  render(<PhaseDialog entryId={entry.id} phase={opened} onClose={close} />);
  const summary = screen.getByPlaceholderText(
    i18next.t("phase.summaryPlaceholder"),
  );
  expect(summary).toHaveValue("P");
  fireEvent.change(summary, { target: { value: jsonText } });
  act(() => {
    showPhases({
      ...phase,
      summaryOverride: summaryDocFromPlain("Q"),
      version: 4,
    });
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: i18next.t("common.save") }),
    );
  });
  expect(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
  expect(save).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(summary).toHaveValue(jsonText);
});

function markedSummary(source: "human" | "ai") {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "P",
            marks: [{ type: "authorship", attrs: { source } }],
          },
        ],
      },
    ],
  });
}

function editMarkedSummary() {
  const opened = { ...phase, summaryOverride: markedSummary("human") };
  showPhases(opened);
  const error = vi.spyOn(toast, "error");
  const save = vi.spyOn(usePhaseStore.getState(), "updatePhase");
  const close = vi.fn();
  render(<PhaseDialog entryId={entry.id} phase={opened} onClose={close} />);
  const summary = screen.getByPlaceholderText(
    i18next.t("phase.summaryPlaceholder"),
  );
  expect(summary).toHaveValue("P");
  fireEvent.change(summary, { target: { value: jsonText } });
  const submit = () =>
    act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: i18next.t("common.save") }),
      );
    });
  return { summary, error, save, close, submit };
}

it("D5a: 外部変更がなければ出典付きの概要を編集して保存し、閉じる", async () => {
  const { error, save, close, submit } = editMarkedSummary();
  const patch = { summaryOverride: jsonText };
  vi.mocked(updatePhase).mockResolvedValue({ ...phase, ...patch, version: 4 });
  await submit();
  expect(error).not.toHaveBeenCalledWith(i18next.t("phase.editConflict"));
  expect(save).toHaveBeenCalledExactlyOnceWith(phase.id, patch, {
    comparedRow: { ...phase, summaryOverride: markedSummary("human") },
  });
  expect(updatePhase).toHaveBeenCalledExactlyOnceWith(phase.id, patch, {
    baseVersion: 3,
  });
  expect(close).toHaveBeenCalledOnce();
});

it("D5b: 平文が同じでも出典だけが変われば競合を知らせ、書かずに入力を残す", async () => {
  const { summary, error, save, close, submit } = editMarkedSummary();
  act(() => {
    showPhases({ ...phase, summaryOverride: markedSummary("ai"), version: 4 });
  });
  await submit();
  expect(error).toHaveBeenCalledWith(i18next.t("phase.editConflict"));
  expect(save).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(summary).toHaveValue(jsonText);
});

it("D6: 平文の編集は入力をそのまま版 3 で 1 回保存し、履歴を 1 件積む", async () => {
  showPhases(phase);
  const save = vi.spyOn(usePhaseStore.getState(), "updatePhase");
  const patch = { summaryOverride: " Q " };
  vi.mocked(updatePhase).mockResolvedValue(
    attachNativeMutationMetadata(
      { ...phase, ...patch, version: 4 },
      { maintenanceTransactionId: "phase-update" },
    ),
  );
  render(details());
  expect(field()).toHaveValue("P");
  fireEvent.change(field(), { target: { value: patch.summaryOverride } });
  expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(true);
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(save).toHaveBeenCalledExactlyOnceWith(phase.id, patch, {
    baseVersion: 3,
    callerNotifiesConflict: true,
    onFailure: expect.any(Function),
    onConflict: expect.any(Function),
  });
  expect(updatePhase).toHaveBeenCalledExactlyOnceWith(phase.id, patch, {
    baseVersion: 3,
  });
  expect(usePhaseStore.getState().phasesByEntry[entry.id]).toEqual([
    { ...phase, ...patch, version: 4 },
  ]);
  expect(useGlobalHistoryStore.getState().past).toHaveLength(1);
  expect(useEditorSessionStore.getState().isDocumentDirty(key)).toBe(false);
  expect(field()).toHaveValue(patch.summaryOverride);
});
