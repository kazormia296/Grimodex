// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { summaryDocFromPlain } from "@/../electron/shared/summaryDocument";
import { useExternalWriteStore } from "@/features/concurrency/externalWriteStore";
import { useTreeStore } from "@/features/tree/treeStore";
import { discardDetachedDrafts } from "@/hooks/detachedDrafts";
import { discardAllAutoSaves, flushAllAutoSaves } from "@/hooks/useAutoSave";
import i18next from "@/lib/i18n";
import { makeNodeData } from "@/test-utils/nodeFixture";
import type { CodexEntry } from "../api";
import { buildSceneTimeIndex } from "../context/sceneTimeIndex";
import { updatePhase, type CodexEntryPhase } from "../phaseApi";
import { usePhaseStore } from "../phaseStore";
import { attachWrittenVersion } from "../writtenVersion";
import { DetailsTab } from "./DetailsTab";

vi.mock("./CodexContentEditor", () => ({ CodexContentEditor: () => null }));
vi.mock("./DetailsSection", () => ({ DetailsSection: () => null }));
vi.mock("./PhaseIndicator", () => ({ PhaseIndicator: () => null }));
const phaseRead = vi.hoisted(() => ({ row: null as CodexEntryPhase | null }));

vi.mock("../phaseApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../phaseApi")>()),
  getPhase: async (id: string) =>
    phaseRead.row?.id === id ? phaseRead.row : undefined,
  updatePhase: vi.fn(),
}));

const scene = makeNodeData({ id: "scene-1" });
const entry: CodexEntry = {
  id: "entry-1",
  projectId: scene.projectId,
  parentId: null,
  type: "character",
  name: "項目",
  summary: "Base",
  content: "{}",
  icon: null,
  aliases: null,
  excludedAliases: null,
  readings: null,
  tagsCache: null,
  contextMode: "mentioned",
  childrenBudget: "compact",
  sourceChatMessageId: null,
  notes: null,
  version: 0,
  createdAt: scene.createdAt,
  updatedAt: scene.updatedAt,
};
const phase: CodexEntryPhase = {
  id: "phase-1",
  entryId: entry.id,
  label: "Phase",
  anchorNodeId: scene.id,
  summaryOverride: "元の概要",
  contentOverride: null,
  contextModeOverride: null,
  version: 3,
  createdAt: scene.createdAt,
  updatedAt: scene.updatedAt,
};
const initialTree = useTreeStore.getState();
const initialPhases = usePhaseStore.getState();

beforeEach(() => {
  phaseRead.row = phase;
  useTreeStore.setState({ nodes: [scene], activeSceneId: scene.id });
  usePhaseStore.setState({
    sceneTimeIndex: buildSceneTimeIndex([scene]),
    phasesByEntry: { [entry.id]: [phase] },
  });
  vi.mocked(updatePhase).mockReset();
});
afterEach(() => {
  discardAllAutoSaves();
  cleanup();
  // 帯で止めた下書きは外れる時に預けられる。次の試験の欄へ戻さない。
  discardDetachedDrafts(`codex-phase:${entry.id}:${phase.id}:summary`);
  vi.restoreAllMocks();
  useTreeStore.setState(initialTree);
  usePhaseStore.setState(initialPhases);
  useExternalWriteStore.getState().clear();
});

function view() {
  return render(
    <DetailsTab
      entry={entry}
      summaryOwner={{ projectId: entry.projectId, workspace: null }}
      draftContextModeRef={{ current: entry.contextMode }}
      summary="Base"
      onSummaryChange={vi.fn()}
      onContentChange={vi.fn()}
    />,
  );
}
function summaryField() {
  return screen.getByRole("textbox");
}
/** 画面が持つ一覧の行の概要。書込みの返値で置き換わる。 */
function storedSummary() {
  return usePhaseStore.getState().phasesByEntry[entry.id]?.[0]?.summaryOverride;
}
async function typeSummary(value: string) {
  fireEvent.change(summaryField(), { target: { value } });
  await act(async () => {
    try {
      await flushAllAutoSaves();
    } catch {
      // A rejected save is surfaced by the conflict assertions in these cases.
    }
  });
}
it("同じ書込み版では、読み直した概要を次の下書きの土台にする", async () => {
  view();
  vi.mocked(updatePhase)
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: summaryDocFromPlain("春"), version: 4 },
        4,
      ),
    )
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: "春夏", version: 5 },
        5,
      ),
    );
  await typeSummary("春");
  phaseRead.row = {
    ...phase,
    summaryOverride: summaryDocFromPlain("春"),
    version: 4,
  };
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
});

