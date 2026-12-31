import { describe, expect, it, vi } from "vitest";

import {
  judgeResume,
  type ResumeExposure,
  type ResumeExposureItem,
  type ResumeJudgement,
  type ResumeJudgeNow,
} from "./agentRunResumeJudge.js";
import type { CodexEntryPhase } from "./readDomain/db/schema.js";
import * as visibility from "./readDomain/features/codex/context/codexAiVisibility.js";
import { buildSceneTimeIndex } from "./readDomain/features/codex/context/sceneTimeIndex.js";

const base = {
  id: "entry",
  contextMode: "always",
  summary: null,
  content: "基本設定",
  version: 1,
};
const hidden = { ...base, contextMode: "hidden", version: 2 };
const sceneTimeIndex = {
  ...buildSceneTimeIndex([]),
  readingOrder: new Map([
    ["before", 0],
    ["start", 1],
    ["after", 2],
  ]),
  liveSceneCount: 3,
};

const phase = (overrides: Partial<CodexEntryPhase> = {}): CodexEntryPhase => ({
  id: "p1",
  entryId: base.id,
  anchorNodeId: "before",
  label: "第1段階",
  summaryOverride: null,
  contentOverride: "段階の本文",
  contextModeOverride: "always",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  version: 1,
  ...overrides,
});

const tool: ResumeExposureItem = {
  entryId: base.id,
  entryVersion: 1,
  appliedPhases: [],
  released: false,
  source: "tool",
  toolCallId: "call-1",
};
const releasedTool: ResumeExposureItem = {
  ...tool,
  entryVersion: hidden.version,
  appliedPhases: [{ phaseId: "p1", phaseVersion: 1 }],
  released: true,
};
const injection: ResumeExposureItem = {
  entryId: base.id,
  entryVersion: 1,
  source: "injection",
  appliedPhases: [{ phaseId: "p1", phaseVersion: 1 }],
  released: false,
};
const summaryPhase = phase({
  summaryOverride: "段階の要約",
  contentOverride: null,
});
const bodyPhase = phase({ id: "p2", anchorNodeId: "start" });
const releasedInjection: ResumeExposureItem = {
  ...injection,
  entryVersion: hidden.version,
  released: true,
};
const publicSummaryOverHiddenBase = {
  entries: [hidden],
  phases: [{ ...summaryPhase, summaryOverride: "別の要約" }],
};

const exposure = (
  items: readonly ResumeExposureItem[] = [tool],
): ResumeExposure => ({
  anchorSceneId: "start",
  complete: true,
  items,
});
const now = (overrides: Partial<ResumeJudgeNow> = {}): ResumeJudgeNow => ({
  entries: [base],
  phases: [],
  sceneTimeIndex,
  resolutionMode: { kind: "resolved", mode: "reading" },
  ...overrides,
});

const skipped = { kind: "strip", toolCallIds: ["call-1"] } as const;
const blocked = { kind: "blocked_hidden" } as const;
const unverifiable = { kind: "unverifiable" } as const;
const allowed = { kind: "continue" } as const;

interface Case {
  name: string;
  before: ResumeExposure | null | undefined;
  current: ResumeJudgeNow | { available: false };
  expected: ResumeJudgement;
}

