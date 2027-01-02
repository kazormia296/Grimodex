// @vitest-environment happy-dom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { changeUiLanguage } from "@/lib/i18n";
import {
  buildDroppedItemRows,
  buildForeshadowDroppedItemRows,
} from "@/application/narrative-extraction/d4DroppedItemRows";
import { prepareForeshadowReview } from "@/application/narrative-extraction/d4ForeshadowPlan";
import { buildNarrativeCorpusSnapshot } from "@/features/narrative-extraction/source/buildSnapshot";
import type {
  ForeshadowReviewCandidate,
  ForeshadowReviewDrop,
} from "../extraction/foreshadowReviewInput";
import { D4ReviewSection } from "./D4ReviewSection";

const empty = {
  runId: null,
  proposals: [],
  unreadable: [],
  dropped: [],
  sceneNames: new Map<string, string>(),
};
afterEach(async () => {
  vi.unstubAllGlobals();
  await changeUiLanguage("ja");
});

it("0 件なら欄も帯も出さない", () => {
  expect(
    render(<D4ReviewSection view={empty} onDiscard={vi.fn()} />).container,
  ).toBeEmptyDOMElement();
});

it.each([
  [
    "ja",
    "読めなかった提案 1 件",
    "取り込めなかった項目 3 件",
    "もう一度見直すと取り込める場合があります。",
    "引用が本文と一致しません",
    "根拠が複数の場面にまたがっています",
    "この提案を破棄",
  ],
  [
    "en",
    "Unreadable proposals: 1",
    "Items not imported: 3",
    "Running the review again may import them.",
    "The quote does not match the scene text",
    "The evidence spans more than one scene",
    "Discard this proposal",
  ],
])(
  "%s で二つの帯、伏線とプロットの理由、確認後だけ破棄",
  async (lng, unreadable, dropped, hint, quote, mixed, discard) => {
    await changeUiLanguage(lng);
    const onDiscard = vi.fn();
    const confirm = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    vi.stubGlobal("confirm", confirm);
    const view = {
      ...empty,
      runId: "d4",
      unreadable: [{ proposalId: "p", code: "NEX_D4_UNREADABLE_PAYLOAD" }],
      dropped: [
        ...buildForeshadowDroppedItemRows(
          [
            { index: 10, reason: "invalid-quote", sceneId: "rain" },
            { index: 0, reason: "mixed-scene" },
          ],
          (id) => (id === "rain" ? "駅" : null),
        ),
        ...buildDroppedItemRows(
          [
            {
              documentRef: "D1",
              index: 0,
              reason: "empty-refs",
              ref: "x",
              phaseType: "turn",
            },
          ],
          () => "港",
        ),
      ],
    };
    render(<D4ReviewSection view={view} onDiscard={onDiscard} />);
    for (const text of [unreadable, dropped, hint, mixed])
      expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText(`駅 ${quote}`)).toBeVisible();
    expect(screen.getByText(mixed).closest("li")?.textContent).toBe(mixed);
    expect(screen.getByText(/港/u)).toBeVisible();
    const button = screen.getByRole("button", { name: discard });
    fireEvent.click(button);
    expect(onDiscard).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onDiscard).toHaveBeenCalledWith("p");
  },
);

it.each([
  [
    "invalid-candidate",
    "AI の返事の形が読めませんでした",
    "The AI's reply could not be read",
  ],
  [
    "unknown-existing-foreshadow",
    "結び付け先の伏線が見つかりません",
    "The foreshadow it refers to was not found",
  ],
  [
    "candidate-without-setup-or-payoff",
    "仕込みの場面も回収の場面もありません",
    "It has neither a setup nor a payoff scene",
  ],
  [
    "placeholder-evidence",
    "根拠が本文の文ではなく、仮の言葉になっています",
    "The evidence is a placeholder, not text from the scene",
  ],
  [
    "unknown-source",
    "どの場面のことか分かりません",
    "The scene it refers to could not be identified",
  ],
  [
    "no-evidence",
    "根拠になる文がありません",
    "There is no supporting sentence",
  ],
  [
    "invalid-link",
    "既存の伏線への結び付け方が正しくありません",
    "The link to the existing foreshadow is not valid",
  ],
] as const)(
  "取り込めなかった伏線の理由 %s を日英で表示する",
  (reason, ja, en) => expectReason([{ index: 0, reason }], ja, en),
);