describe.each([
  ["版のみ異なる", { summaryOverride: "春", version: 5 }, 4],
  ["外の概要が異なる", { summaryOverride: "外の概要", version: 5 }, 4],
  [
    "出典 mark が異なる",
    {
      summaryOverride: JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "春",
                marks: [{ type: "authorship", attrs: { source: "human" } }],
              },
            ],
          },
        ],
      }),
      version: 5,
    },
    4,
  ],
  [
    "保存の前の概要が読み直される",
    { summaryOverride: "元の概要", version: 5 },
    4,
  ],
] as const)("返った版が異なる時: %s", (_name, returned, writtenVersion) => {
  it("外の値を維持して競合を知らせる", async () => {
    view();
    vi.mocked(updatePhase).mockResolvedValueOnce(
      attachWrittenVersion({ ...phase, ...returned }, writtenVersion),
    );
    await typeSummary("春");
    phaseRead.row = { ...phase, ...returned };
    await typeSummary("春夏");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(
      0,
    );
    expect(summaryField()).toHaveValue("春夏");
    expect(storedSummary()).toBe(returned.summaryOverride);
  });
});

it("返った版がない時は土台を進めず競合を知らせる", async () => {
  view();
  vi.mocked(updatePhase).mockResolvedValueOnce({
    ...phase,
    summaryOverride: "外の概要",
    version: 4,
  });
  await typeSummary("春");
  phaseRead.row = { ...phase, summaryOverride: "外の概要", version: 4 };
  await typeSummary("春夏");
  expect(updatePhase).toHaveBeenCalledTimes(1);
  expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(0);
  expect(summaryField()).toHaveValue("春夏");
  expect(storedSummary()).toBe("外の概要");
});

it("保存の返事を待つ間に打ち足した下書きは、帯を出さずに続けて送る", async () => {
  view();
  const saved = summaryDocFromPlain("春");
  let reply!: () => void;
  vi.mocked(updatePhase)
    .mockImplementationOnce(
      () =>
        new Promise<CodexEntryPhase>((resolve) => {
          reply = () =>
            resolve(
              attachWrittenVersion(
                { ...phase, summaryOverride: saved, version: 4 },
                4,
              ),
            );
        }),
    )
    .mockResolvedValueOnce(
      attachWrittenVersion(
        { ...phase, summaryOverride: "春夏", version: 5 },
        5,
      ),
    );
  fireEvent.change(summaryField(), { target: { value: "春" } });
  let flushing!: Promise<void>;
  act(() => {
    flushing = flushAllAutoSaves();
  });
  await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(1));
  phaseRead.row = { ...phase, summaryOverride: saved, version: 4 };
  fireEvent.change(summaryField(), { target: { value: "春夏" } });
  await act(async () => {
    reply();
    await flushing;
  });
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(updatePhase).toHaveBeenLastCalledWith(
    phase.id,
    { summaryOverride: "春夏" },
    expect.objectContaining({ baseVersion: 4 }),
  );
  expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
});

describe.each(["保存の返事を待つ間", "保存が返った後"] as const)(
  "版の違う保存で、%sに保存前の文へ打ち戻した下書き",
  (timing) => {
    it("帯で保持を選ぶと、打った文を送る", async () => {
      const outside = { ...phase, summaryOverride: "外の概要", version: 5 };
      const load = vi.fn(async () => {
        usePhaseStore.setState({ phasesByEntry: { [entry.id]: [outside] } });
      });
      usePhaseStore.setState({ loadPhasesForEntry: load });
      view();
      let reply!: () => void;
      vi.mocked(updatePhase)
        .mockImplementationOnce(
          () =>
            new Promise<CodexEntryPhase>((resolve) => {
              // 書込みが作った版（4）と、読み直した行の版（5）が違う返値。
              reply = () => resolve(attachWrittenVersion({ ...outside }, 4));
            }),
        )
        .mockResolvedValueOnce(
          attachWrittenVersion({ ...phase, version: 6 }, 6),
        );
      const deliver = (flushing: Promise<void>) =>
        act(async () => {
          reply();
          await flushing;
        });
      const typeBack = () =>
        fireEvent.change(summaryField(), { target: { value: "元の概要" } });

      fireEvent.change(summaryField(), { target: { value: "春" } });
      let flushing!: Promise<void>;
      act(() => {
        flushing = flushAllAutoSaves().catch(() => {});
      });
      await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(1));
      phaseRead.row = outside;
      if (timing === "保存が返った後") {
        await deliver(flushing);
        typeBack();
        await act(async () => {
          await flushAllAutoSaves().catch(() => {});
        });
      } else {
        typeBack();
        await deliver(flushing);
      }
      expect(updatePhase).toHaveBeenCalledTimes(1);
      expect(useExternalWriteStore.getState().conflicts.length).toBeGreaterThan(
        0,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId("external-edit-keep"));
      });
      await waitFor(() =>
        expect(useExternalWriteStore.getState().conflicts).toHaveLength(0),
      );
      await act(async () => {
        await flushAllAutoSaves();
      });
      expect(load).toHaveBeenCalled();
      expect(updatePhase).toHaveBeenCalledTimes(2);
      expect(updatePhase).toHaveBeenLastCalledWith(
        phase.id,
        { summaryOverride: "元の概要" },
        expect.objectContaining({ baseVersion: 5 }),
      );
    });
  },
);

