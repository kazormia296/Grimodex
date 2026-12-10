import { act, cleanup, render, screen } from "@testing-library/react";
import clipboardUserEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { summaryPlain } from "@/../electron/shared/summaryDocument";
import { useAttributionStore } from "@/features/attribution/attributionStore";
import i18n from "@/lib/i18n";
import type { CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { PhaseDialog } from "./PhaseDialog";

vi.mock("../phaseStore", async () => {
  const { create } = await import("zustand");
  return { usePhaseStore: create(() => ({ phasesByEntry: {} })) };
});
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (select: (state: unknown) => unknown) =>
    select({
      nodes: [{ id: "scene-1", title: "場面", nodeType: "scene" }],
    }),
}));

const attrs = {
  source: "ai",
  model: "synthetic/model",
  timestamp: "2026-01-01T00:00:00Z",
  chatMessageId: "msg-1",
  traceId: "trace-1",
};
const phase: CodexEntryPhase = {
  id: "phase-1",
  entryId: "entry-1",
  label: "A",
  anchorNodeId: "scene-1",
  summaryOverride: JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "AB", marks: [{ type: "authorship", attrs }] },
        ],
      },
    ],
  }),
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};
const other = {
  ...phase,
  id: "phase-2",
  label: "B",
  summaryOverride: "別\n\n行",
};
const update =
  vi.fn<ReturnType<typeof usePhaseStore.getState>["updatePhase"]>();
const close = vi.fn();
const dialog = (row: CodexEntryPhase) => (
  <PhaseDialog entryId={row.entryId} phase={row} onClose={close} />
);
const summary = () =>
  page.getByRole("textbox", { name: i18n.t("phase.summary") });
const save = () =>
  page.getByRole("button", { name: i18n.t("common.save") }).click();
const decoratedText = () =>
  Array.from(
    summary().element().querySelectorAll(".attribution-ai"),
    (el) => el.textContent,
  );
let previousAttribution: ReturnType<typeof useAttributionStore.getState>;

beforeEach(() => {
  close.mockClear();
  update.mockReset();
  usePhaseStore.setState({
    phasesByEntry: { [phase.entryId]: [phase, other] },
    updatePhase: update,
  });
  previousAttribution = useAttributionStore.getState();
  useAttributionStore.setState({ showAttribution: true, filterSource: null });
});

afterEach(() => {
  cleanup();
  useAttributionStore.setState(previousAttribution);
});

it("実 Chromium の打鍵で挟んだ文字だけ無印になり、保存して開き直しても両隣が色付く", async () => {
  const view = render(dialog(phase));
  await expect.poll(decoratedText).toEqual(["AB"]);
  const painted = summary().element().querySelector(".attribution-ai")!;
  expect(getComputedStyle(painted).backgroundColor).not.toBe(
    "rgba(0, 0, 0, 0)",
  );
  expect(update).not.toHaveBeenCalled();

  screen.getByRole("checkbox", { name: i18n.t("phase.summary") }).focus();
  await userEvent.tab();
  await expect.element(summary()).toHaveFocus();
  await act(() => userEvent.keyboard("{Home}{ArrowRight}x"));
  await expect.element(summary()).toHaveTextContent("AxB");
  await expect.poll(decoratedText).toEqual(["A", "B"]);

  update.mockImplementation(async (_id, patch) => {
    const row = { ...phase, ...patch, version: 1 };
    usePhaseStore.setState({ phasesByEntry: { [row.entryId]: [row, other] } });
    return row;
  });
  await userEvent.tab();
  // 概要の次は本文チェック、キャンセル、保存。
  await userEvent.tab();
  await userEvent.tab();
  await expect
    .element(page.getByRole("button", { name: i18n.t("common.save") }))
    .toHaveFocus();
  await act(() => userEvent.keyboard("{Enter}"));
  await expect.poll(() => close.mock.calls.length).toBe(1);
  expect(update).toHaveBeenCalledExactlyOnceWith(phase.id, {
    summaryOverride: expect.any(String),
  });
  const raw = update.mock.calls[0]![1].summaryOverride!;
  expect(summaryPlain(raw)).toBe("AxB");
  const mark = expect.objectContaining({
    type: "authorship",
    attrs: expect.objectContaining(attrs),
  });
  expect(JSON.parse(raw).content[0].content).toEqual([
    { type: "text", text: "A", marks: [mark] },
    { type: "text", text: "x" },
    { type: "text", text: "B", marks: [mark] },
  ]);

  view.unmount();
  // 開いた時の写しが古くても、保存済みの live 行が表示される。
  render(dialog(phase));
  await expect.element(summary()).toHaveTextContent("AxB");
  await expect.poll(decoratedText).toEqual(["A", "B"]);
  expect(update).toHaveBeenCalledOnce();
});

it("保存済み Phase の概要に貼った平文の空行を保って保存する", async () => {
  render(dialog(phase));
  await expect.element(summary()).toHaveTextContent("AB");
  await summary().click();
  await act(() => userEvent.keyboard("{Home}{ArrowRight}"));
  await act(() => clipboardUserEvent.paste("X\n\nY"));

  update.mockResolvedValue(phase);
  await act(save);
  await expect.poll(() => close.mock.calls.length).toBe(1);
  expect(update).toHaveBeenCalledExactlyOnceWith(phase.id, {
    summaryOverride: expect.any(String),
  });
  expect(summaryPlain(update.mock.calls[0]![1].summaryOverride!)).toBe(
    "AX\n\nYB",
  );
});

it("未編集なら live に追従し、編集中に別 Phase へ切り替えても古い下書きを送らない", async () => {
  const view = render(dialog(phase));
  await expect.element(summary()).toHaveTextContent("AB");
  const live = { ...phase, summaryOverride: "更新" };
  act(() =>
    usePhaseStore.setState({
      phasesByEntry: { [phase.entryId]: [live, other] },
    }),
  );
  await expect.element(summary()).toHaveTextContent("更新");
  await summary().click();
  await act(() => userEvent.keyboard("{End}x"));
  await expect.element(summary()).toHaveTextContent("更新x");
  act(() =>
    usePhaseStore.setState({
      phasesByEntry: { [phase.entryId]: [phase, other] },
    }),
  );
  await expect.element(summary()).toHaveTextContent("更新x");

  view.rerender(dialog(other));
  await expect
    .poll(() =>
      [...summary().element().querySelectorAll("p")].map((p) => p.textContent),
    )
    .toEqual(["別", "", "行"]);
  await act(save);
  await expect.poll(() => close.mock.calls.length).toBe(1);
  expect(update).not.toHaveBeenCalled();
});
