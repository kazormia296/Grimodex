import { beforeEach, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { getCodexEntry } from "../api";
import { getPhase } from "../phaseApi";
import { createCodexDraftBase } from "./codexDraftRestore";
import { assertPhaseStillBased, phaseDraftBase } from "./phaseDraftRestore";

vi.mock("../api", () => ({ getCodexEntry: vi.fn() }));
vi.mock("../phaseApi", () => ({ getPhase: vi.fn() }));

const documentKey = { kind: "codex", id: "entry", phaseId: null } as const;
const view = { documentKey, entryId: "entry", retired: true };
const entryIds = { id: "entry", projectId: "project" };

function markedSummary(model: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "元の文",
            marks: [{ type: "authorship", attrs: { source: "ai", model } }],
          },
        ],
      },
    ],
  });
}

function storedRow(summary: string | null) {
  return { ...entryIds, summary } as NonNullable<
    Awaited<ReturnType<typeof getCodexEntry>>
  >;
}

function restoredSummary(summary: string | null) {
  const base = createCodexDraftBase(storedRow(summary), documentKey);
  base.retired = true;
  base.restored.add("summary");
  return base;
}

beforeEach(() => vi.resetAllMocks());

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

it("Codex の表示が同じでも出典の属性だけ変わったら競合にする", async () => {
  const base = restoredSummary(markedSummary("mock/old"));
  vi.mocked(getCodexEntry).mockResolvedValue(
    storedRow(markedSummary("mock/new")),
  );

  expect(base.saved.summary).toBe("元の文");
  await expect(base.assertStillBased({ summary: "下書き" })).rejects.toThrow(
    "codex entry changed since the draft",
  );
});

function reorderedMarkedSummary() {
  return JSON.stringify(
    {
      content: [
        {
          content: [
            {
              marks: [
                {
                  attrs: { model: "mock/one", source: "ai" },
                  type: "authorship",
                },
              ],
              text: "元の文",
              type: "text",
            },
          ],
          type: "paragraph",
        },
      ],
      type: "doc",
    },
    null,
    2,
  );
}

it("Codex の同じ mark のキー順・空白の差は競合にしない", async () => {
  const base = restoredSummary(markedSummary("mock/one"));
  vi.mocked(getCodexEntry).mockResolvedValue(
    storedRow(reorderedMarkedSummary()),
  );

  await expect(
    base.assertStillBased({ summary: "下書き" }),
  ).resolves.toBeUndefined();
});

it("保存先が土台から動いても、取り戻した出典付き文書と同等なら許す", async () => {
  const base = restoredSummary("前の文");
  vi.mocked(getCodexEntry).mockResolvedValue(
    storedRow(reorderedMarkedSummary()),
  );

  await expect(
    base.assertStillBased({ summary: markedSummary("mock/one") }, "document"),
  ).resolves.toBeUndefined();
});

it.each([
  ["出典だけ違う", markedSummary("mock/another")],
  [
    "照合で落ちる属性がある",
    markedSummary("mock/one").replace('"source"', '"unrecognized"'),
  ],
])("文書の表示が同じでも競合にする: %s", async (_label, live) => {
  const base = restoredSummary("前の文");
  vi.mocked(getCodexEntry).mockResolvedValue(storedRow(live));

  await expect(
    base.assertStillBased({ summary: markedSummary("mock/one") }, "document"),
  ).rejects.toThrow("codex entry changed since the draft");
});

it("明示しない doc 形の下書きは JSON 文字列そのものと比べる", async () => {
  const base = restoredSummary("前の文");
  const summary = summaryDocFromPlain("元の文");
  vi.mocked(getCodexEntry)
    .mockResolvedValueOnce(storedRow(summary))
    .mockResolvedValueOnce(storedRow(summaryDocFromPlain(summary)));

  await expect(base.assertStillBased({ summary })).rejects.toThrow(
    "codex entry changed since the draft",
  );
  await expect(base.assertStillBased({ summary })).resolves.toBeUndefined();
  base.wrote({ summary });
  expect(base.saved.summary).toBe(summary);
});

it.each([
  ["表示も変わった", storedRow("別の文")],
  ["行が消えた", undefined],
  [
    "平文化で落ちる属性がある",
    storedRow(markedSummary("mock/one").replace('"source"', '"unrecognized"')),
  ],
])("Codex の取り戻しを保存しない: %s", async (_label, latest) => {
  const base = restoredSummary(markedSummary("mock/one"));
  vi.mocked(getCodexEntry).mockResolvedValue(latest);

  await expect(base.assertStillBased({ summary: "下書き" })).rejects.toThrow(
    "codex entry changed since the draft",
  );
});

