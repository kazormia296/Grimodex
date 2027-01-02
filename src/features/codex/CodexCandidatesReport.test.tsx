// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { act, render, screen, waitFor, cleanup } from "@testing-library/react";
import { toast } from "sonner";
import en from "@/locales/en.json";
import ja from "@/locales/ja.json";
import userEvent from "@testing-library/user-event";

const projectIdRef = vi.hoisted(() => ({ current: "p1" }));
const structureReviewFlag = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => projectIdRef.current,
  getCurrentProjectId: () => projectIdRef.current,
  getCurrentProjectLanguage: () => "ja",
}));
// 試験は候補の配列を返す形のまま書き、結果の判別型（ok）には、ここで包む。
const extractList = vi.hoisted(() => vi.fn());
vi.mock("./candidateExtractor", () => ({
  extractCodexCandidatesResult: (...args: unknown[]) =>
    Promise.resolve(extractList(...args)).then((candidates) => ({
      ok: true,
      candidates,
    })),
}));
vi.mock("./candidateJudgment", () => ({
  judgeCandidates: vi.fn(),
}));
vi.mock("./codexCandidateDismissals", () => ({
  loadDismissedCandidateKeys: vi.fn(),
  saveDismissedCandidateKeys: vi.fn(),
}));
vi.mock("./codexStructureExtractionFlag", () => ({
  isCodexStructureExtractionReviewEnabled: () => structureReviewFlag.enabled,
}));
vi.mock("./CodexStructureExtractDialog", () => ({
  CodexStructureExtractDialog: ({ open }: { open: boolean }) => (
    <div data-testid="structure-dialog" data-open={String(open)} />
  ),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
}));

import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "./codexStore";
import { useCodexCandidateHostStore } from "./codexCandidateHostStore";
import { CodexStructureReviewHost } from "./CodexStructureReviewHost";
import { judgeCandidates, type CandidateJudgment } from "./candidateJudgment";
import {
  loadDismissedCandidateKeys,
  saveDismissedCandidateKeys,
} from "./codexCandidateDismissals";
import { CodexCandidatesReport } from "./CodexCandidatesReport";

const mockExtract = extractList;
const mockJudge = vi.mocked(judgeCandidates);
const mockLoadDismissed = vi.mocked(loadDismissedCandidateKeys);
const mockSaveDismissed = vi.mocked(saveDismissedCandidateKeys);

function candidate(surface: string) {
  return {
    surface,
    lemma: surface,
    count: 3,
    firstSceneId: "s1",
    context: "",
  };
}

function judgment(surface: string): [string, CandidateJudgment] {
  return [
    surface,
    {
      surface,
      suggestedType: "character",
      summary: "",
      aliasOfId: "e1",
    },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  useCodexCandidateHostStore.getState().reset();
  projectIdRef.current = "p1";
  structureReviewFlag.enabled = true;
  mockLoadDismissed.mockResolvedValue(new Set());
  mockSaveDismissed.mockResolvedValue(undefined);
  useCodexStore.setState({
    entries: [{ id: "e1", name: "ライカ", aliases: null }],
    requestSelectEntry: vi.fn(),
  } as never);
  useGlobalHistoryStore.getState().clear();
});

afterEach(() => cleanup());

