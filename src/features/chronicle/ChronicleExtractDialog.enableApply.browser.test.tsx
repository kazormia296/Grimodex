/**
 * 抽出画面の「取り込みを有効にする…」（P0d）を、実 Chromium の狭い幅で確かめる。
 * フッターと確認の Dialog が枠に収まり、要素が重ならないことを見る。閉じる（×）と題の重なりは、
 * 依頼の外の検査として別の it に分けて見る。
 * 幅は page.viewport で作る。Dialog は w-full なので、viewport の幅がそのまま Dialog の幅になる。
 * 準備は ChronicleExtractDialog.test.tsx と同じ mock。元の module の名前は残し、この試験で使う名前だけを上書きする
 * （browser の ESM は名前の欠けを link で落とすため）。invoke は必ず拒否する（実 invoke は browser で
 * browser-mock の sql.js を読む）。想定外の invoke が無いことを、各試験の最後に見る。
 * 数字は出力してから assert する。幾何は「収まる・重ならない」の関係だけを assert し、px は固定しない。
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { page, userEvent } from "vitest/browser";
import i18next from "i18next";

// 元の module の読み込みに失敗したら、どの mock かを console に出してから投げ直す（vitest の包みは原因を隠すため）。
const diag = vi.hoisted(() => ({
  load<T>(name: string, original: () => Promise<T>): Promise<T> {
    return original().catch((error: unknown) => {
      const detail =
        error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ""}`
          : String(error);
      console.error(`MOCKFAIL ${name}: ${detail}`);
      throw error;
    });
  },
}));

const apiMocks = vi.hoisted(() => ({
  listEvents: vi.fn(),
}));
// 元の module の名前は全部残し、この試験で使う名前だけを上書きする（browser の ESM は名前の欠けを link で落とす）。
vi.mock("./api", async (importOriginal) => ({
  ...(await diag.load("chronicle api", () =>
    importOriginal<typeof import("./api")>(),
  )),
  ...apiMocks,
}));

const extractionMocks = vi.hoisted(() => ({
  USE_NARRATIVE_EXTRACTION_RUN: true,
  discardChronicleTaskResumeCandidate: vi.fn(),
  discoverChronicleTaskResumeCandidates: vi.fn().mockResolvedValue([]),
  startChronicleExtraction: vi.fn(),
  resumeChronicleExtraction: vi.fn(),
  applyChronicleExtractionReview: vi.fn(),
  restoreChronicleExtractionReview: vi.fn().mockResolvedValue(null),
}));
vi.mock("./extractEventsApi", async (importOriginal) => ({
  ...(await diag.load("extractEventsApi", () =>
    importOriginal<typeof import("./extractEventsApi")>(),
  )),
  ...extractionMocks,
}));

const editorMocks = vi.hoisted(() => ({
  saveScene: vi.fn(),
}));
vi.mock("@/features/editor/editorSaveRegistry", async (importOriginal) => ({
  ...(await diag.load("editorSaveRegistry", () =>
    importOriginal<typeof import("@/features/editor/editorSaveRegistry")>(),
  )),
  ...editorMocks,
}));

const treeApiMocks = vi.hoisted(() => ({
  loadSceneContents: vi.fn(),
  listNodes: vi.fn(),
  loadProjectNarrativeSourceRows: vi.fn(),
}));
vi.mock("@/features/tree/api", async (importOriginal) => ({
  ...(await diag.load("tree api", () =>
    importOriginal<typeof import("@/features/tree/api")>(),
  )),
  ...treeApiMocks,
}));

const sceneLengthMocks = vi.hoisted(() => ({ measure: vi.fn() }));
vi.mock(
  "@/application/narrative-extraction/sceneBodyLength",
  async (importOriginal) => ({
    ...(await diag.load("sceneBodyLength", () =>
      importOriginal<
        typeof import("@/application/narrative-extraction/sceneBodyLength")
      >(),
    )),
    measureSceneCanonicalBodyLength: sceneLengthMocks.measure,
  }),
);

const sameSceneMocks = vi.hoisted(() => ({ read: vi.fn() }));
const refreshChronicleReview = vi.hoisted(() =>
  vi.fn().mockResolvedValue("applied"),
);
const approveMock = vi.hoisted(() => vi.fn());
const retryApply = vi.hoisted(() => vi.fn());
const readOrder = vi.hoisted(() => vi.fn());
vi.mock("./extraction/chronicleProposalActions", async (importOriginal) => ({
  ...(await diag.load("chronicleProposalActions", () =>
    importOriginal<typeof import("./extraction/chronicleProposalActions")>(),
  )),
  approveAndApplyChronicleProposal: approveMock,
  retryChronicleProposalApply: retryApply,
  getChronicleProposalApplyOrder: readOrder,
}));
vi.mock("./chronicleExtractionApi", async (importOriginal) => ({
  ...(await diag.load("chronicleExtractionApi", () =>
    importOriginal<typeof import("./chronicleExtractionApi")>(),
  )),
  hasApprovedUnappliedProposalForScene: sameSceneMocks.read,
  refreshChronicleReview,
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await diag.load("sonner", () =>
    importOriginal<typeof import("sonner")>(),
  )),
  toast: toastMocks,
}));

// 有効化の 2 つの API だけを作る。canEnableNarrativeApply は本物のまま使う。
const policyMocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock(
  "@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi",
  async (importOriginal) => ({
    ...(await diag.load("narrativeRuntimePolicyApi", () =>
      importOriginal<
        typeof import("@/features/narrative-extraction/runtime/narrativeRuntimePolicyApi")
      >(),
    )),
    getNarrativeRuntimePolicy: policyMocks.get,
    setNarrativeRuntimePolicy: policyMocks.set,
  }),
);

// 実 invoke は browser で browser-mock（sql.js）を読むので、ここでは必ず拒否する。
const invokeMock = vi.hoisted(() =>
  vi.fn((command: string) =>
    Promise.reject(new Error(`unmocked invoke: ${command}`)),
  ),
);
vi.mock("@/lib/tauri", async (importOriginal) => ({
  ...(await diag.load("tauri", () =>
    importOriginal<typeof import("@/lib/tauri")>(),
  )),
  invoke: invokeMock,
}));

import { ChronicleExtractDialog } from "./ChronicleExtractDialog";
import type { ChronicleScope } from "./chronicleScope";
import {
  buildProposalSafetyFlags,
  resetChronicleExtractionStoreForTests,
  useChronicleExtractionStore,
  type ChronicleReviewProposal,
} from "./chronicleExtractionStore";
import { useTreeStore, type TreeNodeData } from "@/features/tree/treeStore";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { _resetMutationAuthorityForTests } from "@/features/concurrency/mutationAuthority";

const SCOPE_A: ChronicleScope = {
  workspacePath: "/workspace-a",
  openRevision: 1,
  projectId: "project-a",
};

const ENABLE_BUTTON = "取り込みを有効にする…";
const STOPPED_TEXT = "この作業場では取り込みが止まっています。";
const APPLY_BUTTON = "承認済みをまとめて年表に入れる";
const CONFIRM_TITLE = "年表への取り込みを有効にしますか";
const CONFIRM_BODY =
  "有効にすると、承認した提案を年表や Codex へ取り込めるようになります。";
const CONFIRM_OK = "有効にする";
const DONE_TEXT = "年表への取り込みを有効にしました。";
const FAILED_TEXT = "取り込みを有効にできませんでした。";
const STALE_TEXT =
  "この作業場の設定が別の場所で変わりました。一覧を読み直してから、もう一度お試しください。";

const WIDTHS = [180, 320, 480] as const;
const VIEWPORT_HEIGHT = 800;

type PolicyPayload = {
  runtimeMode: "review-only" | "manual-apply";
  effectiveMode: "review-only" | "manual-apply";
  maintenanceEnabled: boolean;
  maintenancePreviewAllowed: boolean;
  genericImportEnabled: boolean;
  backgroundAiEnabled: boolean;
  version: number;
};

function policy(
  mode: PolicyPayload["runtimeMode"],
  version: number,
): PolicyPayload {
  return {
    runtimeMode: mode,
    effectiveMode: mode,
    maintenanceEnabled: false,
    maintenancePreviewAllowed: false,
    genericImportEnabled: false,
    backgroundAiEnabled: false,
    version,
  };
}
const reviewOnly = (version: number) => policy("review-only", version);
const manualApply = (version: number) => policy("manual-apply", version);

function node(
  id: string,
  nodeType: "folder" | "scene",
  parentId: string | null,
): TreeNodeData {
  return {
    id,
    projectId: "project-a",
    parentId,
    nodeType,
    title: id,
    synopsis: null,
    intent: null,
    sortOrder: id,
    status: null,
    storyTimeOrder: null,
    storyTimeLabel: null,
    povCharacterId: null,
    locationId: null,
    charCount: 0,
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  };
}

function publishScope(scope: ChronicleScope): void {
  useProjectStore.setState({ currentProjectId: scope.projectId });
  useWorkspaceStore.setState({
    activeWorkspaceId:
      scope.projectId === "project-a" ? "workspace-a-id" : "workspace-b-id",
    activeWorkspacePath: scope.workspacePath,
    workspaceOpenRevision: scope.openRevision,
    workspaceSwitchInProgress: false,
    workspaceHydrated: true,
  });
  setCurrentWorkspaceIdentity({
    path: scope.workspacePath,
    openRevision: scope.openRevision,
  });
}

/** 承認済みで未適用の提案を 1 件入れる（フッターに「承認済みをまとめて…」が出る条件）。 */
function seedProjection(): void {
  const proposal: ChronicleReviewProposal = {
    proposalId: "proposal-1",
    revisionId: "rev-1",
    proposalKey: "key-1",
    status: "approved",
    applicability: "applicable",
    displayTitle: "抽出候補",
    payload: {
      eventId: "event-1",
      title: "抽出候補",
      note: null,
      actuality: "actual",
      significance: "major",
      evidenceAnchorIds: ["anchor-1"],
      evidenceDocumentRefs: ["doc-1"],
      disclosure: { secret: false, revealDocumentRef: "doc-1" },
      unresolvedMetadata: {
        participantSurfaces: [],
        locationSurface: null,
        temporalExpressions: [],
      },
    },
    plannedTitle: "抽出候補",
    plannedMatch: { status: "none" },
    match: { status: "none" },
    evidence: [
      {
        anchorId: "anchor-1",
        quote: "本文",
        documentRef: "doc-1",
        sceneId: "scene-a",
        method: "exact",
      },
    ],
    safety: buildProposalSafetyFlags({
      match: { status: "none" },
      actuality: "actual",
      evidenceMethods: ["exact"],
    }),
    probableDuplicateChoice: null,
    redecide: null,
    application: null,
  };
  useChronicleExtractionStore.getState().setProjection({
    runId: "run-1",
    projectId: SCOPE_A.projectId,
    workspacePath: SCOPE_A.workspacePath,
    openRevision: SCOPE_A.openRevision,
    proposalSetId: "proposal-set-1",
    status: "completed",
    coverage: {
      mode: "complete",
      windowCount: 1,
      completedWindows: 1,
      gaps: [],
    },
    taskCounts: {
      queued: 0,
      running: 0,
      completed: 1,
      failed: 0,
      cancelled: 0,
    },
    proposals: [proposal],
  });
}

