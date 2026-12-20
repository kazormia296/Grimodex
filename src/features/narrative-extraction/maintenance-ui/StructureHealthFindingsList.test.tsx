// @vitest-environment happy-dom
import { act, render, screen, waitFor } from "@testing-library/react";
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
import { STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS } from "./structureHealthRecountTranslations";

// 復元のあとの数え直しの注（R13：作品内のスナップショット、R14：ワークスペース全体のバックアップ）。
// 一覧の遅延 chunk で登録する文で、各注は ja・en の両方を見る。
const recountNotes = (
  ["noteRestoreRecount", "noteBackupRestoreRecount"] as const
).map((note) => [
  STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.ja.narrativeMaintenance.health[note],
  STRUCTURE_HEALTH_RECOUNT_TRANSLATIONS.en.narrativeMaintenance.health[note],
]);

type HealthTexts = typeof jaLocale.narrativeMaintenance.health;
const either = (pick: (texts: HealthTexts) => string) => [
  pick(jaLocale.narrativeMaintenance.health),
  pick(enLocale.narrativeMaintenance.health),
];

function translated(
  pick: (texts: HealthTexts) => string,
  values: Record<string, string | number> = {},
) {
  return either(pick).map((text) =>
    Object.entries(values).reduce(
      (result, [key, value]) => result.replaceAll(`{{${key}}}`, String(value)),
      text,
    ),
  );
}

function finding(
  relatedEntryIds: string[],
  patch: Partial<StructureHealthFindingView> = {},
): StructureHealthFindingView {
  return {
    findingId: "ab".repeat(32),
    kind: "ambiguous-identity",
    subjectKind: "entry",
    subjectId: "subject-private",
    otherRuleId: null,
    state: "open",
    version: 7,
    disposition: null,
    snoozedUntilMs: null,
    relatedEntryIds,
    ...patch,
  };
}

/** 「もっと見る」の名前（日本語・英語のどちらでも当たる）。判断のボタンと区別するために使う。 */
const isShowMore = (name: string) =>
  either((texts) => texts.showMore).includes(name);

function view(
  patch: Partial<StructureHealthListView> = {},
): StructureHealthListView {
  return {
    lineage: "lineage-private",
    uncheckedEntryCount: 4,
    relatedComplete: true,
    unrecordedCount: 3,
    findings: [],
    nextCursor: null,
    ...patch,
  };
}

