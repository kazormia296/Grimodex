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

beforeEach(() => vi.clearAllMocks());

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