describe("再開の判定", () => {
  const laterHidden = phase({
    anchorNodeId: "after",
    contextModeOverride: "hidden",
  });
  it.each(["注入", "更新対象", "版が違う読み"])(
    "%s：latest の照合を指定した時だけ後の非公開で止める",
    (kind) => {
      const before =
        kind === "更新対象"
          ? { ...exposure([]), updateTargetIds: [base.id] }
          : exposure([
              kind === "注入"
                ? { ...injection, appliedPhases: [] }
                : { ...tool, entryVersion: 0 },
            ]);
      const current = now({ phases: [laterHidden] });
      expect(judgeResume(before, current)).toEqual(
        kind === "版が違う読み" ? skipped : allowed,
      );
      expect(judgeResume({ ...before, checkLatest: true }, current)).toEqual(
        blocked,
      );
    },
  );
  it("latest で再公開した項目と版が同じ道具の読みはそのまま送る", () => {
    const before = { ...exposure(), checkLatest: true };
    expect(judgeResume(before, now())).toEqual(allowed);
    expect(
      judgeResume(
        before,
        now({
          phases: [
            phase({ anchorNodeId: "start", contextModeOverride: "hidden" }),
            phase({ id: "public", anchorNodeId: "after" }),
          ],
        }),
      ),
    ).toEqual(allowed);
    expect(judgeResume(before, now({ entries: [] }))).toEqual(skipped);
  });
  it.each<Case>([
    {
      name: "公開の段階で解除した読みと同じ項目でも、基本設定が非公開なら引数は送らない",
      before: { ...exposure([releasedInjection]), updateTargetIds: [base.id] },
      current: now(publicSummaryOverHiddenBase),
      expected: blocked,
    },
    {
      name: "変化がない",
      before: exposure(),
      current: now(),
      expected: allowed,
    },
    {
      name: "露出した基本設定が hidden になった",
      before: exposure(),
      current: now({ entries: [hidden] }),
      expected: blocked,
    },
    {
      name: "露出した基本設定が hidden になり、別の本文で公開されている",
      before: exposure(),
      current: now({ entries: [hidden], phases: [phase()] }),
      expected: blocked,
    },
    {
      name: "公開の基本設定を注入した後に基本設定が hidden になり、公開の P1 が別の要約で解除しても再開を拒む",
      before: exposure([injection]),
      current: now(publicSummaryOverHiddenBase),
      expected: blocked,
    },
    {
      name: "P1 が解除した項目を注入した後も基本設定が hidden で同じ版の P1 が解除していれば続ける",
      before: exposure([releasedInjection]),
      current: now(publicSummaryOverHiddenBase),
      expected: allowed,
    },
    {
      name: "公開の基本設定を注入した後に基本設定が不明なモードになり、公開の P1 で解除されても再開を拒む",
      before: exposure([injection]),
      current: now({
        ...publicSummaryOverHiddenBase,
        entries: [{ ...hidden, contextMode: "weird" }],
      }),
      expected: blocked,
    },
    {
      name: "解除していた段階が hidden になった",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase({ contextModeOverride: "hidden" })],
      }),
      expected: blocked,
    },
    {
      name: "解除していた段階が起点より後ろに外れた",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase({ anchorNodeId: "after" })],
      }),
      expected: blocked,
    },
    {
      name: "P1 が公開した項目で露出した P2 の本文が親の版を変えずに hidden になった",
      before: exposure([
        {
          ...releasedTool,
          appliedPhases: [
            ...releasedTool.appliedPhases,
            { phaseId: "p2", phaseVersion: 1 },
          ],
        },
      ]),
      current: now({
        entries: [hidden],
        phases: [
          phase(),
          phase({
            id: "p2",
            anchorNodeId: "start",
            contentOverride: "上書き本文",
            contextModeOverride: "hidden",
            version: 2,
          }),
        ],
      }),
      expected: blocked,
    },
    {
      name: "公開の基本設定を tool で露出した後に段階だけが hidden になった",
      before: exposure(),
      current: now({ phases: [phase({ contextModeOverride: "hidden" })] }),
      expected: allowed,
    },
    {
      name: "注入で露出した段階が hidden になった",
      before: exposure([injection]),
      current: now({ phases: [phase({ contextModeOverride: "hidden" })] }),
      expected: blocked,
    },
    {
      name: "注入で露出した項目が hidden になった",
      before: exposure([injection]),
      current: now({
        entries: [hidden],
        phases: [phase({ contextModeOverride: null })],
      }),
      expected: blocked,
    },
    {
      name: "注入で露出した段階が公開のまま変化していない",
      before: exposure([injection]),
      current: now({ phases: [phase()] }),
      expected: allowed,
    },
    {
      name: "露出していない段階が hidden になった",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [
          phase(),
          phase({
            id: "p2",
            anchorNodeId: "start",
            contextModeOverride: "hidden",
          }),
        ],
      }),
      expected: allowed,
    },
    {
      name: "注入の記録がない",
      before: null,
      current: now(),
      expected: unverifiable,
    },
    {
      name: "露出の記録が未定義",
      before: undefined,
      current: now(),
      expected: unverifiable,
    },
    {
      name: "根拠のない結果があり露出の記録が不完全",
      before: { ...exposure([]), complete: false },
      current: now(),
      expected: unverifiable,
    },
    {
      name: "本文の編集で項目の版が進んだ",
      before: exposure(),
      current: now({ entries: [{ ...base, content: "改稿", version: 2 }] }),
      expected: skipped,
    },
    {
      name: "公開モード間の変更で項目の版が進んだ",
      before: exposure(),
      current: now({
        entries: [{ ...base, contextMode: "mentioned", version: 2 }],
      }),
      expected: skipped,
    },
    {
      name: "公開モード間の変更で項目の版が同じ",
      before: exposure(),
      current: now({ entries: [{ ...base, contextMode: "mentioned" }] }),
      expected: allowed,
    },
    {
      name: "解除中に tool で露出した項目の基本設定が公開に戻り、版が進んだら結果を除外する",
      before: exposure([releasedTool]),
      current: now({ entries: [{ ...base, version: 3 }], phases: [phase()] }),
      expected: skipped,
    },
    {
      name: "解除中に tool で露出した項目の基本設定が公開に戻り、同じ版なら続ける",
      before: exposure([releasedTool]),
      current: now({
        entries: [{ ...base, version: releasedTool.entryVersion }],
        phases: [phase()],
      }),
      expected: allowed,
    },
    {
      name: "解除中に注入した項目の基本設定が公開に戻り、版が進んでも続ける",
      before: exposure([releasedInjection]),
      current: now({ entries: [{ ...base, version: 3 }], phases: [phase()] }),
      expected: allowed,
    },
    {
      name: "解決モードが変わっても露出した内容が変わらない",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase()],
        resolutionMode: { kind: "resolved", mode: "story" },
      }),
      expected: allowed,
    },
    {
      name: "露出した公開段階の版だけが進んだ",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase({ contentOverride: "改稿", version: 2 })],
      }),
      expected: skipped,
    },
    {
      name: "注入で露出した公開項目の版だけが進んだ",
      before: exposure([injection]),
      current: now({ entries: [{ ...base, version: 2 }], phases: [phase()] }),
      expected: allowed,
    },
    {
      name: "注入で露出した公開項目が段階ごと削除された",
      before: exposure([injection]),
      current: now({ entries: [] }),
      expected: allowed,
    },
    {
      name: "注入で露出した公開段階の版だけが進んだ",
      before: exposure([injection]),
      current: now({ phases: [phase({ version: 2 })] }),
      expected: allowed,
    },
    {
      name: "注入で露出した項目は公開のまま起点の場面が解決不能になった",
      before: { ...exposure([injection]), anchorSceneId: "missing" },
      current: now({ phases: [phase()] }),
      expected: allowed,
    },
    {
      name: "注入と tool の露出があり tool で露出した項目だけ版が進んだ",
      before: exposure([injection, { ...tool, entryId: "tool-entry" }]),
      current: now({
        entries: [base, { ...base, id: "tool-entry", version: 2 }],
        phases: [phase()],
      }),
      expected: skipped,
    },
    {
      name: "公開の基本設定を露出した項目が削除された",
      before: exposure(),
      current: now({ entries: [] }),
      expected: skipped,
    },
    {
      name: "項目とその段階がまとめて削除された",
      before: exposure([releasedTool]),
      current: now({ entries: [] }),
      expected: skipped,
    },
    {
      name: "公開の基本設定を残して注入に寄与した P1 を削除したら続ける",
      before: exposure([injection]),
      current: now(),
      expected: allowed,
    },
    {
      name: "P1 の解除を維持して tool の本文に寄与した P2 を削除したら結果を除外する",
      before: exposure([
        {
          ...releasedTool,
          appliedPhases: [
            ...releasedTool.appliedPhases,
            { phaseId: "p2", phaseVersion: 1 },
          ],
        },
      ]),
      current: now({ entries: [hidden], phases: [summaryPhase] }),
      expected: skipped,
    },
    {
      name: "P1 の解除を維持して注入の本文に寄与した P2 を削除したら続ける",
      before: exposure([
        {
          ...releasedInjection,
          appliedPhases: [
            ...releasedInjection.appliedPhases,
            { phaseId: bodyPhase.id, phaseVersion: bodyPhase.version },
          ],
        },
      ]),
      current: now({
        entries: [hidden],
        phases: [phase({ contentOverride: null })],
      }),
      expected: allowed,
    },
    {
      name: "解除していた段階が削除された",
      before: exposure([releasedTool]),
      current: now({ entries: [hidden] }),
      expected: blocked,
    },
    {
      name: "露出していない段階が削除されて項目の版が同じ",
      before: exposure(),
      current: now(),
      expected: allowed,
    },
    {
      name: "解除していた段階の起点の場面が削除された",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase({ anchorNodeId: null })],
      }),
      expected: blocked,
    },
    {
      name: "tool に寄与した段階の起点を失い版が同じなら結果を除外する",
      before: exposure([
        {
          ...releasedTool,
          appliedPhases: [
            ...releasedTool.appliedPhases,
            { phaseId: "p2", phaseVersion: 1 },
          ],
        },
      ]),
      current: now({
        entries: [hidden],
        phases: [summaryPhase, { ...bodyPhase, anchorNodeId: null }],
      }),
      expected: skipped,
    },
    {
      name: "注入に寄与した段階の起点を失い版が同じなら続ける",
      before: exposure([injection]),
      current: now({ phases: [{ ...summaryPhase, anchorNodeId: null }] }),
      expected: allowed,
    },
    {
      name: "既知の項目で解決モードが不明値",
      before: exposure(),
      current: now({
        resolutionMode: {
          kind: "resolved",
          mode: "weird",
        } as unknown as ResumeJudgeNow["resolutionMode"],
      }),
      expected: blocked,
    },
    {
      name: "露出した項目の基本設定のモードが不明値",
      before: exposure(),
      current: now({ entries: [{ ...base, contextMode: "weird" }] }),
      expected: blocked,
    },
    {
      name: "露出した注入の段階のモードが不明値",
      before: exposure([injection]),
      current: now({
        phases: [
          phase({ contextModeOverride: "weird", anchorNodeId: "after" }),
        ],
      }),
      expected: blocked,
    },
    {
      name: "露出済み項目の配置できない段階が不明なモードを持つ",
      before: exposure(),
      current: now({
        phases: [phase({ anchorNodeId: null, contextModeOverride: "weird" })],
      }),
      expected: blocked,
    },
    {
      name: "露出が空でも項目を失った hidden の段階が残っていれば検証不能",
      before: exposure([]),
      current: now({
        entries: [],
        phases: [phase({ contextModeOverride: "hidden" })],
      }),
      expected: unverifiable,
    },
    {
      name: "項目を失った未露出の hidden の段階が残っていれば検証不能",
      before: exposure(),
      current: now({
        entries: [],
        phases: [phase({ contextModeOverride: "hidden" })],
      }),
      expected: unverifiable,
    },
    {
      name: "項目が消えても露出した段階が hidden で残っていれば再開を拒む",
      before: exposure([injection]),
      current: now({
        entries: [],
        phases: [phase({ contextModeOverride: "hidden" })],
      }),
      expected: blocked,
    },
    {
      name: "項目が消えても露出した段階が不明なモードで残っていれば再開を拒む",
      before: exposure([injection]),
      current: now({
        entries: [],
        phases: [phase({ contextModeOverride: "weird" })],
      }),
      expected: blocked,
    },
    {
      name: "項目が消えても露出した公開の段階が残っていれば検証不能",
      before: exposure([injection]),
      current: now({ entries: [], phases: [phase()] }),
      expected: unverifiable,
    },
    {
      name: "露出に寄与したと記録された段階が別の項目に属していれば検証不能",
      before: exposure([injection]),
      current: now({
        entries: [base, { ...base, id: "other-entry" }],
        phases: [
          phase({ entryId: "other-entry", contextModeOverride: "hidden" }),
        ],
      }),
      expected: unverifiable,
    },
    {
      name: "判定の読みが失敗すると記録の有無より先に再試行扱いにする",
      before: null,
      current: { available: false },
      expected: { kind: "unavailable" },
    },
    {
      name: "起点の場面が読む順になく閉じた項目を露出済み",
      before: { ...exposure([releasedTool]), anchorSceneId: "missing" },
      current: now({ entries: [hidden], phases: [phase()] }),
      expected: blocked,
    },
    {
      name: "起点の場面が削除され公開項目の版が同じ",
      before: { ...exposure(), anchorSceneId: "missing" },
      current: now(),
      expected: skipped,
    },
    {
      name: "場面がなく基本設定として解決する",
      before: { ...exposure([releasedTool]), anchorSceneId: null },
      current: now({ entries: [hidden], phases: [phase()] }),
      expected: blocked,
    },
    {
      name: "空の起点は場面を解決できず公開項目の結果を除外する",
      before: { ...exposure(), anchorSceneId: "" },
      current: now(),
      expected: skipped,
    },
    {
      name: "解決状態を読み取れず閉じた項目を露出済み",
      before: exposure([releasedTool]),
      current: now({
        entries: [hidden],
        phases: [phase()],
        resolutionMode: { kind: "unresolved" },
      }),
      expected: blocked,
    },
    {
      name: "解決モードが不明なら tool で露出した公開項目でも再開を拒む",
      before: exposure(),
      current: now({ resolutionMode: { kind: "unresolved" } }),
      expected: blocked,
    },
    {
      name: "解決モードが不明なら注入で露出した公開項目でも再開を拒む",
      before: exposure([injection]),
      current: now({
        phases: [phase()],
        resolutionMode: { kind: "unresolved" },
      }),
      expected: blocked,
    },
    {
      name: "完全な記録で Codex の露出が空",
      before: exposure([]),
      current: now(),
      expected: allowed,
    },
    {
      name: "解決モードが不明でも完全な記録で露出が空なら続ける",
      before: exposure([]),
      current: now({ resolutionMode: { kind: "unresolved" } }),
      expected: allowed,
    },
    {
      name: "場面や年表など Codex 以外の結果だけなら Codex の露出は空",
      before: { ...exposure([]), anchorSceneId: "missing" },
      current: now({ resolutionMode: { kind: "unresolved" } }),
      expected: allowed,
    },
  ])("$name", ({ before, current, expected }) => {
    expect(judgeResume(before, current)).toEqual(expected);
  });

  it("同じ版の hidden 段階でも再開を拒む", () => {
    const current = now({
      entries: [hidden],
      phases: [
        phase({
          version: releasedTool.appliedPhases[0]!.phaseVersion,
          contextModeOverride: "hidden",
        }),
      ],
    });
    expect(judgeResume(exposure([releasedTool]), current)).toEqual(blocked);
  });

  it("P2 の本文と P1 の要約を露出していれば、記録の2件目にある P1 の hidden 化も検出する", () => {
    const p2Only = [{ phaseId: "p2", phaseVersion: bodyPhase.version }];
    const both = [
      ...p2Only,
      { phaseId: "p1", phaseVersion: summaryPhase.version },
    ];
    const current = now({
      entries: [hidden],
      phases: [{ ...summaryPhase, contextModeOverride: "hidden" }, bodyPhase],
    });
    expect(
      judgeResume(
        exposure([{ ...releasedInjection, appliedPhases: both }]),
        current,
      ),
    ).toEqual(blocked);
    expect(
      judgeResume(
        exposure([{ ...releasedInjection, appliedPhases: p2Only }]),
        current,
      ),
    ).toEqual(allowed);
  });

  it("保存された起点で正本の可視性判定を使う", () => {
    const decide = vi.spyOn(visibility, "decideCodexAiVisibility");
    try {
      const current = now({
        entries: [hidden],
        phases: [phase({ anchorNodeId: "start" })],
      });
      expect(judgeResume(exposure([releasedTool]), current)).toEqual(allowed);
      expect(decide).toHaveBeenCalledWith(
        expect.objectContaining({
          sceneId: "start",
          sceneTimeIndex,
          resolutionMode: current.resolutionMode,
        }),
      );
    } finally {
      decide.mockRestore();
    }
  });

  it("除外対象の呼び出し ID を露出順に重複なく返す", () => {
    const before = exposure([{ ...tool, toolCallId: "call-2" }, tool, tool]);
    expect(judgeResume(before, now({ entries: [] }))).toEqual({
      kind: "strip",
      toolCallIds: ["call-2", "call-1"],
    });
    expect(judgeResume(before, now())).toEqual(allowed);
  });

  it("除外対象より hidden を優先する", () => {
    const missing = { ...tool, entryId: "removed", toolCallId: "call-2" };
    expect(
      judgeResume(exposure([missing, tool]), now({ entries: [hidden] })),
    ).toEqual(blocked);
  });

  it.each([tool, releasedTool, injection, releasedInjection])(
    "ゴミ箱で hidden の $source は released=$released でも止める",
    (item) => {
      for (const entries of [[], [base]]) {
        const current = now({ entries });
        expect(
          judgeResume(exposure([item]), {
            ...current,
            trashedHiddenEntryIds: new Set([item.entryId]),
          }),
        ).toEqual(blocked);
        expect(
          judgeResume(exposure([item]), {
            ...current,
            trashedHiddenEntryIds: new Set(["other"]),
          }),
        ).toEqual(judgeResume(exposure([item]), current));
      }
    },
  );

  it("ゴミ箱の hidden は、先の項目や現在値が「判定できない」でも先に止める", () => {
    const trashed = { ...tool, entryId: "removed", toolCallId: "call-2" };
    const current = now({ sceneTimeIndex: undefined as never });
    expect(judgeResume(exposure([tool]), current).kind).toBe("unverifiable");
    expect(
      judgeResume(exposure([tool, trashed]), {
        ...current,
        trashedHiddenEntryIds: new Set(["removed"]),
      }),
    ).toEqual(blocked);
  });

  it.each([
    {
      name: "記録の完全性が未定義",
      value: { ...exposure(), complete: undefined },
    },
    {
      name: "項目一覧が配列ではない",
      value: { ...exposure(), items: { length: 0 } },
    },
    {
      name: "空の記録で起点の型が不正",
      value: { ...exposure([]), anchorSceneId: 0 },
    },
    {
      name: "tool の呼び出し ID がない",
      value: { ...exposure(), items: [{ ...tool, toolCallId: undefined }] },
    },
    { name: "項目 ID が空", value: exposure([{ ...tool, entryId: "" }]) },
    {
      name: "項目の版が数値ではない",
      value: { ...exposure(), items: [{ ...tool, entryVersion: "1" }] },
    },
    {
      name: "露出経路が不明",
      value: { ...exposure(), items: [{ ...tool, source: "weird" }] },
    },
    {
      name: "寄与した段階の配列が欠けている",
      value: { ...exposure(), items: [{ ...tool, appliedPhases: undefined }] },
    },
    {
      name: "寄与した段階が不正な形",
      value: { ...exposure(), items: [{ ...tool, appliedPhases: [null] }] },
    },
    {
      name: "露出時に解除されていたかの記録が欠けている",
      value: {
        ...exposure(),
        items: [
          {
            entryId: base.id,
            entryVersion: 1,
            source: "injection",
            appliedPhases: [],
          },
        ],
      },
    },
    {
      name: "露出時に解除されていたかの記録が真偽値ではない",
      value: { ...exposure(), items: [{ ...tool, released: "false" }] },
    },
    {
      name: "露出一覧に欠けた要素がある",
      value: { ...exposure(), items: Array.from({ length: 1 }) },
    },
    {
      name: "記録の参照で例外が発生する",
      value: {
        ...exposure(),
        get items(): never {
          throw new Error("読めない");
        },
      },
    },
  ])("$name ときは検証不能", ({ value }) => {
    expect(judgeResume(value as ResumeExposure, now())).toEqual(unverifiable);
  });

  it.each<[string, Record<string, unknown>]>([
    ["適用された段階の一覧が空文字", { appliedPhases: "" }],
    ["適用された段階の一覧が null", { appliedPhases: null }],
    ["適用された段階の一覧がオブジェクト", { appliedPhases: {} }],
    [
      "適用された段階の ID が空文字",
      { appliedPhases: [{ phaseId: "", phaseVersion: 1 }] },
    ],
    [
      "適用された段階の ID が文字列ではない",
      { appliedPhases: [{ phaseId: 1, phaseVersion: 1 }] },
    ],
    [
      "適用された段階の版が文字列",
      { appliedPhases: [{ phaseId: "p1", phaseVersion: "1" }] },
    ],
    [
      "適用された段階の版が負数",
      { appliedPhases: [{ phaseId: "p1", phaseVersion: -1 }] },
    ],
    [
      "適用された段階の版が小数",
      { appliedPhases: [{ phaseId: "p1", phaseVersion: 1.5 }] },
    ],
    ["解除の記録が文字列の true", { released: "true" }],
    ["解除の記録が数値の 1", { released: 1 }],
  ])("%s なら検証不能", (_, fields) => {
    const before = { ...exposure(), items: [{ ...tool, ...fields }] };
    expect(judgeResume(before, now({ phases: [phase()] }))).toEqual(
      unverifiable,
    );
  });

  it.each([
    {
      name: "現在の項目 ID が重複する",
      value: now({ entries: [base, hidden] }),
    },
    {
      name: "現在の段階 ID が重複する",
      value: now({
        phases: [phase(), phase({ contextModeOverride: "hidden" })],
      }),
    },
    {
      name: "現在の段階のモードが欠けている",
      value: now({ phases: [phase({ contextModeOverride: undefined })] }),
    },
    {
      name: "読む順の値が不正",
      value: now({
        sceneTimeIndex: {
          ...sceneTimeIndex,
          readingOrder: new Map([["start", NaN]]),
        },
      }),
    },
    { name: "現在の状態の形が不正", value: null },
    {
      name: "ゴミ箱の hidden ID が Set ではない",
      value: { ...now(), trashedHiddenEntryIds: [base.id] },
    },
    {
      name: "ゴミ箱の hidden ID が不正",
      value: { ...now(), trashedHiddenEntryIds: new Set([123]) },
    },
  ])("$name ときは検証不能", ({ value }) => {
    expect(judgeResume(exposure(), value as ResumeJudgeNow)).toEqual(
      unverifiable,
    );
  });

  it("露出と現在の状態を書き換えない", () => {
    const before = exposure([releasedTool]);
    const current = now({ entries: [hidden], phases: [phase()] });
    const original = structuredClone({ before, current });
    expect(judgeResume(before, current)).toEqual(allowed);
    expect({ before, current }).toEqual(original);
  });
});