function surface(id: string, name: string) {
  return { id, name, aliases: [], excludedAliases: [] };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderList() {
  return render(
    <StructureHealthFindingsList
      projectId="project-1"
      nothingToInspect={false}
      restricted={false}
    />,
  );
}

describe("StructureHealthFindingsList", () => {
  beforeEach(() => {
    listMock.mockReset().mockResolvedValue(view());
    surfacesMock.mockReset().mockResolvedValue([]);
    decideMock.mockReset();
  });

  it("orders named rows by their heading", async () => {
    listMock.mockResolvedValue(
      view({
        findings: [finding(["entry-z-1", "entry-z-2"]), finding(["entry-a"])],
      }),
    );
    surfacesMock.mockResolvedValue([
      surface("entry-z-1", "Zulu"),
      surface("entry-z-2", "Zulu"),
      surface("entry-a", "Alpha"),
    ]);

    renderList();
    await screen.findAllByTestId("structure-health-finding-row");

    const rows = screen.getAllByTestId("structure-health-finding-row");
    expect(
      translated((text) => text.rowTitle, { name: "Alpha", count: 1 }).some(
        (text) => rows[0].textContent?.includes(text),
      ),
    ).toBe(true);
    expect(
      translated((text) => text.rowTitle, { name: "Zulu", count: 2 }).some(
        (text) => rows[1].textContent?.includes(text),
      ),
    ).toBe(true);
  });

  it("shows the count and note when a heading cannot be determined", async () => {
    listMock.mockResolvedValue(
      view({ findings: [finding(["missing-entry-1", "missing-entry-2"])] }),
    );
    renderList();

    const row = await screen.findByTestId("structure-health-finding-row");
    expect(
      translated((text) => text.rowCount, { count: 2 }).some((text) =>
        row.textContent?.includes(text),
      ),
    ).toBe(true);
    expect(
      either((text) => text.rowCountOnlyNote).some((text) =>
        row.textContent?.includes(text),
      ),
    ).toBe(true);
  });

  it("shows only the incomplete note, with no count sentence, for a zero-count row", async () => {
    listMock.mockResolvedValue(
      view({ findings: [finding([])], relatedComplete: false }),
    );
    renderList();

    const rows = await screen.findAllByTestId("structure-health-finding-row");
    expect(rows).toHaveLength(1);
    expect(
      either((text) => text.incompleteNote).some((text) =>
        rows[0].textContent?.includes(text),
      ),
    ).toBe(true);
    for (const text of [
      ...translated((t) => t.rowCount, { count: 0 }),
      ...either((t) => t.rowCountOnlyNote),
    ]) {
      expect(rows[0].textContent).not.toContain(text);
    }
  });

  it("shows no count and no incomplete note for a zero-count row when the list is complete", async () => {
    listMock.mockResolvedValue(
      view({ findings: [finding([])], relatedComplete: true }),
    );
    renderList();

    const rows = await screen.findAllByTestId("structure-health-finding-row");
    expect(rows).toHaveLength(1);
    for (const text of [
      ...translated((t) => t.rowCount, { count: 0 }),
      ...either((t) => t.rowCountOnlyNote),
      ...either((t) => t.incompleteNote),
    ]) {
      expect(rows[0].textContent).not.toContain(text);
    }
  });

  it("shows the incomplete note and makes every row count-only", async () => {
    listMock.mockResolvedValue(
      view({
        findings: [finding(["entry-a"]), finding(["entry-b"])],
        relatedComplete: false,
      }),
    );
    surfacesMock.mockResolvedValue([
      surface("entry-a", "Alpha"),
      surface("entry-b", "Beta"),
    ]);
    renderList();

    await screen.findAllByTestId("structure-health-finding-row");
    expect(
      either((text) => text.incompleteNote).some((text) =>
        screen.queryByText(text),
      ),
    ).toBe(true);
    for (const row of screen.getAllByTestId("structure-health-finding-row")) {
      expect(row).not.toHaveTextContent("Alpha");
      expect(row).not.toHaveTextContent("Beta");
      expect(
        either((text) => text.rowCountOnlyNote).some((text) =>
          row.textContent?.includes(text),
        ),
      ).toBe(true);
    }
  });

  it("loads the next cursor once, appends findings, and hides more at the end", async () => {
    const next = deferred<StructureHealthListView>();
    listMock
      .mockResolvedValueOnce(
        view({
          findings: [finding(["entry-z"])],
          nextCursor: "cursor-1",
          relatedComplete: false,
        }),
      )
      .mockReturnValueOnce(next.promise);
    surfacesMock.mockResolvedValue([
      surface("entry-z", "Zulu"),
      surface("entry-a", "Alpha"),
    ]);
    renderList();

    const button = await screen.findByRole("button", { name: isShowMore });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(listMock).toHaveBeenLastCalledWith("project-1", "cursor-1");

    await act(async () => {
      next.resolve(
        view({ findings: [finding(["entry-a"])], nextCursor: null }),
      );
    });
    await waitFor(() =>
      expect(
        screen.getAllByTestId("structure-health-finding-row"),
      ).toHaveLength(2),
    );
    const rows = screen.getAllByTestId("structure-health-finding-row");
    expect(rows[0]).toHaveTextContent("Alpha");
    expect(rows[1]).toHaveTextContent("Zulu");
    expect(screen.queryByRole("button", { name: isShowMore })).toBeNull();
    expect(surfacesMock).toHaveBeenCalledExactlyOnceWith("project-1");
  });

  it("reads again from the first page, without mixing pages, when the lineage changes", async () => {
    listMock
      .mockResolvedValueOnce(
        view({ findings: [finding(["entry-z"])], nextCursor: "cursor-1" }),
      )
      .mockResolvedValueOnce(
        view({
          lineage: "lineage-other",
          findings: [finding(["entry-q"])],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(
        view({
          lineage: "lineage-other",
          findings: [finding(["entry-q"])],
          nextCursor: null,
        }),
      );
    surfacesMock.mockResolvedValue([
      surface("entry-z", "Zulu"),
      surface("entry-q", "Quebec"),
    ]);
    renderList();

    const button = await screen.findByRole("button", { name: isShowMore });
    await userEvent.click(button);

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(3));
    expect(listMock).toHaveBeenNthCalledWith(2, "project-1", "cursor-1");
    expect(listMock).toHaveBeenNthCalledWith(3, "project-1");
    await waitFor(() =>
      expect(
        screen.getAllByTestId("structure-health-finding-row"),
      ).toHaveLength(1),
    );
    expect(
      screen.getByTestId("structure-health-finding-row"),
    ).toHaveTextContent("Quebec");
  });

  it("does not show more when nextCursor is null", async () => {
    renderList();
    await waitFor(() =>
      expect(
        either((text) => text.listNote).some((text) =>
          screen.queryByText(text),
        ),
      ).toBe(true),
    );
    expect(screen.queryByRole("button", { name: isShowMore })).toBeNull();
    expect(screen.getByTestId("structure-health-unchecked")).toHaveTextContent(
      "4",
    );
    expect(screen.getByTestId("structure-health-unrecorded")).toHaveTextContent(
      "3",
    );
    expect(
      either((text) => text.uncheckedLabel).some((text) =>
        screen.queryByText(text),
      ),
    ).toBe(true);
    expect(
      either((text) => text.unrecordedLabel).some((text) =>
        screen.queryByText(text),
      ),
    ).toBe(true);
  });

  it("shows the existing loading copy while the first page is pending", async () => {
    const first = deferred<StructureHealthListView>();
    listMock.mockReturnValueOnce(first.promise);
    renderList();

    expect(
      [
        jaLocale.narrativeMaintenance.inbox.loading,
        enLocale.narrativeMaintenance.inbox.loading,
      ].some((text) => screen.queryByText(text)),
    ).toBe(true);
    await act(async () => first.resolve(view()));
    await screen.findByTestId("structure-health-unchecked");
  });

  it("shows a safe failure message when the initial read fails", async () => {
    listMock.mockRejectedValue(new Error("private finding data"));
    renderList();

    const alert = await screen.findByRole("alert");
    expect([
      jaLocale.narrativeMaintenance.inbox.failed,
      enLocale.narrativeMaintenance.inbox.failed,
    ]).toContain(alert.textContent);
    expect(alert).not.toHaveTextContent("private finding data");
  });

  it("never renders finding or other internal identifiers", async () => {
    const findingId = "ab".repeat(32);
    listMock.mockResolvedValue(
      view({ findings: [finding(["related-private"], { findingId })] }),
    );
    const { container } = renderList();
    await screen.findAllByTestId("structure-health-finding-row");

    expect(container.innerHTML).not.toContain(findingId);
    expect(container.textContent).not.toContain(findingId);
    for (const internalValue of [
      "lineage-private",
      "subject-private",
      "related-private",
      "7",
    ]) {
      expect(container.innerHTML).not.toContain(internalValue);
      expect(container.textContent).not.toContain(internalValue);
    }
  });

  it("shows only the approved status labels and a date for snoozed rows", async () => {
    listMock.mockResolvedValue(
      view({
        findings: [
          finding(["a"], {
            disposition: "snoozed",
            snoozedUntilMs: Date.UTC(2026, 11, 19, 12),
          }),
          finding(["b"], { disposition: "confirmed" }),
          finding(["c"], { disposition: "dismissed" }),
          finding(["d"], { disposition: null }),
        ],
      }),
    );
    renderList();

    await screen.findAllByTestId("structure-health-finding-row");
    const rows = screen.getAllByTestId("structure-health-finding-row");
    expect(
      rows[0].querySelector("[data-testid='structure-health-finding-status']"),
    ).toHaveTextContent(/(?:あとで確認|Check later).*\d{4}/u);
    expect(
      either((text) => text.stateConfirmed).some((text) =>
        rows[1].textContent?.includes(text),
      ),
    ).toBe(true);
    expect(
      either((text) => text.stateDismissed).some((text) =>
        rows[2].textContent?.includes(text),
      ),
    ).toBe(true);
    expect(
      rows[3].querySelector("[data-testid='structure-health-finding-status']"),
    ).toBeNull();
  });

  it("shows the open-state decision buttons on an attention row, and the three bottom notes only with rows", async () => {
    listMock.mockResolvedValue(
      view({ findings: [finding(["missing-entry"])], nextCursor: "next" }),
    );
    const populated = renderList();
    await screen.findByTestId("structure-health-finding-row");
    // 未判断の注意には三つの判断のボタン（5b）。「もっと見る」は別に一つだけ。
    for (const pick of [
      (texts: HealthTexts) => texts.snoozeButton,
      (texts: HealthTexts) => texts.confirmButton,
      (texts: HealthTexts) => texts.dismissButton,
    ]) {
      expect(
        screen.getAllByRole("button", {
          name: (name) => either(pick).includes(name),
        }),
      ).toHaveLength(1);
    }
    expect(screen.getAllByRole("button", { name: isShowMore })).toHaveLength(1);
    for (const note of [
      "noteSameName",
      "noteAliasConflict",
      "noteDecisionReset",
    ] as const) {
      expect(
        either((text) => text[note]).some((text) => screen.queryByText(text)),
      ).toBe(true);
    }
    for (const pair of recountNotes) {
      expect(pair.some((text) => screen.queryByText(text))).toBe(true);
    }

    populated.unmount();
    listMock.mockResolvedValue(view());
    renderList();
    await waitFor(() =>
      expect(
        either((text) => text.listNote).some((text) =>
          screen.queryByText(text),
        ),
      ).toBe(true),
    );
    expect(screen.queryByTestId("structure-health-finding-row")).toBeNull();
    for (const note of [
      "noteSameName",
      "noteAliasConflict",
      "noteDecisionReset",
    ] as const) {
      expect(
        either((text) => text[note]).some((text) => screen.queryByText(text)),
      ).toBe(false);
    }
    for (const pair of recountNotes) {
      expect(pair.some((text) => screen.queryByText(text))).toBe(false);
    }
  });

  it("keeps existing rows and retries the same cursor after a later read fails", async () => {
    listMock
      .mockResolvedValueOnce(
        view({
          findings: [finding(["missing-entry"])],
          nextCursor: "cursor-2",
        }),
      )
      .mockRejectedValueOnce(new Error("private finding data"));
    renderList();
    await userEvent.click(
      await screen.findByRole("button", { name: isShowMore }),
    );

    const alert = await screen.findByRole("alert");
    expect([
      jaLocale.narrativeMaintenance.inbox.failed,
      enLocale.narrativeMaintenance.inbox.failed,
    ]).toContain(alert.textContent);
    expect(alert).not.toHaveTextContent("private finding data");
    expect(screen.getAllByTestId("structure-health-finding-row")).toHaveLength(
      1,
    );
    const button = screen.getByRole("button", { name: isShowMore });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(listMock).toHaveBeenLastCalledWith("project-1", "cursor-2");
  });
});