// ---- 幾何の測定。箱は getBoundingClientRect と Range の行の箱だけから作る ----

type Box = {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};
/** group：同じ段落の行どうしは group を揃え、重なりの判定から外す（行の内容の箱は 1px ほど重なるため）。 */
type Named = {
  readonly name: string;
  readonly group: string;
  readonly box: Box;
};
type Overlap = {
  readonly a: string;
  readonly b: string;
  readonly area: number;
};

const r1 = (n: number): number => Math.round(n * 10) / 10;
const boxOf = (r: DOMRect): Box => ({
  left: r1(r.left),
  top: r1(r.top),
  right: r1(r.right),
  bottom: r1(r.bottom),
});
const rectOf = (el: Element): Box => boxOf(el.getBoundingClientRect());

/** 文字の行の箱。block の箱は文字より広いことがあるので、重なりは実際の行で見る。 */
function lineBoxes(el: Element): Box[] {
  const range = document.createRange();
  range.selectNodeContents(el);
  return Array.from(range.getClientRects())
    .filter((r) => r.width > 0 && r.height > 0)
    .map(boxOf);
}

/** 枠の外へ出た px（四辺の最大）。0 なら枠の中。 */
function outsideBy(box: Box, frame: Box): number {
  return r1(
    Math.max(
      0,
      frame.left - box.left,
      box.right - frame.right,
      frame.top - box.top,
      box.bottom - frame.bottom,
    ),
  );
}