const conflicts = () => useExternalWriteStore.getState().conflicts;

/** 画面を開く前に、保存先と一覧の行をそろえる。読み直しは保存先の行を一覧へ写す。 */
function openWith(row: CodexEntryPhase) {
  phaseRead.row = row;
  usePhaseStore.setState({
    phasesByEntry: { [entry.id]: [row] },
    loadPhasesForEntry: async () => {
      usePhaseStore.setState({
        phasesByEntry: { [entry.id]: [phaseRead.row!] },
      });
    },
  });
  view();
}

/** 保存先の行へ書き、その版を返す。 */
function writeThrough() {
  vi.mocked(updatePhase).mockImplementation(async (_id, data) => {
    const version = phaseRead.row!.version + 1;
    phaseRead.row = { ...phaseRead.row!, ...data, version };
    return attachWrittenVersion({ ...phaseRead.row }, version);
  });
}

/** 読み直した行の返し方。書込みの版が行の版と違うか、版を返さない。 */
const replies = [
  [
    "版が違う",
    (row: CodexEntryPhase) => attachWrittenVersion({ ...row }, row.version - 1),
  ],
  ["版が返らない", (row: CodexEntryPhase) => ({ ...row })],
] as const;

/** 次の 1 回の書込みは、読み直しの時点で保存先が `row` になっている。 */
function replyOnce(
  reply: (row: CodexEntryPhase) => CodexEntryPhase,
  row: CodexEntryPhase,
) {
  vi.mocked(updatePhase).mockImplementationOnce(async () => {
    phaseRead.row = row;
    return reply(row);
  });
}

function markedSummary(text: string, source: "human" | "ai") {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text,
            marks: [{ type: "authorship", attrs: { source } }],
          },
        ],
      },
    ],
  });
}

it.each(replies)(
  "継承中の欄の保存で%s時は、読み直した概要を帯なしで上書きしない",
  async (_name, reply) => {
    openWith({ ...phase, summaryOverride: null });
    writeThrough();
    replyOnce(reply, { ...phase, summaryOverride: "外の概要", version: 5 });
    await typeSummary("春");
    await typeSummary("春夏");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(conflicts().length).toBeGreaterThan(0);
    expect(summaryField()).toHaveValue("春夏");
    expect(phaseRead.row?.summaryOverride).toBe("外の概要");
  },
);

// 保存前の照合は getPhase の行の概要の生値だけを見るので、書き手が違っても経路は同じ（値の印だけが違う）。
describe.each([
  ["ほかの窓", "human"],
  ["AI", "ai"],
] as const)("保存の後に%sが書いた概要", (_writer, source) => {
  it.each(replies)(
    "保存の返事で%s時も、次の保存は帯を出して残す",
    async (_name, reply) => {
      const written = markedSummary("元の概要", source);
      openWith({ ...phase, summaryOverride: written });
      writeThrough();
      // 書込みと読み直しの間に、概要でない欄が変わる。
      replyOnce(reply, {
        ...phase,
        label: "別の名前",
        summaryOverride: "春",
        version: 5,
      });
      await typeSummary("春");
      phaseRead.row = {
        ...phaseRead.row!,
        summaryOverride: written,
        version: 6,
      };
      await typeSummary("春夏");
      expect(updatePhase).toHaveBeenCalledTimes(1);
      expect(conflicts().length).toBeGreaterThan(0);
      expect(summaryField()).toHaveValue("春夏");
      expect(phaseRead.row.summaryOverride).toBe(written);
    },
  );
});

