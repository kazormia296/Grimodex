import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { page } from "vitest/browser";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import type {
  CodexStateHistoryChangeItem,
  CodexStateHistoryItem,
} from "@/lib/codexStateHistory";
import i18next from "@/lib/i18n";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import type { CodexEntryPhase } from "../phaseApi";
import { useCodexStateHistoryStore } from "../stores/stateHistoryStore";
import { TimelineTab } from "./TimelineTab";

vi.mock("../stateHistoryAvailability", () => ({
  CODEX_STATE_HISTORY_UI_ENABLED: true,
}));
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri")>()),
  invoke: vi.fn(),
}));

const entry: CodexEntry = {
  id: "entry-1",
  projectId: "project-1",
  parentId: null,
  type: "character",
  name: "A",
  summary: null,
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
const phase: CodexEntryPhase = {
  id: "phase-1",
  entryId: entry.id,
  label: "A",
  anchorNodeId: "anchor",
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  version: 0,
  createdAt: entry.createdAt,
  updatedAt: entry.updatedAt,
};
const timeline = {
  phasesByEntry: { [entry.id]: [phase] },
  sceneTimeIndex: {
    ...buildSceneTimeIndex([]),
    readingOrder: new Map([["anchor", 0]]),
  },
  resolutionMode: "auto",
  loadPhasesForEntry: vi.fn(),
};
const scene = { id: "scene-1", nodeType: "scene", title: "港" };
const tree = {
  nodes: [{ id: "anchor", nodeType: "scene", title: "A" }, scene],
};
vi.mock("../phaseStore", () => ({
  clearUnverifiedPhaseList: () => undefined,
  hasUnverifiedPhaseList: () => false,
  usePhaseStore: (select: (state: typeof timeline) => unknown) =>
    select(timeline),
}));
vi.mock("@/features/tree/treeStore", () => ({
  useTreeStore: (select: (state: typeof tree) => unknown) => select(tree),
}));

const change: CodexStateHistoryChangeItem = {
  kind: "change",
  changeId: "c1",
  version: 1,
  deleted: false,
  facetKey: "role.current",
  sceneId: scene.id,
  startUtf16: 0,
  placement: { kind: "inReadingOrder", rank: 0 },
  before: { kind: "text", text: "船員" },
  after: { kind: "text", text: "船長" },
};
const invokeMock = vi.mocked(invoke);
const originalLanguage = i18next.language;

beforeAll(async () => {
  await import("./StateHistorySection");
  await page.viewport(640, 800);
});

afterEach(async () => {
  cleanup();
  useCodexStateHistoryStore.getState().discard();
  setCurrentWorkspaceIdentity(null);
  publishCurrentProjectId(null);
  invokeMock.mockReset();
  await i18next.changeLanguage(originalLanguage);
});

async function renderHistory(
  width: number,
  items: CodexStateHistoryItem[] = [change],
  nextCursor: string | null = null,
) {
  invokeMock.mockResolvedValue({ items, nextCursor });
  render(
    <div className="flex flex-col" style={{ width, height: 280 }}>
      <div data-testid="detail" className="flex-1 overflow-y-auto px-3 py-3">
        <TimelineTab entry={entry} />
      </div>
    </div>,
  );
  const name = i18next.t("codex.stateHistory.title");
  // 混雑時は節の初回の描画が既定の 1 秒を超える。
  const heading = await screen.findByRole(
    "heading",
    { name },
    { timeout: 8000 },
  );
  const section = screen.getByRole("region", { name });
  const list = await within(section).findByRole("list");
  await document.fonts.ready;
  return { section, heading, list, detail: screen.getByTestId("detail") };
}

type History = Awaited<ReturnType<typeof renderHistory>>;

function expectInside(rect: DOMRect, bounds: DOMRect) {
  expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 1);
  expect(rect.right).toBeLessThanOrEqual(bounds.right + 1);
  expect(rect.top).toBeGreaterThanOrEqual(bounds.top - 1);
  expect(rect.bottom).toBeLessThanOrEqual(bounds.bottom + 1);
}

function expectTextInside(element: HTMLElement, container = element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  const rects = range.getClientRects();
  expect(rects.length).toBeGreaterThan(0);
  const bounds = container.getBoundingClientRect();
  for (const rect of rects) expectInside(rect, bounds);
}

function expectStacked(elements: HTMLElement[]) {
  for (let i = 1; i < elements.length; i++) {
    expect(elements[i].getBoundingClientRect().top).toBeGreaterThanOrEqual(
      elements[i - 1].getBoundingClientRect().bottom - 1,
    );
  }
}

function expectFits({ section, detail, list }: History) {
  const rows = within(list).getAllByRole("listitem");
  for (const element of [detail, section, ...rows]) {
    expect(element.scrollWidth).toBeLessThanOrEqual(element.clientWidth + 1);
  }
  for (const row of rows) {
    expectInside(row.getBoundingClientRect(), section.getBoundingClientRect());
    expectTextInside(row);
  }
  expectStacked(rows);
}

function checkHeader({ section, heading }: History, deleted: boolean) {
  const button = within(section).getByRole("button", {
    name: i18next.t(
      deleted
        ? "codex.stateHistory.hideDeleted"
        : "codex.stateHistory.showDeleted",
    ),
  });
  button.scrollIntoView({ block: "center" });
  const toggle = button.getBoundingClientRect();
  const title = heading.getBoundingClientRect();
  expect(title.right).toBeLessThanOrEqual(toggle.left + 1);
  for (const rect of [title, toggle]) {
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.height).toBeGreaterThan(0);
    expectInside(rect, section.getBoundingClientRect());
  }
  expectTextInside(heading, section);
  expectTextInside(button);
  expect(
    button.contains(
      document.elementFromPoint(
        toggle.left + toggle.width / 2,
        toggle.top + toggle.height / 2,
      ),
    ),
  ).toBe(true);
  return button;
}