/** 2 つの箱の重なる面積。0.5px 未満の重なりは接しているだけとみなす。 */
function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0.5 && h > 0.5 ? r1(w * h) : 0;
}

/** 名前つきの箱を、枠の外へ出たものと、互いに重なるものに分ける。 */
function geometry(
  frame: Box,
  named: readonly Named[],
): {
  outside: { name: string; px: number }[];
  overlaps: Overlap[];
} {
  const outside = named
    .map(({ name, box }) => ({ name, px: outsideBy(box, frame) }))
    .filter(({ px }) => px > 0);
  const overlaps: Overlap[] = [];
  named.forEach((a, i) => {
    for (const b of named.slice(i + 1)) {
      if (a.group === b.group) continue;
      const area = overlapArea(a.box, b.box);
      if (area > 0) overlaps.push({ a: a.name, b: b.name, area });
    }
  });
  return { outside, overlaps };
}

/** フッター（DialogFooter）と、その直下の文・ボタンの箱。 */
function footerGeometry(footer: HTMLElement) {
  const frame = rectOf(footer);
  const kids = Array.from(footer.children) as HTMLElement[];
  const items = kids.map((el, i) => ({
    name: `${i}:${(el.textContent ?? "").trim().slice(0, 12)}`,
    box: rectOf(el),
    selfOverflow: el.scrollWidth - el.clientWidth,
  }));
  return {
    scrollWidth: footer.scrollWidth,
    clientWidth: footer.clientWidth,
    frame,
    items,
    ...geometry(
      frame,
      items.map(({ name, box }) => ({ name, group: name, box })),
    ),
  };
}