describe("CodexCandidatesReport: AI で評価", () => {
  it("評価できる候補がない時の文言が日英にある", () => {
    expect(ja.codex.candidates.judgeNothingToEvaluate).toBe(
      "AI で評価できる候補がありません",
    );
    expect(en.codex.candidates.judgeNothingToEvaluate).toBe(
      "There are no candidates to evaluate with AI",
    );
  });

  async function startJudging() {
    mockExtract.mockResolvedValue([candidate("港")]);
    let finish!: () => void;
    mockJudge.mockImplementationOnce(
      (_candidates, _entries, options) =>
        new Promise((resolve) => {
          finish = () => {
            options?.onNoSendableCandidates?.();
            resolve(new Map());
          };
        }),
    );
    const user = userEvent.setup();
    const { unmount } = render(<CodexCandidatesReport />);
    await user.click(await screen.findByTestId("codex-candidates-toggle"));
    const button = screen.getByTestId("codex-candidates-judge");
    await user.click(button);
    expect(button).toBeDisabled();
    return { button, finish: () => act(async () => finish()), unmount };
  }

  it("評価できる候補がなければ一度だけ知らせ、ボタンを戻す", async () => {
    const { button, finish } = await startJudging();
    await finish();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      ja.codex.candidates.judgeNothingToEvaluate,
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
  });

  it.each(["作品の切替", "画面を閉じた"])(
    "%s後は知らせない",
    async (action) => {
      const { finish, unmount } = await startJudging();
      if (action === "作品の切替") projectIdRef.current = "p2";
      else unmount();
      await finish();
      expect(toast.info).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );
});

describe("CodexCandidatesReport relational terms", () => {
  it("shows the alias button for an alias hint on a non-relational term but not on a relational one", async () => {
    mockExtract.mockResolvedValue([
      candidate("ライカ嬢"),
      candidate("姉ちゃん"),
    ]);
    mockJudge.mockResolvedValue(
      new Map([judgment("ライカ嬢"), judgment("姉ちゃん")]),
    );
    const user = userEvent.setup();
    render(<CodexCandidatesReport />);

    await user.click(await screen.findByTestId("codex-candidates-toggle"));
    await user.click(await screen.findByTestId("codex-candidates-judge"));

    // 対照：呼び名でない行には別名ボタンが出る（判定が読み込まれたことの確認）。
    await waitFor(() =>
      expect(
        screen.getAllByTestId("codex-candidates-register-alias"),
      ).toHaveLength(1),
    );
    const rows = screen.getAllByRole("listitem");
    const relationalRow = rows.find((row) =>
      row.textContent?.includes("姉ちゃん"),
    );
    const ordinaryRow = rows.find((row) =>
      row.textContent?.includes("ライカ嬢"),
    );
    expect(relationalRow).toBeDefined();
    expect(ordinaryRow).toBeDefined();
    expect(
      relationalRow!.querySelector(
        '[data-testid="codex-candidates-register-alias"]',
      ),
    ).toBeNull();
    expect(
      ordinaryRow!.querySelector(
        '[data-testid="codex-candidates-register-alias"]',
      ),
    ).not.toBeNull();
    // 新規作成と却下は呼び名の行にも残る。
    expect(
      relationalRow!.querySelector('[data-testid="codex-candidates-accept"]'),
    ).not.toBeNull();
    expect(
      relationalRow!.querySelector('[data-testid="codex-candidates-dismiss"]'),
    ).not.toBeNull();
    expect(relationalRow!.textContent).not.toContain("ライカ");
    // 別名ボタンが消えた理由を 1 行で出す。呼び名でない行には出さない。
    expect(
      relationalRow!.querySelector(
        '[data-testid="codex-candidates-relational-note"]',
      ),
    ).not.toBeNull();
    expect(
      ordinaryRow!.querySelector(
        '[data-testid="codex-candidates-relational-note"]',
      ),
    ).toBeNull();
  });
});

describe("CodexCandidatesReport: 開き直すたびの走査", () => {
  it("開き直すと走査し直し、本文の変更で増えた候補を拾う", async () => {
    mockExtract.mockResolvedValueOnce([candidate("試験語A")]);
    const first = render(<CodexCandidatesReport />);
    await screen.findByTestId("codex-candidates-toggle");
    expect(mockExtract).toHaveBeenCalledTimes(1);
    first.unmount();

    mockExtract.mockResolvedValueOnce([
      candidate("試験語A"),
      candidate("試験語B"),
    ]);
    render(<CodexCandidatesReport />);
    await waitFor(() => expect(mockExtract).toHaveBeenCalledTimes(2));
    const user = userEvent.setup();
    await user.click(await screen.findByTestId("codex-candidates-toggle"));

    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(2),
    );
  });
});

describe("CodexCandidatesReport structure review entry", () => {
  it("opens the shared host dialog from the Report button", async () => {
    mockExtract.mockResolvedValue([candidate("test-candidate")]);
    const user = userEvent.setup();
    render(
      <>
        <CodexCandidatesReport />
        <CodexStructureReviewHost />
      </>,
    );

    await user.click(await screen.findByTestId("codex-candidates-toggle"));
    await user.click(
      await screen.findByTestId("codex-candidates-open-structure"),
    );

    expect(
      (await screen.findByTestId("structure-dialog")).getAttribute("data-open"),
    ).toBe("true");
    expect(useCodexCandidateHostStore.getState().structureEverOpened).toBe(
      true,
    );
  });
});
