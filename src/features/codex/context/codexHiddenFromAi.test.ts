import { beforeEach, describe, expect, it, vi } from "vitest";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";

const h = vi.hoisted(() => ({
  phases: vi.fn(async () => [] as unknown[]),
  rows: [] as Array<{
    id: string;
    summary: string | null;
    contextMode: string;
  }>,
}));

vi.mock("@/features/codex/phaseApi", () => ({
  listPhasesByEntryIds: h.phases,
}));
vi.mock("@/db/client", async () => {
  const { codexEntries } = await import("@/db/schema");
  const query = () => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      where: () => chain,
      then: (
        resolve: (v: unknown[]) => unknown,
        reject: (r: unknown) => unknown,
      ) =>
        Promise.resolve(table === codexEntries ? h.rows : []).then(
          resolve,
          reject,
        ),
    };
    return chain;
  };
  return { db: { select: query } };
});

import {
  dropCodexHiddenFromAi,
  listCodexIdsHiddenFromAi,
  listResumeLatestHiddenIds,
  resolveCodexForAi,
  visibleCodexIdsForAi,
} from "./codexHiddenFromAi";
import { usePhaseStore } from "../phaseStore";
import { projectRuntimeComposition } from "@/application/composition/projectRuntimeComposition";
import { isCodexContextModeHiddenFromAi } from "./codexVisibilityPolicy";

describe("isCodexContextModeHiddenFromAi", () => {
  it("hidden と不明な値だけが秘匿で、suppress・mentioned・always は秘匿ではない", () => {
    expect(isCodexContextModeHiddenFromAi("hidden")).toBe(true);
    expect(isCodexContextModeHiddenFromAi("unknown-mode")).toBe(true);
    expect(isCodexContextModeHiddenFromAi("")).toBe(true);
    expect(isCodexContextModeHiddenFromAi("suppress")).toBe(false);
    expect(isCodexContextModeHiddenFromAi("mentioned")).toBe(false);
    expect(isCodexContextModeHiddenFromAi("always")).toBe(false);
  });
});

describe("listResumeLatestHiddenIds", () => {
  const input = { projectId: "project", entryIds: ["m", "gone"] };
  beforeEach(() => {
    h.rows = [{ id: "m", summary: null, contextMode: "always" }];
    const previous = usePhaseStore.getState();
    usePhaseStore.setState({
      resolutionMode: "reading",
      projectResolutionModeMissing: false,
      sceneTimeIndex: {
        ...previous.sceneTimeIndex,
        readingOrder: new Map([
          ["origin", 0],
          ["later", 1],
        ]),
        liveSceneCount: 2,
      },
    });
    return () => usePhaseStore.setState(previous);
  });
  it("後で非公開の項目は控えの AI 判定では公開、再開の latest では行なしと共に非公開", async () => {
    const phases = [
      {
        id: "p",
        entryId: "m",
        anchorNodeId: "later",
        contextModeOverride: "hidden",
        summaryOverride: null,
        contentOverride: null,
        createdAt: "2026-12-01T00:00:00Z",
        version: 1,
      },
    ];
    h.phases.mockResolvedValueOnce(phases).mockResolvedValueOnce(phases);
    expect(
      await listCodexIdsHiddenFromAi({ ...input, sceneId: "origin" }),
    ).toEqual(new Set(["gone"]));
    expect(await listResumeLatestHiddenIds(input)).toEqual(
      new Set(input.entryIds),
    );
  });
  it.each(["mode 未解決", "作品切替"])(
    "%s ならすべて非公開",
    async (reason) => {
      if (reason === "mode 未解決")
        usePhaseStore.setState({ projectResolutionModeMissing: true });
      else
        h.phases.mockImplementationOnce(async () => {
          usePhaseStore.setState((state) => ({
            projectEpoch: state.projectEpoch + 1,
          }));
          return [];
        });
      expect(await listResumeLatestHiddenIds(input)).toEqual(
        new Set(input.entryIds),
      );
    },
  );
  it.each(["段階", "場面順"])(
    "%s の形を確かめられなければ失敗を返す",
    async (kind) => {
      if (kind === "段階")
        h.phases.mockResolvedValueOnce([
          { entryId: "m", anchorNodeId: "later" },
        ]);
      else
        usePhaseStore.setState(({ sceneTimeIndex }) => ({
          sceneTimeIndex: {
            ...sceneTimeIndex,
            readingOrder: new Map([["origin", -1]]),
          },
        }));
      await expect(listResumeLatestHiddenIds(input)).rejects.toThrow();
    },
  );
  it("段階を読めない時は失敗を返す", async () => {
    h.phases.mockRejectedValueOnce(new Error("未確認"));
    await expect(listResumeLatestHiddenIds(input)).rejects.toThrow("未確認");
  });
});

describe("listCodexIdsHiddenFromAi", () => {
  beforeEach(() => {
    h.rows = [
      { id: "m", summary: null, contextMode: "mentioned" },
      { id: "h", summary: null, contextMode: "hidden" },
      { id: "u", summary: null, contextMode: "weird" },
    ];
  });

  it("hidden・不明な mode・DB に無い id を秘匿に数える", async () => {
    const hidden = await listCodexIdsHiddenFromAi({
      entryIds: ["m", "h", "u", "gone"],
    });
    expect([...hidden].sort()).toEqual(["gone", "h", "u"]);
  });

  it("projects plain AI text without modifying the loaded summary", async () => {
    const summary = summaryDocFromPlain("テストの概要");
    const row = { id: "visible", contextMode: "always", summary };
    h.rows.push(row);
    const result = await resolveCodexForAi({ entryIds: [row.id, "h"] });
    expect(result.texts.get(row.id)?.summary).toBe("テストの概要");
    expect(result.texts.has("h")).toBe(false);
    expect(row.summary).toBe(summary);
  });

  it("空の入力は DB を引かず空", async () => {
    expect((await listCodexIdsHiddenFromAi({ entryIds: [] })).size).toBe(0);
  });

  it("dropCodexHiddenFromAi は順序を保って hidden の行を除く", async () => {
    const rows = [{ id: "h" }, { id: "m" }];
    expect(await dropCodexHiddenFromAi(rows)).toEqual([{ id: "m" }]);
  });

  it.each(["bogus", "", null])(
    "shared AI visibility closes entries for a project with Phase mode %j",
    async (mode) => {
      projectRuntimeComposition.applyMetadata({
        language: null,
        phaseResolutionMode: mode as "reading",
      });
      try {
        expect(await visibleCodexIdsForAi(["m"])).toEqual([]);
      } finally {
        usePhaseStore.getState().setResolutionMode("reading");
      }
    },
  );

  it("visibleCodexIdsForAi は DB が失敗したら何も渡さない", async () => {
    Object.defineProperty(h, "rows", {
      get() {
        throw new Error("db down");
      },
      configurable: true,
    });
    expect(await visibleCodexIdsForAi(["m"])).toEqual([]);
  });
});