it("Codex の保存先が下書きと同等なら許すが、出典付きの同じ平文は許さない", async () => {
  const base = restoredSummary("前の文");
  vi.mocked(getCodexEntry)
    .mockResolvedValueOnce(storedRow(summaryDocFromPlain("元の文")))
    .mockResolvedValueOnce(storedRow(markedSummary("mock/one")));
  const draft = { summary: "元の文" };

  await expect(base.assertStillBased(draft)).resolves.toBeUndefined();
  await expect(base.assertStillBased(draft)).rejects.toThrow(
    "codex entry changed since the draft",
  );
});

it("Codex 本体の NULL と空文書は区別しない", async () => {
  const base = restoredSummary(null);
  vi.mocked(getCodexEntry).mockResolvedValue(
    storedRow(summaryDocFromPlain("")),
  );

  await expect(
    base.assertStillBased({ summary: "下書き" }),
  ).resolves.toBeUndefined();
});

it("別欄の保存と読み直しでは Codex の概要の土台を替えない", async () => {
  const base = restoredSummary(markedSummary("mock/old"));
  const latest = storedRow(markedSummary("mock/new"));
  vi.mocked(getCodexEntry).mockResolvedValue(latest);
  await base.assertStillBased({ notes: "短いメモ" });
  expect(getCodexEntry).not.toHaveBeenCalled();

  base.wrote({ notes: "短いメモ" });
  base.load(latest, ["content"]);
  await expect(base.assertStillBased({ summary: "下書き" })).rejects.toThrow(
    "codex entry changed since the draft",
  );
});

it.each([
  ["別の平文を書いた", "前の文", "新しい文", summaryDocFromPlain("新しい文")],
  [
    "Native が出典を維持した",
    markedSummary("mock/one"),
    "元の文",
    markedSummary("mock/one"),
  ],
  [
    "手元を保持した行に同じ平文があった",
    "前の文",
    "元の文",
    markedSummary("mock/one"),
  ],
])(
  "Codex の保存成功後も、次の取り戻しに保存値を使う: %s",
  async (_label, initial, plain, stored) => {
    const base = restoredSummary(initial);
    const latest = storedRow(stored);
    base.wrote({ summary: plain }, latest);
    expect(base.saved.summary).toBe(plain);
    expect(base.restored.has("summary")).toBe(false);
    base.restored.add("summary");
    vi.mocked(getCodexEntry).mockResolvedValue(latest);

    await expect(
      base.assertStillBased({ summary: "次の文" }),
    ).resolves.toBeUndefined();
    vi.mocked(getCodexEntry).mockResolvedValue(
      storedRow(markedSummary("mock/another")),
    );
    await expect(base.assertStillBased({ summary: "次の文" })).rejects.toThrow(
      "codex entry changed since the draft",
    );
  },
);

it.each([
  ["書込み版あり", reorderedMarkedSummary()],
  ["書込み版不明", null],
])(
  "Codex の文書保存後の控えは平文、照合の土台は確認できた保存値だけ: %s",
  (_label, stored) => {
    const base = restoredSummary("前の文");
    const summary = markedSummary("mock/one");
    base.wrote(
      { summary, content: summary, notes: "{}" },
      stored === null ? undefined : storedRow(stored),
      "document",
    );

    expect.soft(base.saved).toEqual({
      summary: "元の文",
      content: summary,
      notes: "",
    });
    expect(base.storedSummary).toBe(stored);
    expect(base.restored.has("summary")).toBe(false);
  },
);

it("Codex の書込み版の保存値を確認できなければ送った平文を土台にしない", async () => {
  const base = restoredSummary("前の文");
  base.wrote({ summary: "新しい文" });
  expect(base.saved.summary).toBe("新しい文");
  base.restored.add("summary");
  vi.mocked(getCodexEntry).mockResolvedValue(
    storedRow(summaryDocFromPlain("新しい文")),
  );

  await expect(base.assertStillBased({ summary: "次の文" })).rejects.toThrow(
    "codex entry changed since the draft",
  );
});

it.each([null, "", "合成の短い文"])(
  "Phase の下書きの土台で継承・空・値を区別する (平文=%j)",
  async (plain) => {
    const phase = {
      version: 2,
      summaryOverride: plain === null ? null : summaryDocFromPlain(plain),
    };
    expect.soft(phaseDraftBase("summary", phase, 2)).toBe(plain);
    vi.mocked(getPhase).mockResolvedValue(
      phase as Awaited<ReturnType<typeof getPhase>>,
    );
    const draft = {
      value: "下書き",
      base: plain,
      initialVersion: 2,
      verify: true,
    };
    await expect(
      assertPhaseStillBased("summary", "phase", draft, view),
    ).resolves.toBeUndefined();
  },
);

it("Phase の空の上書きを継承と同一視しない", async () => {
  vi.mocked(getPhase).mockResolvedValue({
    summaryOverride: summaryDocFromPlain(""),
  } as Awaited<ReturnType<typeof getPhase>>);
  const draft = {
    value: "下書き",
    base: null,
    initialVersion: 2,
    verify: true,
  };
  await expect(
    assertPhaseStillBased("summary", "phase", draft, view),
  ).rejects.toThrow("phase changed since the draft");
});
