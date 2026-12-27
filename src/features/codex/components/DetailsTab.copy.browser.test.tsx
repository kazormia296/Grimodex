import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { usePhaseStore } from "../phaseStore";
import type { CodexEntryPhase } from "../phaseApi";
import { DetailsTab } from "./DetailsTab";

vi.mock("./PhaseIndicator", () => ({ PhaseIndicator: () => null }));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("../phaseApi", async (original) => ({
  ...(await original<typeof import("../phaseApi")>()),
  getPhase: async () => target,
}));

const entry = {
  id: "entry",
  projectId: "project",
  contextMode: "hidden",
  content: "{}",
} as CodexEntry;
const target: CodexEntryPhase = {
  entryId: entry.id,
  anchorNodeId: "scene",
  id: "target",
  label: "後",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 1,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const hidden = {
  ...target,
  id: "earlier",
  contextModeOverride: "hidden",
  summaryOverride: "以前の概要",
  contentOverride: "以前の本文",
};
const original = usePhaseStore.getState();
const sceneId = useTreeStore.getState().activeSceneId;

afterEach(() => {
  cleanup();
  discardAllAutoSaves();
  useTreeStore.setState({ activeSceneId: sceneId });
  usePhaseStore.setState(original);
});

it("概要と本文は入力前に選び、空から始めた欄の取り消しは以前の文を戻さない", async () => {
  const updatePhase = vi.fn(async () => target);
  const index = buildSceneTimeIndex([]);
  index.readingOrder.set("scene", 1);
  useTreeStore.setState({ activeSceneId: "scene" });
  usePhaseStore.setState({
    phasesByEntry: { [entry.id]: [hidden, target] },
    sceneTimeIndex: index,
    resolutionMode: "reading",
    updatePhase,
  });
  const view = render(
    <DetailsTab
      entry={entry}
      draftContextModeRef={{ current: "hidden" }}
      summary=""
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />,
  );
  const summary = () => view.container.querySelector("textarea")!;
  const body = () => view.container.querySelector<HTMLElement>(".ProseMirror")!;
  await waitFor(() => expect(body().textContent).toBe("以前の本文"));
  const name = i18next.t("phase.copyNotice");
  const notice = () => screen.findByRole("dialog", { name });
  expect(screen.getAllByRole("button", { name })).toHaveLength(2);
  for (const get of [summary, body]) {
    const el = get();
    expect(
      el instanceof HTMLTextAreaElement ? el.readOnly : !el.isContentEditable,
    ).toBe(true);
    const hint = screen.getAllByRole("button", { name })[0];
    await act(() => userEvent.click(hint));
    await notice();
    await act(() => userEvent.keyboard("{Escape}"));
    await waitFor(() => expect(document.activeElement).toBe(hint));
    await act(() => userEvent.keyboard("{Tab}"));
    expect(document.activeElement).toBe(
      get === summary ? el : el.closest("[data-codex-phase-content]"),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(() => userEvent.keyboard("A"));
    await notice();
    await act(() => userEvent.keyboard("{Escape}"));
    for (const send of [fireEvent.paste, fireEvent.drop]) {
      expect(send(el)).toBe(false);
      await notice();
      await act(() => userEvent.keyboard("{Escape}"));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    await act(() => userEvent.click(el));
    await notice();
    expect(updatePhase).not.toHaveBeenCalledWith(
      target.id,
      expect.objectContaining({
        [get === summary ? "summaryOverride" : "contentOverride"]:
          expect.anything(),
      }),
      expect.anything(),
    );
    await act(() =>
      userEvent.click(screen.getByText(i18next.t("phase.emptyAction"))),
    );
    await waitFor(() => expect(get()).not.toBe(el));
    await waitFor(() => expect(document.activeElement).toBe(get()));
    await act(() => userEvent.keyboard("{Control>}z{/Control}X"));
  }
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(updatePhase).toHaveBeenCalledWith(
    target.id,
    { summaryOverride: "X" },
    expect.anything(),
  );
  expect(updatePhase).toHaveBeenCalledWith(
    target.id,
    { contentOverride: expect.stringContaining("X") },
    expect.anything(),
  );
  expect(JSON.stringify(updatePhase.mock.calls)).not.toContain("以前");
});
