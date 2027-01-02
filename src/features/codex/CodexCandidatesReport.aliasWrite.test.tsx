// @vitest-environment happy-dom
// 候補の別名登録（codex-candidates-register-alias）を、実の SQLite と実の store で試験する。
// 一覧は外の書込みより遅れうる。保存の直前に読み直した配列へ足して、読んだ版で書く。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import i18next from "i18next";
import { toast } from "sonner";
import { awaitPendingEditorWrites } from "@/lib/editorQuiescence";

const extractCandidates = vi.hoisted(() => vi.fn());
vi.mock("./candidateExtractor", () => ({
  extractCodexCandidatesResult: (...args: unknown[]) =>
    Promise.resolve(extractCandidates(...args)).then((candidates) => ({
      ok: true,
      candidates,
    })),
}));
vi.mock("./candidateJudgment", () => ({
  judgeCandidates: vi.fn(),
}));
vi.mock("./codexCandidateDismissals", () => ({
  loadDismissedCandidateKeys: vi.fn(),
  saveDismissedCandidateKeys: vi.fn(),
}));
vi.mock("./codexStructureExtractionFlag", () => ({
  isCodexStructureExtractionReviewEnabled: () => false,
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import {
  registerPersistedBindingHandler,
  unregisterPersistedBindingHandler,
} from "@/features/editor/editorSaveRegistry";
import {
  createCodexSqliteFixture,
  resetCodexStoresFor,
  type CodexSqliteFixture,
} from "@/test-utils/__fixtures__/codexSqliteFixture";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { useCodexStore } from "./codexStore";
import { useCodexCandidateHostStore } from "./codexCandidateHostStore";
import { judgeCandidates, type CandidateJudgment } from "./candidateJudgment";
import { loadDismissedCandidateKeys } from "./codexCandidateDismissals";
import { CodexCandidatesReport } from "./CodexCandidatesReport";

const PROJECT = "project-candidates-alias";
const ENTRY = "entry-1";
const mockJudge = vi.mocked(judgeCandidates);
const mockLoadDismissed = vi.mocked(loadDismissedCandidateKeys);
const toastError = vi.mocked(toast.error);

let fx: CodexSqliteFixture;

function candidate(surface: string) {
  return {
    surface,
    lemma: surface,
    count: 3,
    firstSceneId: "s1",
    context: "",
  };
}

function aliasOf(surface: string): [string, CandidateJudgment] {
  return [
    surface,
    { surface, suggestedType: "character", summary: "", aliasOfId: ENTRY },
  ];
}

const aliasesInDb = () => JSON.parse(fx.row(ENTRY)!.aliases) as string[];

/**
 * 候補を 1 件だけ出し、AI 判定で別名として登録ボタンを出して押す。
 * beforeRegister は押す直前に呼ぶ（別の書込みを差し込む位置を、押した後の読み直しに合わせる）。
 */
async function clickRegisterAliasFor(
  surface: string,
  beforeRegister?: () => void,
) {
  extractCandidates.mockResolvedValue([candidate(surface)]);
  mockJudge.mockResolvedValue(new Map([aliasOf(surface)]));
  const user = userEvent.setup();
  render(<CodexCandidatesReport />);
  await user.click(await screen.findByTestId("codex-candidates-toggle"));
  await user.click(await screen.findByTestId("codex-candidates-judge"));
  const button = await screen.findByTestId("codex-candidates-register-alias");
  beforeRegister?.();
  await user.click(button);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadDismissed.mockResolvedValue(new Set());
  useCodexCandidateHostStore.getState().reset();
  fx = createCodexSqliteFixture(PROJECT);
  fx.install();
  resetCodexStoresFor(PROJECT);
  fx.seedEntry({ id: ENTRY, name: "ライカ", aliases: "[]" });
});

afterEach(() => {
  cleanup();
  fx.uninstall();
  fx.close();
});

describe("候補の別名登録は、読み直した版で、実の SQLite に書く", () => {
  it("画面の一覧が古くても、別の窓で足された別名と並べて登録する", async () => {
    await useCodexStore.getState().loadEntries();
    // 一覧の版は 1 のまま。DB だけが別の書込みで版 2 になる（feed はまだ届いていない）。
    fx.externalWrite(ENTRY, { aliases: JSON.stringify(["リン"]) });

    await clickRegisterAliasFor("ライカ嬢");

    await waitFor(() => expect(aliasesInDb()).toEqual(["リン", "ライカ嬢"]));
    expect(fx.row(ENTRY)!.version).toBe(3);
  });

  it("別名の登録の保存は、保存の待ちに載る", async () => {
    await useCodexStore.getState().loadEntries();
    let finish!: () => void;
    const previousUpdate = useCodexStore.getState().update;
    const update = vi.fn(
      () =>
        new Promise<{ persisted: boolean; version: number }>((resolve) => {
          finish = () => resolve({ persisted: false, version: 0 });
        }),
    );
    useCodexStore.setState({ update });
    try {
      await clickRegisterAliasFor("ライカ嬢");
      await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
      let settled = false;
      const waiting = awaitPendingEditorWrites().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      finish();
      await waiting;
      expect(settled).toBe(true);
    } finally {
      useCodexStore.setState({ update: previousUpdate });
    }
  });

  it("登録の後、書いた版を同じ項目を開いている画面へ知らせる", async () => {
    await useCodexStore.getState().loadEntries();
    const peer = createEditorInstanceId("codex-candidates-alias-peer");
    const key = { kind: "codex", id: ENTRY, phaseId: null } as const;
    const handler = vi.fn();
    registerPersistedBindingHandler(key, peer, handler);
    try {
      await clickRegisterAliasFor("ライカ嬢");
      await waitFor(() => expect(aliasesInDb()).toEqual(["ライカ嬢"]));
      const announced = handler.mock.calls.map(
        ([binding]) => (binding as { loadedVersion: number }).loadedVersion,
      );
      expect(announced).toEqual([2]);
    } finally {
      unregisterPersistedBindingHandler(key, peer, handler);
    }
  });

  it("読み直しと保存の間に版が進んだら保存せず、既存の編集競合の表示を出す", async () => {
    await useCodexStore.getState().loadEntries();
    // 押した後の最初の読み出し（読み直し）の直後に、別の書込みを 1 回差し込む。
    await clickRegisterAliasFor("ライカ嬢", () =>
      fx.writeAfterNextRead(ENTRY, { aliases: JSON.stringify(["リン"]) }),
    );

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(
        i18next.t("codex.store.editConflict"),
      ),
    );
    expect(aliasesInDb()).toEqual(["リン"]);
    expect(fx.row(ENTRY)!.version).toBe(2);
    expect(fx.log.map((entry) => entry.ok)).toEqual([false]);
  });

  it("登録を取り消すと直前に読み直した配列へ戻り、やり直すと登録が戻る", async () => {
    await useCodexStore.getState().loadEntries();
    fx.externalWrite(ENTRY, { aliases: JSON.stringify(["リン"]) });
    await clickRegisterAliasFor("ライカ嬢");
    await waitFor(() => expect(aliasesInDb()).toEqual(["リン", "ライカ嬢"]));

    await useGlobalHistoryStore.getState().undo();
    expect(aliasesInDb()).toEqual(["リン"]);
    await useGlobalHistoryStore.getState().redo();
    expect(aliasesInDb()).toEqual(["リン", "ライカ嬢"]);
    await useGlobalHistoryStore.getState().undo();
    expect(aliasesInDb()).toEqual(["リン"]);
  });
  it("数値の別名は消えず、そのまま残す", async () => {
    await useCodexStore.getState().loadEntries();
    fx.externalWrite(ENTRY, { aliases: '["リン",1]' });

    await clickRegisterAliasFor("ライカ嬢");

    await waitFor(() => expect(aliasesInDb()).toEqual(["リン", 1, "ライカ嬢"]));
  });

  it("読めない別名の列は書き換えない", async () => {
    await useCodexStore.getState().loadEntries();
    fx.externalWrite(ENTRY, { aliases: "[" });

    await clickRegisterAliasFor("ライカ嬢");

    await waitFor(() => expect(toastError).toHaveBeenCalledOnce());
    expect(fx.log).toEqual([]);
    expect(fx.row(ENTRY)!.aliases).toBe("[");
    expect(fx.row(ENTRY)!.version).toBe(2);
  });
  it("数値の別名は数値のまま残り、新しい別名だけを末尾に足す", async () => {
    await useCodexStore.getState().loadEntries();
    fx.externalWrite(ENTRY, { aliases: '["別名",1]' });

    await clickRegisterAliasFor("新");

    await waitFor(() => expect(aliasesInDb()).toEqual(["別名", 1, "新"]));
  });
});
