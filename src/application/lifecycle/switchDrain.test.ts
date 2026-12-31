/**
 * 切替が読み取りを閉じる前に、残りの保存を流す順。
 *
 * 書き手は「DB を読んでから書く」形の代役。読み取りの閉鎖は本物の IPC の列が行う。
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { projects } from "@/db/schema";
import { useInlineAiStore } from "@/features/editor/inlineAi/inlineAiStore";
import { beginTimelapseGenesisBarrier } from "@/features/timelapse/genesisBarrier";
import { acquireQuiescenceLeaseAfterTimelapseGenesis } from "@/features/timelapse/genesisQuiescence";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import {
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { installBrowserMock } from "@/lib/tauri";
import { registerActiveTurnStopper } from "@/lib/activeTurnStopRegistry";
import { trackPendingEditorWrite } from "@/lib/editorQuiescence";

import {
  drainWritersBeforeReadSeal,
  flushStrictQuiescence,
  StrictQuiescenceError,
} from "./quiescenceCoordinator";
import {
  acquireQuiescenceLease,
  canScheduleQuiescenceMutation,
  isQuiescenceLeaseActive,
  type QuiescenceLeaseReason,
} from "./quiescenceLease";

const PROJECT = "switch-drain";

/** 未保存の文を 1 つ持つ書き手。保存は先に読む。 */
const writer = {
  pending: null as string | null,
  /** 保存の呼び出しごとの、その時に予約できたか。 */
  admissions: [] as boolean[],
  afterSave: null as null | (() => void),
  async flush(): Promise<void> {
    writer.admissions.push(canScheduleQuiescenceMutation());
    const draft = writer.pending;
    if (draft !== null) {
      await db.select().from(projects).where(eq(projects.id, PROJECT));
      await db
        .update(projects)
        .set({ title: draft })
        .where(eq(projects.id, PROJECT));
      if (writer.pending === draft) writer.pending = null;
    }
    writer.afterSave?.();
  },
};

let unregister: Array<() => void> = [];
let browser: PersistentBrowserMock;