/** 確認の Dialog の箱。題・本文の行、閉じる（×）、2 つのボタンを枠と比べる。 */
function confirmGeometry(dialog: HTMLElement) {
  const frame = rectOf(dialog);
  const titleEl = within(dialog).getByRole("heading", { name: CONFIRM_TITLE });
  const bodyEl = within(dialog).getByText(CONFIRM_BODY, { exact: false });
  const buttons = {
    close: within(dialog).getByRole("button", { name: "Close" }),
    cancel: within(dialog).getByRole("button", { name: "キャンセル" }),
    confirm: within(dialog).getByRole("button", { name: CONFIRM_OK }),
  };
  const named: Named[] = [
    ...lineBoxes(titleEl).map((box, i) => ({
      name: `title-line-${i}`,
      group: "title",
      box,
    })),
    ...lineBoxes(bodyEl).map((box, i) => ({
      name: `body-line-${i}`,
      group: "body",
      box,
    })),
    ...Object.entries(buttons).map(([name, el]) => ({
      name,
      group: name,
      box: rectOf(el),
    })),
  ];
  const body = rectOf(bodyEl);
  return {
    frame,
    width: r1(frame.right - frame.left),
    scrollWidth: dialog.scrollWidth,
    clientWidth: dialog.clientWidth,
    scrollHeight: dialog.scrollHeight,
    clientHeight: dialog.clientHeight,
    bodyHeight: r1(body.bottom - body.top),
    named,
    ...geometry(frame, named),
  };
}

function report(label: string, data: unknown): void {
  console.info(`P0D_SCREEN ${label} ${JSON.stringify(data)}`);
}