async function expectReason(
  drops: readonly ForeshadowReviewDrop[],
  ja: string,
  en: string,
) {
  const dropped = buildForeshadowDroppedItemRows(drops, () => null);
  for (const [lng, text] of [
    ["ja", ja],
    ["en", en],
  ]) {
    await changeUiLanguage(lng);
    const { unmount } = render(
      <D4ReviewSection view={{ ...empty, dropped }} onDiscard={vi.fn()} />,
    );
    expect(screen.getByRole("listitem").textContent).toBe(text);
    unmount();
  }
}

const mark = (quote: string, sceneId = "a") => ({
  sceneId,
  explanation: "鍵の行方",
  citations: [{ sourceRef: sceneId === "a" ? "S0001" : "S0002", quote }],
});
const setup = mark("鍵を拾う。");

async function prepare(changes: Partial<ForeshadowReviewCandidate>) {
  const createdAt = "2026-12-01T00:00:00Z";
  const result = await buildNarrativeCorpusSnapshot({
    snapshotId: "snapshot",
    language: "ja",
    origin: { kind: "grimodex-project", projectId: "project" },
    createdAt,
    omissions: [],
    documents: ["雨が降る。鍵を拾う。雨が降る。扉を開ける。", "鍵を返す。"].map(
      (text, orderIndex) => ({
        sourceKey: `scene-${orderIndex}`,
        parentSourceKey: null,
        title: "駅",
        orderIndex,
        proseMirrorJson: JSON.stringify({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text }] }],
        }),
        origin: {
          kind: "project-node",
          projectId: "project",
          nodeId: orderIndex === 0 ? "a" : "b",
          sourceVersion: 1,
          sourceUpdatedAt: createdAt,
          sourceUri: null,
        },
      }),
    ),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return prepareForeshadowReview(result.snapshot, {
    ok: true,
    outcome: "accepted",
    candidates: [
      {
        title: "鍵",
        intent: "鍵を使う",
        rationale: "鍵を拾った",
        centralConcern: "鍵の行方",
        entryIds: [],
        removedEntryIdCount: 0,
        setups: [setup],
        payoffs: [],
        links: [],
        ...changes,
      },
    ],
    dropped: [],
    sentEntries: [],
    sentForeshadowIds: [],
    counts: { droppedEntries: 0, detailsExcluded: 0 },
    maxCandidates: 14,
    atCandidateLimit: false,
    promptVersion: "foreshadow-review-prompt@3",
    responseVersion: "foreshadow-review-response@1",
  });
}

const insufficient = [
  "この伏線は、取り込むための情報がまだ足りません。",
  "This foreshadow does not yet have enough detail to import.",
] as const;

it.each([
  [
    "同じ場面だけの仕込みと回収",
    {
      payoffs: [mark("扉を開ける。")],
      links: [{ setupIndex: 0, payoffIndex: 0 }],
    },
    "この場面だけでは、仕込みと回収の両方を指せません。",
    "This passage alone cannot point to both a setup and a payoff.",
  ],
  [
    "同じ位置の印の重複",
    { setups: [setup, setup] },
    "同じ引用を持つ印が 2 つあるため、取り込めませんでした。",
    "Two marks quote the same passage, so it could not be imported.",
  ],
  [
    "引用が複数箇所に一致",
    { setups: [mark("雨が降る。")] },
    "引用の文が本文に 2 か所以上あるため、どこを指すか決められませんでした。",
    "The quoted sentence appears more than once in the text, so its place could not be decided.",
  ],
  ["仕込みだけで関心が空", { centralConcern: " " }, ...insufficient],
  [
    "新規伏線の下限未満",
    { setups: [], payoffs: [mark("扉を開ける。"), mark("鍵を返す。", "b")] },
    ...insufficient,
  ],
  [
    "引用が本文にない",
    { setups: [mark("晴れた。")] },
    "引用が本文と一致しません",
    "The quote does not match the scene text",
  ],
] as const)(
  "後段の判定：%s の理由を日英で表示する",
  async (_, changes, ja, en) => {
    const { dropped } = await prepare(changes);
    await expectReason(dropped, ja, en);
  },
);

it("後段の判定：引用が本文の一か所だけに一致すれば提案を残す", async () => {
  const { items, dropped } = await prepare({});
  expect(dropped).toEqual([]);
  expect(items).toMatchObject([{ anchors: [{ quote: "鍵を拾う。" }] }]);
});