describe.each(replies)("保存の返事で%s時の帯", (_name, reply) => {
  /** 読み直した概要が保存の前と同じ状態で、帯の下に打ち足す。 */
  async function typeUnderBand() {
    openWith(phase);
    writeThrough();
    replyOnce(reply, { ...phase, version: 5 });
    await typeSummary("春");
    await typeSummary("春夏");
    await typeSummary("春夏秋");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(conflicts().length).toBeGreaterThan(0);
    expect(summaryField()).toHaveValue("春夏秋");
  }

  async function choose(action: "keep" | "reload") {
    await act(async () => {
      fireEvent.click(screen.getByTestId(`external-edit-${action}`));
    });
    await waitFor(() => expect(conflicts()).toHaveLength(0));
    await act(async () => {
      await flushAllAutoSaves();
    });
  }

  it("保持で打った文を送り、続く保存は帯なしで通る", async () => {
    await typeUnderBand();
    await choose("keep");
    expect(updatePhase).toHaveBeenCalledTimes(2);
    expect(updatePhase).toHaveBeenLastCalledWith(
      phase.id,
      { summaryOverride: "春夏秋" },
      expect.objectContaining({ baseVersion: 5 }),
    );
    expect(summaryField()).toHaveValue("春夏秋");
    await typeSummary("春夏秋冬");
    expect(updatePhase).toHaveBeenCalledTimes(3);
    expect(phaseRead.row?.summaryOverride).toBe("春夏秋冬");
    expect(conflicts()).toHaveLength(0);
  });

  it("再読み込みで保存先の概要を出し、続く保存は帯なしで通る", async () => {
    await typeUnderBand();
    await choose("reload");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(summaryField()).toHaveValue("元の概要");
    await typeSummary("元の概要と冬");
    expect(updatePhase).toHaveBeenCalledTimes(2);
    expect(phaseRead.row?.summaryOverride).toBe("元の概要と冬");
    expect(conflicts()).toHaveLength(0);
  });
});

/** 次の 1 回の書込みの返事を待たせる。返す時点で保存先が `row` になる。 */
function holdOnce(
  reply: (row: CodexEntryPhase) => CodexEntryPhase,
  row: CodexEntryPhase,
) {
  let release!: () => void;
  vi.mocked(updatePhase).mockImplementationOnce(
    () =>
      new Promise<CodexEntryPhase>((resolve) => {
        release = () => {
          phaseRead.row = row;
          resolve(reply(row));
        };
      }),
  );
  return () => release();
}

/** 予約された保存を始め、返事を待つ間に `value` まで打ち足してから返す。 */
async function typeWhileSaving(
  calls: number,
  value: string,
  release: () => void,
) {
  let flushing!: Promise<void>;
  act(() => {
    flushing = flushAllAutoSaves().catch(() => {});
  });
  await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(calls));
  fireEvent.change(summaryField(), { target: { value } });
  await act(async () => {
    release();
    await flushing;
  });
}

it.each(replies)(
  "返事を待つ間に打ち足した下書きは、保存の返事で%s時に帯を出す",
  async (_name, reply) => {
    openWith(phase);
    writeThrough();
    const release = holdOnce(reply, { ...phase, version: 5 });
    fireEvent.change(summaryField(), { target: { value: "春" } });
    await typeWhileSaving(1, "春夏", release);
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(conflicts().length).toBeGreaterThan(0);
    expect(summaryField()).toHaveValue("春夏");
    expect(phaseRead.row?.summaryOverride).toBe("元の概要");
  },
);

it.each(replies)(
  "保持の後の保存の返事で%s時も、打ち足した下書きは帯を出す",
  async (_name, reply) => {
    openWith(phase);
    writeThrough();
    const outside = { ...phase, summaryOverride: "外の概要", version: 5 };
    replyOnce(reply, outside);
    await typeSummary("春");
    await typeSummary("春夏");
    const release = holdOnce(reply, { ...outside, version: 7 });
    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await waitFor(() => expect(conflicts()).toHaveLength(0));
    await typeWhileSaving(2, "春夏秋", release);
    expect(updatePhase).toHaveBeenCalledTimes(2);
    expect(conflicts().length).toBeGreaterThan(0);
    expect(summaryField()).toHaveValue("春夏秋");
    expect(phaseRead.row?.summaryOverride).toBe("外の概要");
  },
);