function expectFooterFits(
  g: ReturnType<typeof footerGeometry>,
  label: string,
): void {
  expect(g.scrollWidth, `${label}: footer の scrollWidth`).toBeLessThanOrEqual(
    g.clientWidth + 1,
  );
  expect(g.outside, `${label}: 枠の外へ出た要素`).toEqual([]);
  expect(g.overlaps, `${label}: 重なった要素`).toEqual([]);
  for (const item of g.items) {
    expect(
      item.selfOverflow,
      `${label}: ${item.name} の中で溢れた px`,
    ).toBeLessThanOrEqual(1);
  }
}

function expectNoUnmockedInvoke(): void {
  expect(invokeMock.mock.calls.map(([command]) => command)).toEqual([]);
}

/** 開く・閉じる animation（zoom-in-95）が終わり、フォントも読めてから測る。 */
async function settle(root: Element): Promise<void> {
  await waitFor(() => {
    const running = root
      .getAnimations({ subtree: true })
      .filter((a) => a.playState === "running" || a.pending);
    expect(running).toHaveLength(0);
  });
  await document.fonts.ready;
}

function renderDialog(): void {
  render(
    <ChronicleExtractDialog
      open
      scope={SCOPE_A}
      isActive
      onOpenChange={vi.fn()}
      onShowRemovedApprovals={vi.fn()}
    />,
  );
}

/** 文・ボタンを手がかりに、フッター（DialogFooter）を取る。直下に文とボタンが並ぶ。 */
function footerOf(text: string): HTMLElement {
  const parent = screen.getByText(text).parentElement;
  if (!parent) throw new Error(`footer が見つからない: ${text}`);
  return parent;
}

/** 承認済みの提案がある作業場を開き、読み込みと描画が終わるまで待つ。 */
async function openWithProposals(): Promise<HTMLElement> {
  seedProjection();
  renderDialog();
  const enable = await screen.findByRole("button", { name: ENABLE_BUTTON });
  await screen.findByRole("button", { name: APPLY_BUTTON });
  const outer = enable.closest<HTMLElement>('[role="dialog"]');
  if (!outer) throw new Error("抽出画面の Dialog が見つからない");
  await settle(outer);
  return outer;
}

function confirmDialog(): HTMLElement | null {
  return screen.queryByRole("dialog", { name: CONFIRM_TITLE });
}

/** 「取り込みを有効にする…」→ 確認 → 「有効にする」。確認が閉じるまで待つ。 */
async function enableAndConfirm(): Promise<void> {
  await userEvent.click(screen.getByRole("button", { name: ENABLE_BUTTON }));
  const dialog = await screen.findByRole("dialog", { name: CONFIRM_TITLE });
  await settle(dialog);
  await userEvent.click(
    within(dialog).getByRole("button", { name: CONFIRM_OK }),
  );
  await waitFor(() => expect(confirmDialog()).toBeNull());
}

beforeAll(async () => {
  await i18next.changeLanguage("ja");
});
afterAll(async () => {
  await page.viewport(1280, VIEWPORT_HEIGHT);
});
afterEach(() => {
  cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
  policyMocks.get.mockReset();
  policyMocks.get.mockResolvedValue(reviewOnly(3));
  policyMocks.set.mockReset();
  policyMocks.set.mockRejectedValue(new Error("想定外の set"));
  _resetMutationAuthorityForTests();
  resetChronicleExtractionStoreForTests();
  publishScope(SCOPE_A);
  useTreeStore.setState({
    activeSceneId: undefined,
    nodes: [node("folder-a", "folder", null)],
  });
  apiMocks.listEvents.mockResolvedValue([]);
  extractionMocks.discoverChronicleTaskResumeCandidates.mockReset();
  extractionMocks.discoverChronicleTaskResumeCandidates.mockResolvedValue([]);
  extractionMocks.restoreChronicleExtractionReview.mockResolvedValue(null);
});

