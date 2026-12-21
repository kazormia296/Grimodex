// @vitest-environment happy-dom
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
const either = (pick: (texts: HealthTexts) => string) => [
  pick(jaLocale.narrativeMaintenance.health),
  pick(enLocale.narrativeMaintenance.health),
];
/** 日本語・英語のどちらの名前でも当たる、ボタンの探し方。 */
const named = (pick: (texts: HealthTexts) => string) => ({
  name: (name: string) => either(pick).includes(name),
});

const FIRST_ID = "ab".repeat(32);
const SECOND_ID = "cd".repeat(32);

function finding(
  relatedEntryIds: string[],
  patch: Partial<StructureHealthFindingView> = {},
): StructureHealthFindingView {
  return {
    findingId: FIRST_ID,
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

function view(
  patch: Partial<StructureHealthListView> = {},
): StructureHealthListView {
  return {
    lineage: "lineage-1",
    uncheckedEntryCount: 0,
    relatedComplete: true,
    unrecordedCount: 0,
    findings: [],
    nextCursor: null,
    ...patch,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function renderList(restricted = false) {
  return render(
    <StructureHealthFindingsList
      projectId="project-1"
      nothingToInspect={false}
      restricted={restricted}
    />,
  );
}

function rowsOf() {
  return screen.getAllByTestId("structure-health-finding-row");
}

describe("StructureHealthFindingsList の判断（5b）", () => {
  beforeEach(() => {
    listMock.mockReset().mockResolvedValue(view());
    surfacesMock.mockReset().mockResolvedValue([]);
    decideMock.mockReset();
  });

  it("shows the three open-state buttons on an undecided row", async () => {
    listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    expect(
      screen.getAllByRole(
        "button",
        named((texts) => texts.snoozeButton),
      ),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    ).toHaveLength(1);
    expect(
      screen.getAllByRole(
        "button",
        named((texts) => texts.dismissButton),
      ),
    ).toHaveLength(1);
    expect(
      screen.queryAllByRole(
        "button",
        named((texts) => texts.reopenButton),
      ),
    ).toHaveLength(0);
  });

  it("gives no decision buttons to unrecorded duplicates, which are only counted", async () => {
    listMock.mockResolvedValue(view({ findings: [], unrecordedCount: 3 }));
    renderList();
    await screen.findByTestId("structure-health-unrecorded");

    expect(
      screen.queryAllByTestId("structure-health-finding-row"),
    ).toHaveLength(0);
    expect(
      screen.queryAllByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    ).toHaveLength(0);
    expect(
      screen.queryAllByRole(
        "button",
        named((texts) => texts.snoozeButton),
      ),
    ).toHaveLength(0);
  });

  it("shows only the reopen button on a decided row", async () => {
    listMock.mockResolvedValue(
      view({
        findings: [finding(["e1", "e2"], { disposition: "confirmed" })],
      }),
    );
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    expect(
      screen.getAllByRole(
        "button",
        named((texts) => texts.reopenButton),
      ),
    ).toHaveLength(1);
    expect(
      screen.queryAllByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    ).toHaveLength(0);
    expect(
      screen.queryAllByRole(
        "button",
        named((texts) => texts.snoozeButton),
      ),
    ).toHaveLength(0);
  });

  it("records a confirm with the row's version and the list's lineage, then reads the list again from the first page, without the finding id in the DOM", async () => {
    listMock
      .mockResolvedValueOnce(
        view({ findings: [finding(["e1", "e2"], { version: 7 })] }),
      )
      .mockResolvedValueOnce(view());
    decideMock.mockResolvedValue({ outcome: "applied", version: 8 });
    const { container } = renderList();
    await screen.findByTestId("structure-health-finding-row");

    await userEvent.click(
      screen.getByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    );

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    expect(decideMock).toHaveBeenCalledWith({
      projectId: "project-1",
      lineage: "lineage-1",
      finding: expect.objectContaining({ findingId: FIRST_ID, version: 7 }),
      decision: "confirm",
      snoozeChoice: undefined,
    });
    expect(listMock).toHaveBeenLastCalledWith("project-1");
    expect(container.innerHTML).not.toContain(FIRST_ID);
    expect(container.textContent).not.toContain(FIRST_ID);
  });

  it("leaves the list as it is and shows no notice for an unchanged result", async () => {
    listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
    decideMock.mockResolvedValue({ outcome: "unchanged" });
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    await userEvent.click(
      screen.getByRole(
        "button",
        named((texts) => texts.dismissButton),
      ),
    );

    await waitFor(() =>
      expect(
        screen.getByRole(
          "button",
          named((texts) => texts.dismissButton),
        ),
      ).toBeEnabled(),
    );
    expect(decideMock).toHaveBeenCalledTimes(1);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("structure-health-decision-stale")).toBeNull();
    expect(
      screen.queryByTestId("structure-health-decision-refused"),
    ).toBeNull();
  });

  it("shows the changed-in-the-meantime notice and reads the list again for a stale result", async () => {
    listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
    decideMock.mockResolvedValue({ outcome: "stale" });
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    await userEvent.click(
      screen.getByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    );

    await waitFor(() => expect(listMock).toHaveBeenCalledTimes(2));
    const note = await screen.findByTestId("structure-health-decision-stale");
    expect(either((texts) => texts.decisionStale)).toContain(note.textContent);
  });

  it("shows the refusal notice and keeps the rows when the decision is refused, without the error text", async () => {
    listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
    decideMock.mockRejectedValue(new Error("private finding data"));
    const { container } = renderList();
    await screen.findByTestId("structure-health-finding-row");

    await userEvent.click(
      screen.getByRole(
        "button",
        named((texts) => texts.confirmButton),
      ),
    );

    const note = await screen.findByTestId("structure-health-decision-refused");
    expect(note).toHaveAttribute("role", "alert");
    expect(either((texts) => texts.decisionRefused)).toContain(
      note.textContent,
    );
    expect(container.textContent).not.toContain("private finding data");
    expect(rowsOf()).toHaveLength(1);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).not.toContain(FIRST_ID);
  });

  it.each([
    ["week", (texts: HealthTexts) => texts.snoozeWeek],
    ["month", (texts: HealthTexts) => texts.snoozeMonth],
  ] as const)(
    "sends a snooze for the chosen %s and closes the choice",
    async (choice, pick) => {
      listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
      decideMock.mockResolvedValue({ outcome: "unchanged" });
      renderList();
      await screen.findByTestId("structure-health-finding-row");

      const snooze = screen.getByRole(
        "button",
        named((texts) => texts.snoozeButton),
      );
      expect(snooze).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(snooze);
      expect(snooze).toHaveAttribute("aria-expanded", "true");

      await userEvent.click(screen.getByRole("button", named(pick)));

      expect(decideMock).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: "snooze",
          snoozeChoice: choice,
          finding: expect.objectContaining({ findingId: FIRST_ID }),
        }),
      );
      await waitFor(() =>
        expect(snooze).toHaveAttribute("aria-expanded", "false"),
      );
    },
  );

  it("disables the same row's buttons while its decision is sent, but not another row's, and sends nothing on a second press", async () => {
    const pending = deferred<{ outcome: "unchanged" }>();
    listMock.mockResolvedValue(
      view({
        findings: [
          finding(["e1", "e2"]),
          finding(["e3", "e4"], { findingId: SECOND_ID }),
        ],
      }),
    );
    decideMock.mockReturnValueOnce(pending.promise);
    renderList();
    await waitFor(() => expect(rowsOf()).toHaveLength(2));
    const [first, second] = rowsOf();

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

    await userEvent.click(firstConfirm);
    expect(decideMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve({ outcome: "unchanged" });
    });
    await waitFor(() => expect(firstConfirm).toBeEnabled());
  });

  it("disables the decision buttons and shows the restriction sentence under the license restriction, and sends nothing", async () => {
    listMock.mockResolvedValue(view({ findings: [finding(["e1", "e2"])] }));
    renderList(true);
    await screen.findByTestId("structure-health-finding-row");

    const confirm = screen.getByRole(
      "button",
      named((texts) => texts.confirmButton),
    );
    expect(confirm).toBeDisabled();
    expect(screen.getByTestId("structure-health-restricted").textContent).toBe(
      jaLocale.license.banner.restricted,
    );
    await userEvent.click(confirm);
    expect(decideMock).not.toHaveBeenCalled();
  });

  it("decides the row that was read on a later page with that row's own finding", async () => {
    listMock
      .mockResolvedValueOnce(
        view({
          findings: [finding(["e1", "e2"])],
          nextCursor: "cursor-1",
        }),
      )
      .mockResolvedValueOnce(
        view({
          findings: [
            finding(["e3", "e4"], { findingId: SECOND_ID, version: 9 }),
          ],
        }),
      );
    decideMock.mockResolvedValue({ outcome: "unchanged" });
    renderList();
    await screen.findByTestId("structure-health-finding-row");

    await userEvent.click(
      screen.getByRole(
        "button",
        named((texts) => texts.showMore),
      ),
    );
    await waitFor(() => expect(rowsOf()).toHaveLength(2));

    await userEvent.click(
      within(rowsOf()[1]).getByRole(
        "button",
        named((texts) => texts.dismissButton),
      ),
    );

    await waitFor(() => expect(decideMock).toHaveBeenCalledTimes(1));
    expect(decideMock).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "dismiss",
        finding: expect.objectContaining({
          findingId: SECOND_ID,
          version: 9,
        }),
      }),
    );
  });
});
