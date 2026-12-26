/**
 * 段階の独自テキストを打っている途中で、有効な段階が切り替わる場合。
 * 欄が DOM から外れる時の focus の扱いはブラウザごとなので、実 Chromium で確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { DetailsSection } from "./DetailsSection";
import type { CodexEntry } from "@/features/codex/api";

const { upsertOverride, overrides, phases } = vi.hoisted(() => ({
  upsertOverride: vi.fn(async () => undefined),
  phases: { current: [] as Array<{ id: string; version: number }> },
  overrides: {
    current: {} as Record<
      string,
      Array<{ phaseId: string; definitionId: string; value: string | null }>
    >,
  },
}));

vi.mock("@/features/codex/detailApi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listDefinitionsByType: vi.fn(async () => [
    {
      id: "def-1",
      projectId: "proj-1",
      typeSlug: "character",
      name: "口調",
      fieldType: "text",
      fieldConfig: null,
      sortOrder: 0,
      includeInContext: 0,
      version: 0,
      createdAt: "2024-01-01T00:00:00Z",
      updatedAt: "2024-01-01T00:00:00Z",
    },
  ]),
  listValuesByEntry: vi.fn(async () => []),
  upsertValue: vi.fn(),
  updateDefinition: vi.fn(),
}));

vi.mock("@/features/codex/phaseStore", () => {
  const state = () => ({
    detailOverrides: overrides.current,
    phasesByEntry: { "entry-1": phases.current },
    upsertDetailOverride: upsertOverride,
    deleteDetailOverride: vi.fn(),
  });
  return {
    clearUnverifiedPhaseList: () => undefined,
    hasUnverifiedPhaseList: () => false,
    usePhaseStore: Object.assign(
      (select: (s: unknown) => unknown) => select(state()),
      { getState: state },
    ),
  };
});

const entry: CodexEntry = {
  id: "entry-1",
  projectId: "proj-1",
  parentId: null,
  type: "character",
  name: "アリス",
  summary: "",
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

const phaseA = { id: "phase-a", label: "第一部", version: 3 };
const phaseB = { id: "phase-b", label: "第二部", version: 7 };
const TEST_ID = "detail-field-override-input-def-1";

const override = (phaseId: string, value: string) => ({
  phaseId,
  definitionId: "def-1",
  value,
});

async function typeInPhaseA(text = "打ちかけ", composing = false) {
  const view = render(<DetailsSection entry={entry} activePhase={phaseA} />);
  const input = (await screen.findByTestId(TEST_ID)) as HTMLInputElement;
  input.focus();
  if (composing) fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: text } });
  expect(document.activeElement).toBe(input);
  return { view, input };
}

const writes = () => upsertOverride.mock.calls as unknown[][];
// 上書き欄は、競合を下書きに任せる throwOnConflict と、欄の土台の値の照合 expectedValue を付けて書く。
const opts = (baseVersion: number, expectedValue: string, extra = {}) => ({
  baseVersion,
  expectedValue,
  throwOnConflict: true,
  ...extra,
});
const toPhaseB = (view: ReturnType<typeof render>) =>
  view.rerender(<DetailsSection entry={entry} activePhase={phaseB} />);
const shown = () => (screen.queryByTestId(TEST_ID) as HTMLInputElement)?.value;

describe("段階の独自テキスト：打っている途中の段階の切替", () => {
  beforeEach(() => {
    upsertOverride.mockClear();
    phases.current = [phaseA, phaseB];
    overrides.current = {
      "phase-a": [override("phase-a", "甲")],
      "phase-b": [override("phase-b", "乙")],
    };
  });
  afterEach(cleanup);

  it("切り替え先に同じ項目の上書きがあれば、前の段階にだけ保存する", async () => {
    const { view } = await typeInPhaseA();
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "甲")]]);
  });

  it("切り替え先に上書きが無くても、前の段階に保存する", async () => {
    overrides.current = { "phase-a": [override("phase-a", "甲")] };
    const { view } = await typeInPhaseA();
    toPhaseB(view);
    await waitFor(() => expect(screen.queryByTestId(TEST_ID)).toBeNull());
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "甲")]]);
  });

  it("変換中に切り替わっても、欄に出ている文を前の段階に保存する", async () => {
    const { view } = await typeInPhaseA("甲かんじ", true);
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([["phase-a", "def-1", "甲かんじ", opts(3, "甲")]]);
  });

  it("切替と一緒に段階の版が進んでも、まず打ち始めた版で書く（版の競合の送り直しは hook が行う）", async () => {
    const { view } = await typeInPhaseA();
    phases.current = [{ ...phaseA, version: 4 }, phaseB];
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "甲")]]);
  });

  it("この項目が外で変わっていたら、前の版のままで書く（照合で拒まれる）", async () => {
    const { view } = await typeInPhaseA();
    phases.current = [{ ...phaseA, version: 4 }, phaseB];
    overrides.current = {
      ...overrides.current,
      "phase-a": [override("phase-a", "外の値")],
    };
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "甲")]]);
  });

  it("打っている間に外の変更が画面に届いてから切り替わると、打ち始めた版で書く", async () => {
    const { view } = await typeInPhaseA();
    const advanced = { ...phaseA, version: 4 };
    phases.current = [advanced, phaseB];
    overrides.current = {
      ...overrides.current,
      "phase-a": [override("phase-a", "外の値")],
    };
    view.rerender(<DetailsSection entry={entry} activePhase={advanced} />);
    expect(shown()).toBe("打ちかけ");
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "甲")]]);
  });

  it("自分の直前の保存が届いた後の打ち直しは、今の版で書く", async () => {
    const { view, input } = await typeInPhaseA("一");
    input.blur();
    // 自分の保存が届いてから打ち直す（届く前なら、二つの文は一回の書込みにまとまる）。
    await waitFor(() => expect(writes()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    input.focus();
    fireEvent.change(input, { target: { value: "二" } });
    const advanced = { ...phaseA, version: 4 };
    phases.current = [advanced, phaseB];
    overrides.current = {
      ...overrides.current,
      "phase-a": [override("phase-a", "一")],
    };
    view.rerender(<DetailsSection entry={entry} activePhase={advanced} />);
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    await waitFor(() =>
      expect(writes()[1]).toEqual(["phase-a", "def-1", "二", opts(4, "一")]),
    );
  });

  it("空の上書きが外で消されていたら、前の版のままで書く（作り直さない）", async () => {
    overrides.current = { "phase-a": [override("phase-a", "")] };
    const { view } = await typeInPhaseA();
    phases.current = [{ ...phaseA, version: 4 }, phaseB];
    overrides.current = {};
    toPhaseB(view);
    await waitFor(() => expect(screen.queryByTestId(TEST_ID)).toBeNull());
    expect(writes()).toEqual([["phase-a", "def-1", "打ちかけ", opts(3, "")]]);
  });

  it("離れて保存した後に切り替わっても、二度は書かない", async () => {
    const { view, input } = await typeInPhaseA();
    input.blur();
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toHaveLength(1);
  });

  it("打っていなければ、切り替わっても書かない", async () => {
    const view = render(<DetailsSection entry={entry} activePhase={phaseA} />);
    ((await screen.findByTestId(TEST_ID)) as HTMLInputElement).focus();
    toPhaseB(view);
    await waitFor(() => expect(shown()).toBe("乙"));
    expect(writes()).toEqual([]);
  });

  it("空から始めた上書きで元に戻してから打つと、新しい文だけを保存する", async () => {
    overrides.current = {};
    const source = { id: phaseA.id, contextModeOverride: "hidden" };
    const inherited = new Map([["def-1", { value: "前の口調", source }]]);
    const field = () => (
      <DetailsSection
        entry={entry}
        activePhase={phaseB}
        activeResolvedDetailValues={inherited}
      />
    );
    const view = render(field());
    fireEvent.click(
      await screen.findByTestId("detail-field-override-add-def-1"),
    );
    fireEvent.click(screen.getByRole("button", { name: "写さず、空から書く" }));
    expect(writes()).toEqual([[phaseB.id, "def-1", "", { baseVersion: 7 }]]);
    overrides.current = { [phaseB.id]: [override(phaseB.id, "")] };
    view.rerender(field());
    const input = await screen.findByTestId(TEST_ID);
    expect(input).toHaveValue("");
    await act(async () => {
      input.focus();
      document.execCommand("insertText", false, "一");
      expect(input).toHaveValue("一");
      document.execCommand("undo");
      document.execCommand("undo");
      expect(input).toHaveValue("");
      document.execCommand("insertText", false, "二");
      input.blur();
    });
    await waitFor(() =>
      expect(writes()[1]).toEqual([phaseB.id, "def-1", "二", opts(7, "")]),
    );
  });

  it("欄ごと閉じる場合も保存する", async () => {
    const { view } = await typeInPhaseA();
    view.unmount();
    await waitFor(() =>
      expect(writes()).toEqual([
        ["phase-a", "def-1", "打ちかけ", opts(3, "甲")],
      ]),
    );
  });
});