it("伏線の欄と帯が届いた後も狭い画面で年表の確認とフッターに到達できる", async () => {
  await page.viewport(320, VIEWPORT_HEIGHT);
  const dialog = await openWithProposals();
  expect(screen.queryByText("伏線の提案")).toBeNull();
  const {
    FORESHADOW_REVIEW_PROMPT_VERSION,
    FORESHADOW_REVIEW_RESPONSE_VERSION,
  } = await import("@/prompts/reviewPromptVersions");
  act(() =>
    useChronicleExtractionStore.setState({
      foreshadowReview: {
        ok: true,
        outcome: "accepted",
        candidates: [],
        dropped: [],
        sentEntries: [],
        sentForeshadowIds: [],
        counts: { droppedEntries: 0, detailsExcluded: 0 },
        maxCandidates: 14,
        atCandidateLimit: false,
        promptVersion: FORESHADOW_REVIEW_PROMPT_VERSION,
        responseVersion: FORESHADOW_REVIEW_RESPONSE_VERSION,
        view: {
          runId: "review",
          sceneNames: new Map(),
          unreadable: [
            { proposalId: "bad", code: "NEX_D4_UNREADABLE_REVISION" },
          ],
          dropped: [
            {
              sceneName: null,
              sceneUnavailableKey: null,
              reasonKey: "foreshadow.reviewExtract.dropped.invalid-link",
            },
          ],
          proposals: [
            {
              hypothesisId: "thread",
              blocked: false,
              setupProposals: [],
              payoffProposals: [],
              threadProposal: {
                payload: {
                  title: "鍵の行方",
                  intent: { kind: "leave" },
                  binding: { kind: "create-new" },
                },
              },
            },
          ],
        },
      },
    }),
  );
  for (const label of [
    "伏線の提案",
    "鍵の行方",
    "読めなかった提案 1 件",
    "取り込めなかった項目 1 件",
    APPLY_BUTTON,
  ]) {
    const el = screen.getByText(label);
    el.scrollIntoView({ block: "center" });
    await settle(dialog);
    const box = el.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().top);
    expect(box.bottom).toBeLessThanOrEqual(
      dialog.getBoundingClientRect().bottom,
    );
  }
  expectNoUnmockedInvoke();
});

