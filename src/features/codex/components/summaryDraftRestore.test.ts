import { beforeEach, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { detailDraftKey } from "@/features/editor/document/documentKey";
import { holdDetachedDraft, takeDetachedDraft } from "@/hooks/detachedDrafts";
import { getCodexEntry } from "../api";
import { getPhase, type CodexEntryPhase } from "../phaseApi";
import { createCodexDraftBase } from "./codexDraftRestore";
import {
  assertPhaseStillBased,
  phaseDraftBase,
  type PhaseDraft,
} from "./phaseDraftRestore";

vi.mock("../api", () => ({ getCodexEntry: vi.fn() }));
vi.mock("../phaseApi", () => ({ getPhase: vi.fn() }));

const documentKey = { kind: "codex", id: "entry", phaseId: null } as const;
const phaseId = "phase";
const view = {
  documentKey: { ...documentKey, phaseId },
  entryId: "entry",
  retired: false,
};
const draft = (base: PhaseDraft["base"], value = "下書き"): PhaseDraft => ({
  value,
  base,
  initialVersion: 2,
  verify: true,
});
const live = (row: Partial<CodexEntryPhase> | undefined) =>
  vi.mocked(getPhase).mockResolvedValue(row as CodexEntryPhase | undefined);
const marked = (model: string, text = "短文") =>
  JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [
              {
                type: "authorship",
                attrs: { source: "ai", model },
              },
            ],
          },
        ],
      },
    ],
  });

beforeEach(() => {
  vi.clearAllMocks();
  useExternalWriteStore.getState().clear();
});

it("Codex の下書きは文書の平文を土台にし、保存形式だけ変わっても復元できる", async () => {
  const plain = "合成の短い文";
  const entry = { id: "entry", projectId: "project", summary: plain };
  const base = createCodexDraftBase(entry, documentKey);
  const latest = { ...entry, summary: summaryDocFromPlain(plain) };
  vi.mocked(getCodexEntry).mockResolvedValue(
    latest as Awaited<ReturnType<typeof getCodexEntry>>,
  );
  base.restored.add("summary");

  await expect
    .soft(base.assertStillBased({ summary: "下書き" }))
    .resolves.toBeUndefined();
  base.load(latest);
  expect(base.saved.summary).toBe(plain);
});

it("取り戻した段階概要は出典の属性だけ変わった行にも送らず、既存の帯に回す", async () => {
  const phase = { version: 1, summaryOverride: marked("old") };
  const original = draft(phaseDraftBase("summary", phase, 1));
  const send = vi.fn();
  let restored: PhaseDraft | undefined;
  holdDetachedDraft<PhaseDraft["base"]>("phase-summary-test", {
    status: () => "unsaved",
    cancel: vi.fn(),
    flush: async () => {},
    read: () => ({ value: original.value, base: original.base }),
  });
  takeDetachedDraft<PhaseDraft["base"]>(
    "phase-summary-test",
    () => ({
      canRestore: () => true,
      isEdited: () => false,
      restore: ({ value, base }) => {
        restored = draft(base, value!);
      },
    }),
    () => true,
  );
  expect(restored).toBeDefined();
  live({ version: 2, summaryOverride: marked("new") });

  await expect(
    assertPhaseStillBased("summary", phaseId, restored!, view).then(send),
  ).rejects.toThrow("phase changed since the draft");
  expect(send).not.toHaveBeenCalled();
  expect(useExternalWriteStore.getState().conflicts).toMatchObject([
    {
      documentKey: detailDraftKey(view.documentKey),
      entityId: phaseId,
      opType: "phase.update",
    },
  ]);
});

it.each([null, "", summaryDocFromPlain("短文")])(
  "同じ版の土台は概要の生値を持ち、版が違えば不明になる (%j)",
  (summaryOverride) => {
    const row = { version: 2, summaryOverride };
    expect(phaseDraftBase("summary", row, 2)).toBe(summaryOverride);
    expect(phaseDraftBase("summary", row, 1)).toBeUndefined();
  },
);

const docLikeText = summaryDocFromPlain("短文");
const ambiguous = '{"type":"doc","content":[{"type":"unsupported"}]}';

it.each([
  ["継承", null, null, "下書き"],
  ["空の平文と空の文書", "", summaryDocFromPlain(""), "下書き"],
  ["無印の平文と文書", "短文", docLikeText, "下書き"],
  [
    "出典付きの同じ文書の表記差",
    marked("old"),
    `  ${marked("old")}\n`,
    "下書き",
  ],
  ["無印で既に下書きと同じ", "旧", summaryDocFromPlain("下書き"), "下書き"],
  [
    "doc 形の平文そのものが保存されている",
    "旧",
    summaryDocFromPlain(docLikeText),
    docLikeText,
  ],
] as const)(
  "段階概要を保存できる: %s",
  async (_label, base, summaryOverride, value) => {
    live({ summaryOverride });
    await expect(
      assertPhaseStillBased("summary", phaseId, draft(base, value), view),
    ).resolves.toBeUndefined();
  },
);

it.each([
  ["継承と空", null, summaryDocFromPlain(""), "下書き"],
  ["空と継承", "", null, "下書き"],
  ["土台が不明", undefined, "短文", "短文"],
  ["下書きと同じ平文に印がある", "旧", marked("new", "下書き"), "下書き"],
  ["doc 形に見える平文は文書として照合しない", "旧", docLikeText, docLikeText],
  ["曖昧な文書は同じ生値でも不明", ambiguous, ambiguous, "下書き"],
] as const)(
  "段階概要を競合に回す: %s",
  async (_label, base, summaryOverride, value) => {
    live({ summaryOverride });
    await expect(
      assertPhaseStillBased("summary", phaseId, draft(base, value), view),
    ).rejects.toThrow("phase changed since the draft");
  },
);

it("文書の下書きを二重に包まず、同じ出典の保存済み文書と照合する", async () => {
  const value = marked("draft");
  live({ summaryOverride: ` ${value}\n` });
  await expect(
    assertPhaseStillBased(
      "summary",
      phaseId,
      { ...draft("旧", value), summaryDocument: true },
      view,
    ),
  ).resolves.toBeUndefined();
});

it.each([
  [marked("old"), marked("draft"), marked("new")],
  [undefined, marked("draft"), marked("draft")],
  ["短文", ambiguous, "短文"],
  [null, summaryDocFromPlain(""), null],
])(
  "出典・不明な土台・解釈不能な下書きを照合する (%j)",
  async (base, value, stored) => {
    live({ summaryOverride: stored });
    const result = assertPhaseStillBased(
      "summary",
      phaseId,
      { ...draft(base, value), summaryDocument: true },
      view,
    );
    if (stored === null) await expect(result).resolves.toBeUndefined();
    else await expect(result).rejects.toThrow("phase changed since the draft");
  },
);

it("段階の行が無ければ継承が土台でも競合する", async () => {
  live(undefined);
  await expect(
    assertPhaseStillBased("summary", phaseId, draft(null), view),
  ).rejects.toThrow("phase changed since the draft");
});

it("段階本文は引き続き文字列の完全一致で照合する", async () => {
  live({ contentOverride: docLikeText });
  await expect(
    assertPhaseStillBased("content", phaseId, draft(docLikeText), view),
  ).resolves.toBeUndefined();
  await expect(
    assertPhaseStillBased("content", phaseId, draft("短文"), view),
  ).rejects.toThrow("phase changed since the draft");
});