beforeEach(async () => {
  browser = await createBrowserMock({ allowProtectedWriterTestFixtures: true });
  installBrowserMock(browser);
  await db.delete(projects).where(eq(projects.id, PROJECT));
  await db.insert(projects).values({
    id: PROJECT,
    title: "before",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  writer.pending = null;
  writer.admissions = [];
  writer.afterSave = null;
  unregister = [
    registerQuiescenceProvider({
      id: createQuiescenceProviderId("switch-drain-writer"),
      stage: "autosave",
      flush: () => writer.flush(),
    }),
  ];
});

afterEach(() => {
  for (const off of unregister) off();
  useInlineAiStore.setState({ status: "idle", stagedProseUncertain: false });
  registerActiveTurnStopper({ isActive: () => false, stop: () => {} });
  vi.useRealTimers();
  // 閉じないと、件数が増えた時に仮の DB のメモリが足りなくなる。
  browser.close();
});

const storedTitle = async (): Promise<string> =>
  (await db.select().from(projects).where(eq(projects.id, PROJECT)))[0].title;

/** 製品の呼び手と同じ順の切替。 */
async function switchScope(reason: QuiescenceLeaseReason): Promise<void> {
  const lease = await acquireQuiescenceLeaseAfterTimelapseGenesis(reason, {
    allowDegraded: true,
  });
  try {
    await flushStrictQuiescence();
  } finally {
    lease.release();
  }
}

describe.each(["project-load", "workspace-open"] as const)(
  "切替（%s）の前に残りの保存を流す",
  (reason) => {
    it("先に読む保存も、閉じる前に流れて保存される", async () => {
      writer.pending = "after";

      await switchScope(reason);

      expect(await storedTitle()).toBe("after");
      // 最初の呼び出しは、予約が開いたまま。
      expect(writer.admissions[0]).toBe(true);
    });

    it("流し終えてから枠を取るまでの入力は失わず、次の切替で保存する", async () => {
      writer.pending = "first";
      let calls = 0;
      // 閉じる前の流しは 2 巡。2 巡目の保存の直後に打つ。
      writer.afterSave = () => {
        if (++calls === 2) writer.pending = "typed late";
      };

      // 枠の中の読み取りは拒まれる。
      await expect(switchScope(reason)).rejects.toThrow("Failed query");
      expect(writer.pending).toBe("typed late");

      await switchScope(reason);
      expect(await storedTitle()).toBe("typed late");
    });

    it("1 件の保存が失敗しても、ほかの保存は流す", async () => {
      unregister.push(
        registerQuiescenceProvider({
          id: createQuiescenceProviderId("switch-drain-broken"),
          stage: "autosave",
          flush: async () => {
            throw new Error("broken writer");
          },
        }),
      );
      writer.pending = "after";

      await expect(switchScope(reason)).rejects.toThrow("broken writer");

      expect(await storedTitle()).toBe("after");
    });

    it("流している間に AI の差分が出たら、枠を取らずに切替を止める", async () => {
      writer.afterSave = () =>
        useInlineAiStore.setState({ status: "diffShown" });

      await expect(switchScope(reason)).rejects.toThrow(StrictQuiescenceError);

      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("流している間に応答が始まったら、枠を取らずに切替を止める", async () => {
      let streaming = false;
      registerActiveTurnStopper({
        isActive: () => streaming,
        stop: () => {},
      });
      writer.afterSave = () => {
        streaming = true;
      };

      await expect(switchScope(reason)).rejects.toThrow(StrictQuiescenceError);

      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("準備中に別の回が始まり終了したら応答中の真偽値が同じでも断る", async () => {
      let generation = 1;
      registerActiveTurnStopper({
        isActive: () => true,
        scope: () => ({ sessionId: "a", generation, hasOtherTurn: false }),
        stop: vi.fn(),
      });
      writer.afterSave = () => {
        generation++;
      };
      await expect(switchScope(reason)).rejects.toThrow(StrictQuiescenceError);
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("1 回きりの書込みが流しの間に失敗したら、切替を止める", async () => {
      let fail!: (error: Error) => void;
      void trackPendingEditorWrite(
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
      ).catch(() => {});
      // 書込みの追跡を待ち始めた後で失敗させる。
      unregister.push(
        registerQuiescenceProvider({
          id: createQuiescenceProviderId("switch-drain-fail-later"),
          stage: "external-write-back",
          flush: async () => {
            setTimeout(() => fail(new Error("one-shot write failed")), 0);
          },
        }),
      );
      writer.pending = "after";

      await expect(switchScope(reason)).rejects.toThrow(
        "One or more editor writes failed",
      );

      expect(await storedTitle()).toBe("after");
      expect(isQuiescenceLeaseActive()).toBe(false);
    });

    it("流し終えてから枠を取る直前に AI の差分が出ても、切替を止める", async () => {
      // 枠の準備は、読み込み済みの作品の起点の完了を待つ。
      publishCurrentProjectId(PROJECT);
      const genesis = beginTimelapseGenesisBarrier(PROJECT);
      try {
        const switching = switchScope(reason);
        // 流しが済み、枠の準備に入るまで待つ。
        await vi.waitFor(() =>
          expect(canScheduleQuiescenceMutation()).toBe(false),
        );
        expect(isQuiescenceLeaseActive()).toBe(false);
        useInlineAiStore.setState({ status: "diffShown" });
        genesis.complete();

        await expect(switching).rejects.toThrow(StrictQuiescenceError);
        expect(isQuiescenceLeaseActive()).toBe(false);
        expect(canScheduleQuiescenceMutation()).toBe(true);
      } finally {
        publishCurrentProjectId(null);
      }
    });

    it("AI の差分が確定待ちの間は、閉じる前に流さない", async () => {
      useInlineAiStore.setState({ status: "diffShown" });

      const lease = await acquireQuiescenceLeaseAfterTimelapseGenesis(reason);
      lease.release();

      expect(writer.admissions).toEqual([]);
    });

    it("反映を確かめられない提案の差分は切替を止めないので、閉じる前に流す", async () => {
      useInlineAiStore.setState({
        status: "diffShown",
        stagedProseUncertain: true,
      });
      writer.pending = "after";

      await switchScope(reason);

      expect(await storedTitle()).toBe("after");
      expect(writer.admissions[0]).toBe(true);
    });
  },
);

describe("切替でない枠は、前のまま", () => {
  it("終了の枠は、閉じる前の流しをしない", async () => {
    const lease =
      await acquireQuiescenceLeaseAfterTimelapseGenesis("window-close");
    lease.release();

    expect(writer.admissions).toEqual([]);
  });

  it("ほかの枠がある間は、流さない", async () => {
    const held = acquireQuiescenceLease("project-load");
    const lease =
      await acquireQuiescenceLeaseAfterTimelapseGenesis("project-load");
    lease.release();
    held.release();

    expect(writer.admissions).toEqual([]);
  });
});

describe("閉じる前に呼ぶ口", () => {
  it("打った内容を書かない scoped-mutations の口は、枠の中でだけ呼ぶ", async () => {
    const admissions: boolean[] = [];
    unregister.push(
      registerQuiescenceProvider({
        id: createQuiescenceProviderId("switch-drain-derived"),
        stage: "scoped-mutations",
        flush: async () => {
          admissions.push(canScheduleQuiescenceMutation());
        },
      }),
    );

    await switchScope("project-load");

    expect(admissions).toEqual([false]);
  });
});

describe("閉じる前の流しの上限と重なり", () => {
  const idle = async (): Promise<void> => {};

  it("固まる保存は 10 秒で打ち切り、切替を止める", async () => {
    vi.useFakeTimers();
    const later = vi.fn(idle);
    const outcome = drainWritersBeforeReadSeal(
      () => false,
      [() => new Promise<void>(() => {}), later],
    ).then(
      () => "done",
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toBeInstanceOf(StrictQuiescenceError);
    expect(later).not.toHaveBeenCalled();
  });

  it("重なった要求の片方だけがやめたい時は、流し切る", async () => {
    const later = vi.fn(idle);
    const flushes = [
      () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
      later,
    ];
    let firstWantsStop = false;

    const first = drainWritersBeforeReadSeal(() => firstWantsStop, flushes);
    const second = drainWritersBeforeReadSeal(() => false, flushes);
    firstWantsStop = true;
    await Promise.all([first, second]);

    expect(later).toHaveBeenCalledTimes(2);
  });

  it("重なった要求は同じ流しを待ち、呼んだ順に進む", async () => {
    const autoSaves = vi.fn(idle);
    const order: string[] = [];
    const shared = [autoSaves];

    await Promise.all([
      drainWritersBeforeReadSeal(() => false, shared).then(() =>
        order.push("first"),
      ),
      drainWritersBeforeReadSeal(() => false, shared).then(() =>
        order.push("second"),
      ),
    ]);

    expect(autoSaves).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["first", "second"]);
  });
});
