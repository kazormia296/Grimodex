import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  buildChangeRows,
  readChronicleEventRecordComparison,
  type ChronicleEventRecordComparison,
} from "./chronicleRecordChange";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

const LOOKUP = {
  lanes: new Map([
    ["c1", "レーン一郎"],
    ["c2", "レーン二郎"],
  ]),
  scenes: new Map([["s1", "第一場"]]),
};

const DATE_NOT_COMPARED = { field: "date", kind: "notCompared" } as const;

function comparison(
  overrides: Partial<ChronicleEventRecordComparison> = {},
): ChronicleEventRecordComparison {
  return {
    title: { status: "same", value: "題" },
    date: { status: "same", value: null },
    participantIds: { status: "same", value: [] },
    sceneIds: { status: "same", value: [] },
    ...overrides,
  };
}

const VALID = {
  title: { status: "same", value: "題" },
  date: { status: "same", value: null },
  participantIds: { status: "same", value: ["c1"] },
  sceneIds: { status: "same", value: [] },
};

describe("取り込み記録の比較から違いの行を作る", () => {
  it("4 項目とも同じなら行を作らない", () => {
    expect(buildChangeRows(comparison(), LOOKUP)).toEqual([]);
  });

  it("題が変わったら、取り込んだ時と今の題を行にし、日時の 1 行を続ける", () => {
    const rows = buildChangeRows(
      comparison({ title: { status: "changed", then: "旧題", now: "新題" } }),
      LOOKUP,
    );
    expect(rows).toEqual([
      { field: "title", kind: "changed", then: "旧題", now: "新題" },
      DATE_NOT_COMPARED,
    ]);
  });

  it("記録に当時の名前が無い題は、比べずに「当時の名前が無い」の行にし、日時の 1 行を続ける", () => {
    const rows = buildChangeRows(
      comparison({
        title: { status: "notComparable", reason: "noTitleInRecord" },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([
      { field: "title", kind: "noName" },
      DATE_NOT_COMPARED,
    ]);
  });

  it("ほかの理由で比べられない項目は、その項目だけ行にし、ほかの違いは表示する", () => {
    const rows = buildChangeRows(
      comparison({
        title: { status: "notComparable", reason: "missingField" },
        sceneIds: { status: "changed", then: ["s1"], now: [] },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([
      { field: "title", kind: "notEnough" },
      DATE_NOT_COMPARED,
      {
        field: "scenes",
        kind: "changed",
        then: { names: ["第一場"], unknown: 0 },
        now: { names: [], unknown: 0 },
      },
    ]);
  });

  it("参加者は現在の名前にし、今の名前で引けない番号は件数だけ出す", () => {
    const rows = buildChangeRows(
      comparison({
        participantIds: {
          status: "changed",
          then: ["c1", "c9"],
          now: ["c2"],
        },
      }),
      LOOKUP,
    );
    expect(rows).toEqual([
      DATE_NOT_COMPARED,
      {
        field: "participants",
        kind: "changed",
        then: { names: ["レーン一郎"], unknown: 1 },
        now: { names: ["レーン二郎"], unknown: 0 },
      },
    ]);
  });

  it("日時の 1 行は、題の行の後、参加レーンの行の前に置く", () => {
    const rows = buildChangeRows(
      comparison({
        title: { status: "changed", then: "旧題", now: "新題" },
        participantIds: { status: "changed", then: [], now: ["c1"] },
      }),
      LOOKUP,
    );
    expect(rows.map((row) => row.field)).toEqual([
      "title",
      "date",
      "participants",
    ]);
  });

  it("日時だけが違う時は、違いの行を作らない（日時の 1 行も出さない）", () => {
    const rows = buildChangeRows(
      comparison({ date: { status: "changed", then: {}, now: {} } }),
      LOOKUP,
    );
    expect(rows).toEqual([]);
  });
});

describe("取り込み記録の読み取り", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it("projectId と eventId を渡し、取り込み記録が無い時は null を返す", async () => {
    vi.mocked(invoke).mockResolvedValue(null);
    await expect(
      readChronicleEventRecordComparison("p1", "e1"),
    ).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledWith("chronicle_event_record_comparison", {
      projectId: "p1",
      eventId: "e1",
    });
  });

  it("正しい形の応答は、そのまま返す", async () => {
    vi.mocked(invoke).mockResolvedValue(VALID);
    await expect(
      readChronicleEventRecordComparison("p1", "e1"),
    ).resolves.toEqual(VALID);
  });

  it.each([
    [
      "changed の題に now が無い",
      { ...VALID, title: { status: "changed", then: "旧" } },
    ],
    [
      "same の題が文字列でない",
      { ...VALID, title: { status: "same", value: 1 } },
    ],
    [
      "changed の参加者の番号に文字列でないものがある",
      {
        ...VALID,
        participantIds: { status: "changed", then: ["c1", 2], now: [] },
      },
    ],
    [
      "same の参照シーンが配列でない",
      { ...VALID, sceneIds: { status: "same", value: "s1" } },
    ],
    [
      "notComparable の理由が文字列でない",
      { ...VALID, sceneIds: { status: "notComparable" } },
    ],
    ["未知の状態", { ...VALID, title: { status: "unknown", value: "題" } }],
    ["配列の応答", []],
    [
      "日時の項目が無い",
      {
        title: VALID.title,
        participantIds: VALID.participantIds,
        sceneIds: VALID.sceneIds,
      },
    ],
  ])("%s は形が合わないものとして投げる", async (_label, value) => {
    vi.mocked(invoke).mockResolvedValue(value);
    await expect(
      readChronicleEventRecordComparison("p1", "e1"),
    ).rejects.toThrow("unexpected shape");
  });
});