async function showDeleted(history: History) {
  fireEvent.click(checkHeader(history, false));
  const list = await within(history.section).findByRole("list");
  await document.fonts.ready;
  checkHeader(history, true);
  return { ...history, list };
}

function expectWrapped(list: HTMLElement, text: string) {
  // 矢印や配置の文だけが次の行にある場合を数えない。
  const paragraph = within(list).getByText(text, { exact: false });
  const node = Array.from(paragraph.childNodes).find((child) =>
    child.textContent?.includes(text),
  );
  if (!node?.textContent) throw new Error("折り返しを測る文字列がありません");
  const start = node.textContent.indexOf(text);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  const lines = Array.from(range.getClientRects());
  expect(lines.some((line) => line.top >= lines[0].bottom - 1)).toBe(true);
}

function expectFooter({ section, list }: History, footer: HTMLElement[]) {
  expectStacked([list, ...footer]);
  for (const element of footer) {
    expectInside(
      element.getBoundingClientRect(),
      section.getBoundingClientRect(),
    );
    expectTextInside(element, element.matches("button") ? element : section);
  }
}

describe.each(["ja", "en"])("年表タブの変化の履歴（%s）", (language) => {
  beforeEach(async () => {
    await i18next.changeLanguage(language);
    publishCurrentProjectId(entry.projectId);
    setCurrentWorkspaceIdentity({ path: "/works/a", openRevision: 1 });
    timeline.phasesByEntry[entry.id] = [phase];
    scene.title = "港";
  });

  it.each([320, 280, 240])(
    "幅 %ipx で見出しと切替ボタンが並び、切替の前後で行が収まる",
    async (width) => {
      const history = await renderHistory(width);
      expectFits(history);
      expectFits(await showDeleted(history));
    },
  );

  it("時期がない年表でも見出しと行が収まる", async () => {
    timeline.phasesByEntry[entry.id] = [];
    const history = await renderHistory(240);
    checkHeader(history, false);
    expectFits(history);
  });

  it.each([
    [
      "日本語",
      "港で船の出発を待つ".repeat(10),
      "島で船の到着を待つ".repeat(10),
    ],
    [
      "英語",
      "The crew waits at the old port. ".repeat(4).trim(),
      "The crew sails to the new port. ".repeat(4).trim(),
    ],
  ])("長い%sの値が前後とも行の中で折り返す", async (_, before, after) => {
    const history = await renderHistory(240, [
      {
        ...change,
        before: { kind: "text", text: before },
        after: { kind: "text", text: after },
      },
    ]);
    expectWrapped(history.list, before);
    expectWrapped(history.list, after);
    expectFits(history);
  });

  it("長い場面名が折り返し、配置も行に収まる", async () => {
    scene.title = "朝の港と出発前の船".repeat(8);
    const history = await renderHistory(240);
    expectWrapped(history.list, scene.title);
    expect(history.list).toHaveTextContent(
      i18next.t("codex.stateHistory.placementInOrder", { position: 1 }),
    );
    expectFits(history);
  });

  it("種類の異なる行が枠に収まり、上下に重ならない", async () => {
    const history = await renderHistory(240);
    const items: CodexStateHistoryItem[] = [
      change,
      { ...change, changeId: "c2", deleted: true },
      { ...change, changeId: "c3", sceneId: "missing" },
      { ...change, changeId: "c4", placement: { kind: "outsideReadingOrder" } },
      { kind: "unreadable", changeId: "c5" },
    ];
    invokeMock.mockResolvedValueOnce({ items, nextCursor: null });
    const mixed = await showDeleted(history);
    const rows = within(mixed.list).getAllByRole("listitem");
    expect(rows).toHaveLength(items.length);
    expect(rows[1]).toHaveTextContent(i18next.t("codex.stateHistory.deleted"));
    expect(rows[2]).toHaveTextContent(
      i18next.t("codex.stateHistory.sceneMissing"),
    );
    expect(rows[3]).toHaveTextContent(
      i18next.t("codex.stateHistory.placementOutside"),
    );
    expect(rows[4]).toHaveTextContent(
      i18next.t("codex.stateHistory.unreadable"),
    );
    expectFits(mixed);
  });

  it.each(["InvalidCursor", "Unavailable"])(
    "一覧の下の文とボタンが重ならずに収まる（%s）",
    async (reason) => {
      const history = await renderHistory(240, [change], "next");
      const { section } = history;
      const more = within(section).getByRole("button", {
        name: i18next.t("codex.stateHistory.loadMore"),
      });
      expectFooter(history, [more]);
      invokeMock.mockRejectedValueOnce(new Error(reason));
      fireEvent.click(more);
      // 文言の選択とは独立に、表示された文とボタンの位置を測る。
      const footer = await waitFor(() => {
        const message =
          section.querySelector<HTMLParagraphElement>(":scope > p");
        const button =
          section.querySelector<HTMLButtonElement>(":scope > button");
        if (!message || !button)
          throw new Error("一覧の下に文とボタンがありません");
        return [message, button];
      });
      await document.fonts.ready;
      // 2 つの失敗が同じ表示に落ちていないことを、理由ごとのボタンで確かめる。
      expect(footer[1]).toHaveTextContent(
        i18next.t(
          reason === "InvalidCursor"
            ? "codex.stateHistory.reloadFirst"
            : "codex.stateHistory.loadMore",
        ),
      );
      expectFooter(history, footer);
      expectFits(history);
    },
  );
});