describe("出典の印がある概要を打って、表示の文へ戻した下書き", () => {
  function typeBack() {
    openWith({ ...phase, summaryOverride: markedSummary("元の概要", "human") });
    writeThrough();
    fireEvent.change(summaryField(), { target: { value: "春" } });
    fireEvent.change(summaryField(), { target: { value: "元の概要" } });
  }

  it("打ち直しとして 1 回保存する", async () => {
    typeBack();
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
      phase.id,
      { summaryOverride: "元の概要" },
      expect.objectContaining({ baseVersion: 3 }),
    );
  });

  it("保存の前に出典だけが変われば帯を出し、保持で打った文を送る", async () => {
    typeBack();
    const outside = markedSummary("元の概要", "ai");
    phaseRead.row = { ...phase, summaryOverride: outside, version: 4 };
    await act(async () => {
      await flushAllAutoSaves().catch(() => {});
    });
    expect(updatePhase).not.toHaveBeenCalled();
    expect(conflicts().length).toBeGreaterThan(0);
    expect(phaseRead.row.summaryOverride).toBe(outside);

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await waitFor(() => expect(conflicts()).toHaveLength(0));
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
      phase.id,
      { summaryOverride: "元の概要" },
      expect.objectContaining({ baseVersion: 4 }),
    );
  });
});

it("打っていない欄の帯は、保持しても何も書かず、後の下書きは保存の前に上書きが外れれば帯を出す", async () => {
  openWith(phase);
  writeThrough();
  phaseRead.row = { ...phase, summaryOverride: "外の概要", version: 4 };
  act(() => {
    useExternalWriteStore.getState().pushConflict({
      documentKey: { kind: "codex", id: entry.id, phaseId: phase.id },
      sceneId: entry.id,
      domain: "codex",
      opType: "phase.update",
      entityId: phase.id,
    });
  });
  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });
  await waitFor(() => expect(conflicts()).toHaveLength(0));
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(updatePhase).not.toHaveBeenCalled();
  expect(summaryField()).toHaveValue("外の概要");

  // 打った下書きの保存の前に、外で上書きが外れる。
  fireEvent.change(summaryField(), { target: { value: "春" } });
  phaseRead.row = { ...phaseRead.row, summaryOverride: null, version: 5 };
  await act(async () => {
    await flushAllAutoSaves().catch(() => {});
  });
  expect(updatePhase).not.toHaveBeenCalled();
  expect(conflicts().length).toBeGreaterThan(0);
  expect(summaryField()).toHaveValue("春");
  expect(phaseRead.row.summaryOverride).toBeNull();
});

it.each([
  ["改行が CRLF の旧い平文", "一行目\r\n二行目"],
  [
    "整形した(空白と改行を含む)文書",
    JSON.stringify(JSON.parse(markedSummary("  元の概要  ", "human")), null, 2),
  ],
  ["AI の出典の印の文書", markedSummary("元の概要", "ai")],
])("打たずに焦点を移すだけなら書かない：%s", async (_name, stored) => {
  openWith({ ...phase, summaryOverride: stored });
  writeThrough();
  await act(async () => {
    summaryField().focus();
    summaryField().blur();
    await flushAllAutoSaves();
  });
  expect(updatePhase).not.toHaveBeenCalled();
  expect(phaseRead.row?.summaryOverride).toBe(stored);
  expect(storedSummary()).toBe(stored);
});

it("改行が CRLF の旧い平文へ、表示の文を打ち直した下書きは、保持で送る", async () => {
  openWith({ ...phase, summaryOverride: "一行目\r\n二行目" });
  writeThrough();
  fireEvent.change(summaryField(), { target: { value: "一行目\n二行目" } });
  phaseRead.row = { ...phase, summaryOverride: "外の概要", version: 4 };
  await act(async () => {
    await flushAllAutoSaves().catch(() => {});
  });
  expect(updatePhase).not.toHaveBeenCalled();
  expect(conflicts().length).toBeGreaterThan(0);

  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });
  await waitFor(() => expect(conflicts()).toHaveLength(0));
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
    phase.id,
    { summaryOverride: "一行目\n二行目" },
    expect.objectContaining({ baseVersion: 4 }),
  );
});