for (const width of WIDTHS) {
  describe(`幅 ${width}px`, () => {
    beforeEach(async () => {
      await page.viewport(width, VIEWPORT_HEIGHT);
      // 幅が本当に効いたことを、測る前に確かめる。
      expect(window.innerWidth).toBe(width);
    });

    it("review-only：フッターに説明・有効化・キャンセル・取り込みが入り、枠の中に収まって重ならない", async () => {
      await openWithProposals();
      expect(screen.getByText(STOPPED_TEXT)).toBeInTheDocument();
      const footer = footerOf(ENABLE_BUTTON);
      expect(
        within(footer).getByRole("button", { name: "キャンセル" }),
      ).toBeInTheDocument();
      expect(
        within(footer).getByRole("button", { name: APPLY_BUTTON }),
      ).toBeInTheDocument();
      expect(
        within(footer).getByTestId("chronicle-extract-removed-approvals"),
      ).toBeInTheDocument();
      const g = footerGeometry(footer);
      report(`幅${width} review-only フッター`, g);
      expectFooterFits(g, `幅${width} review-only`);
      expectNoUnmockedInvoke();
    });

    it("確認の Dialog：枠の中に収まり、本文の行とボタンが重ならない", async () => {
      await openWithProposals();
      await userEvent.click(
        screen.getByRole("button", { name: ENABLE_BUTTON }),
      );
      const dialog = await screen.findByRole("dialog", { name: CONFIRM_TITLE });
      await settle(dialog);
      const g = confirmGeometry(dialog);
      report(`幅${width} 確認の Dialog`, g);
      expect(g.scrollWidth, `幅${width} 確認: scrollWidth`).toBeLessThanOrEqual(
        g.clientWidth + 1,
      );
      expect(g.outside, `幅${width} 確認: 枠の外へ出た要素`).toEqual([]);
      expect(
        g.overlaps.filter((o) => o.a !== "close" && o.b !== "close"),
        `幅${width} 確認: 重なった要素`,
      ).toEqual([]);
      expectNoUnmockedInvoke();
    });

    it("完了の文：有効化を確認まで通した後、フッターに収まる", async () => {
      await openWithProposals();
      // 確認の前の読み（版 3）と、送った後の読み直し（manual-apply 版 4）。
      policyMocks.get
        .mockResolvedValueOnce(reviewOnly(3))
        .mockResolvedValueOnce(manualApply(4));
      policyMocks.set.mockResolvedValueOnce(manualApply(4));
      await enableAndConfirm();
      await screen.findByText(DONE_TEXT);
      expect(policyMocks.set).toHaveBeenCalledWith({
        expectedVersion: 3,
        runtimeMode: "manual-apply",
        maintenanceEnabled: false,
        genericImportEnabled: false,
        backgroundAiEnabled: false,
      });
      expect(screen.queryByText(STOPPED_TEXT)).toBeNull();
      const g = footerGeometry(footerOf(DONE_TEXT));
      report(`幅${width} 完了の文 フッター`, g);
      expectFooterFits(g, `幅${width} 完了`);
      expectNoUnmockedInvoke();
    });

    it("失敗の文：送信が失敗したら、フッターに収まり、取り込みは止まったまま", async () => {
      await openWithProposals();
      policyMocks.get
        .mockResolvedValueOnce(reviewOnly(3))
        .mockResolvedValueOnce(reviewOnly(3));
      policyMocks.set.mockRejectedValueOnce(new Error("送信に失敗"));
      await enableAndConfirm();
      await screen.findByText(FAILED_TEXT);
      expect(screen.getByText(STOPPED_TEXT)).toBeInTheDocument();
      const g = footerGeometry(footerOf(FAILED_TEXT));
      report(`幅${width} 失敗の文 フッター`, g);
      expectFooterFits(g, `幅${width} 失敗`);
      expectNoUnmockedInvoke();
    });

    it("版違いの文（追加の検査）：読み直しで版が変わっていたら、フッターに収まる", async () => {
      await openWithProposals();
      policyMocks.get
        .mockResolvedValueOnce(reviewOnly(3))
        .mockResolvedValueOnce(reviewOnly(4));
      policyMocks.set.mockRejectedValueOnce(new Error("送信に失敗"));
      await enableAndConfirm();
      await screen.findByText(STALE_TEXT);
      const g = footerGeometry(footerOf(STALE_TEXT));
      report(`幅${width} 版違いの文 フッター`, g);
      expectFooterFits(g, `幅${width} 版違い`);
      expectNoUnmockedInvoke();
    });

    it("閉じる（×）と確認の題の文字行が重ならない（依頼の外の検査）", async () => {
      await openWithProposals();
      await userEvent.click(
        screen.getByRole("button", { name: ENABLE_BUTTON }),
      );
      const dialog = await screen.findByRole("dialog", { name: CONFIRM_TITLE });
      await settle(dialog);
      const g = confirmGeometry(dialog);
      report(`幅${width} 閉じる（×）と題`, {
        close: g.named.find((n) => n.name === "close"),
        titleLines: g.named.filter((n) => n.name.startsWith("title-line")),
        overlaps: g.overlaps.filter((o) => o.a === "close" || o.b === "close"),
      });
      expect(
        g.overlaps.filter((o) => o.a === "close" || o.b === "close"),
        `幅${width}: × と題の重なり`,
      ).toEqual([]);
    });
  });
}

describe("manual-apply（幅 320px）", () => {
  beforeEach(async () => {
    await page.viewport(320, VIEWPORT_HEIGHT);
    expect(window.innerWidth).toBe(320);
  });

  it("説明と有効化ボタンを出さず、取り込みのボタンだけがフッターに残る", async () => {
    policyMocks.get.mockResolvedValue(manualApply(3));
    seedProjection();
    renderDialog();
    await screen.findByRole("button", { name: APPLY_BUTTON });
    // 読み取りの結果が画面に反映されるまで待ってから、出ていないことを見る。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(policyMocks.get).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(STOPPED_TEXT)).toBeNull();
    expect(screen.queryByRole("button", { name: ENABLE_BUTTON })).toBeNull();
    await settle(screen.getByRole("dialog"));
    const g = footerGeometry(footerOf(APPLY_BUTTON));
    report("幅320 manual-apply フッター", g);
    expectFooterFits(g, "幅320 manual-apply");
    expectNoUnmockedInvoke();
  });
});
