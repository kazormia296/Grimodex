/**
 * 実 Chromium で動かす、構造の健全性の判断ボタン（5b）の試験。
 *
 * 確かめる：
 * - 判断ボタンの押せる領域（ヒット領域）が実レイアウトで取れること。ボタンの中心に
 *   重なる最前面の要素が、そのボタン（またはその中の要素）であること。
 * - 送信中は同じ行の判断ボタンが押せず、別の行の判断ボタンは押せること。
 *
 * happy-dom は flex の実寸を計算しないため、幾何は実ブラウザで見る。
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  StructureHealthFindingView,
  StructureHealthListView,
} from "@/lib/structureHealth";
import enLocale from "@/locales/en.json";
import jaLocale from "@/locales/ja.json";

const { listMock, surfacesMock, decideMock } = vi.hoisted(() => ({
  listMock: vi.fn(),
  surfacesMock: vi.fn(),
  decideMock: vi.fn(),
}));

vi.mock("@/application/narrative-extraction/structureHealthList", () => ({
  readStructureHealthListPage: listMock,
}));
vi.mock("@/application/narrative-extraction/structureHealthDecision", () => ({
  recordStructureHealthDecision: decideMock,
}));
vi.mock("./structureHealthSurfaces", () => ({
  readEntrySurfaceRows: surfacesMock,
}));

import StructureHealthFindingsList from "./StructureHealthFindingsList";

type HealthTexts = typeof jaLocale.narrativeMaintenance.health;
const named = (pick: (texts: HealthTexts) => string) => ({
  name: (name: string) =>
    [
      pick(jaLocale.narrativeMaintenance.health),
      pick(enLocale.narrativeMaintenance.health),
    ].includes(name),
});

const FIRST_ID = "ab".repeat(32);
const SECOND_ID = "cd".repeat(32);

function finding(
  findingId: string,
  relatedEntryIds: string[],
): StructureHealthFindingView {
  return {
    findingId,
    kind: "ambiguous-identity",
    subjectKind: "entry",
    subjectId: "subject-private",
    otherRuleId: null,
    state: "open",
    version: 7,
    disposition: null,
    snoozedUntilMs: null,
    relatedEntryIds,
  };
}

function view(findings: StructureHealthFindingView[]): StructureHealthListView {
  return {
    lineage: "lineage-1",
    uncheckedEntryCount: 0,
    relatedComplete: true,
    unrecordedCount: 0,
    findings,
    nextCursor: null,
  };
}

function renderList() {
  // ヒット領域を実寸で取るため、実際の表示域の中に置く（既定の余白に依存しない）。
  return render(
    <div
      style={{ position: "fixed", top: 0, left: 0, width: 640, height: 900 }}
    >
      <StructureHealthFindingsList
        projectId="project-1"
        nothingToInspect={false}
        restricted={false}
      />
    </div>,
  );
}

beforeEach(() => {
  listMock.mockReset();
  surfacesMock.mockReset().mockResolvedValue([]);
  decideMock.mockReset();
});

describe("構造健全性の判断ボタン（実 Chromium）", () => {
  it("gives each decision button a real hit region, and the topmost element at its centre is the button", async () => {
    listMock.mockResolvedValue(view([finding(FIRST_ID, ["e1", "e2"])]));
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    for (const pick of [
      (texts: HealthTexts) => texts.snoozeButton,
      (texts: HealthTexts) => texts.confirmButton,
      (texts: HealthTexts) => texts.dismissButton,
    ]) {
      const button = screen.getByRole("button", named(pick));
      const rect = button.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);

      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      expect(hit).not.toBeNull();
      expect(button.contains(hit)).toBe(true);
    }
  });

  it("disables the same row's buttons while its decision is sent, and keeps another row's buttons pressable", async () => {
    let finish: (value: { outcome: "unchanged" }) => void = () => {};
    decideMock.mockReturnValueOnce(
      new Promise<{ outcome: "unchanged" }>((resolve) => {
        finish = resolve;
      }),
    );
    listMock.mockResolvedValue(
      view([finding(FIRST_ID, ["e1", "e2"]), finding(SECOND_ID, ["e3", "e4"])]),
    );
    renderList();
    await waitFor(() =>
      expect(
        screen.getAllByTestId("structure-health-finding-row"),
      ).toHaveLength(2),
    );
    const [first, second] = screen.getAllByTestId(
      "structure-health-finding-row",
    );

    const firstConfirm = within(first).getByRole(
      "button",
      named((texts) => texts.confirmButton),
    );
    await userEvent.click(firstConfirm);

    expect(firstConfirm).toBeDisabled();
    expect(
      within(first).getByRole(
        "button",
        named((texts) => texts.dismissButton),
      ),
    ).toBeDisabled();
    expect(
      within(second).getByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    ).toBeEnabled();

    await act(async () => {
      finish({ outcome: "unchanged" });
    });
    await waitFor(() => expect(firstConfirm).toBeEnabled());
    expect(decideMock).toHaveBeenCalledTimes(1);
  });
});