it("土台の文書の文字列そのものを打った下書きは、表示の文と違うので保持で送る", async () => {
  const stored = markedSummary("元の概要", "human");
  openWith({ ...phase, summaryOverride: stored });
  writeThrough();
  fireEvent.change(summaryField(), { target: { value: stored } });
  phaseRead.row = { ...phase, summaryOverride: "外の概要", version: 4 };
  await act(async () => {
    await flushAllAutoSaves().catch(() => {});
  });
  expect(updatePhase).not.toHaveBeenCalled();
  expect(conflicts().length).toBeGreaterThan(0);

  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });
  await waitFor(() => expect(conflicts()).toHaveLength(0));
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
    phase.id,
    { summaryOverride: stored },
    expect.objectContaining({ baseVersion: 4 }),
  );
});

it("伏せた段階から写した下書きを書込みの返事の前に打ち直すと、保持で打った文を送る", async () => {
  // 写した文は写し元の改行(CRLF)のまま送る。欄で打った値は LF になる。
  const source: CodexEntryPhase = {
    ...phase,
    id: "a",
    summaryOverride: "一行目\r\n二行目",
    contextModeOverride: "hidden",
  };
  const target = { ...phase, summaryOverride: null };
  phaseRead.row = target;
  usePhaseStore.setState({
    phasesByEntry: { [entry.id]: [source, target] },
    loadPhasesForEntry: async () => {
      usePhaseStore.setState({
        phasesByEntry: { [entry.id]: [source, phaseRead.row!] },
      });
    },
  });
  view();
  writeThrough();
  let release!: () => void;
  vi.mocked(updatePhase).mockImplementationOnce(
    (_id, data) =>
      new Promise<CodexEntryPhase>((resolve) => {
        release = () => {
          const written = { ...target, ...data, version: 4 };
          // 返事の後に、外の書込みが来る。
          phaseRead.row = {
            ...target,
            summaryOverride: "外の概要",
            version: 5,
          };
          resolve(attachWrittenVersion(written, 4));
        };
      }),
  );
  fireEvent.click(summaryField());
  fireEvent.click(screen.getByText(i18next.t("phase.copyAction")));
  let flushing!: Promise<void>;
  act(() => {
    flushing = flushAllAutoSaves().catch(() => {});
  });
  await waitFor(() => expect(updatePhase).toHaveBeenCalledTimes(1));
  fireEvent.change(summaryField(), {
    target: { value: "一行目\n二行目の先" },
  });
  fireEvent.change(summaryField(), { target: { value: "一行目\n二行目" } });
  await act(async () => {
    release();
    await flushing;
  });
  expect(updatePhase).toHaveBeenCalledExactlyOnceWith(
    phase.id,
    { summaryOverride: "一行目\r\n二行目" },
    expect.objectContaining({ baseVersion: 3 }),
  );
  expect(conflicts().length).toBeGreaterThan(0);

  await act(async () => {
    fireEvent.click(screen.getByTestId("external-edit-keep"));
  });
  await waitFor(() => expect(conflicts()).toHaveLength(0));
  await act(async () => {
    await flushAllAutoSaves();
  });
  expect(updatePhase).toHaveBeenCalledTimes(2);
  expect(updatePhase).toHaveBeenLastCalledWith(
    phase.id,
    { summaryOverride: "一行目\n二行目" },
    expect.objectContaining({ baseVersion: 5 }),
  );
  expect(summaryField()).toHaveValue("一行目\n二行目");
});

it.each(replies)(
  "保存の返事で%s時の後に空にした下書きは、保持で空を送る",
  async (_name, reply) => {
    openWith(phase);
    writeThrough();
    replyOnce(reply, { ...phase, summaryOverride: "春", version: 5 });
    await typeSummary("春");
    await typeSummary("");
    expect(updatePhase).toHaveBeenCalledTimes(1);
    expect(conflicts().length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(screen.getByTestId("external-edit-keep"));
    });
    await waitFor(() => expect(conflicts()).toHaveLength(0));
    await act(async () => {
      await flushAllAutoSaves();
    });
    expect(updatePhase).toHaveBeenCalledTimes(2);
    expect(updatePhase).toHaveBeenLastCalledWith(
      phase.id,
      { summaryOverride: "" },
      expect.objectContaining({ baseVersion: 5 }),
    );
    expect(summaryField()).toHaveValue("");
  },
);
