import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareUnsettledSaveRefusal } from "./workspaceSwitchOutcome.js";
import { classifyKnownIpcError } from "../shared/ipcContract.js";

const ready = {
  schemaVersion: 1,
  status: "ready",
  activation: "ready",
  revision: 3,
  bindingToken: "old",
} as const;
const code = "WORKSPACE_SAVE_UNSETTLED_PRE_NATIVE";
const failure = {
  ok: false,
  error: code,
  errorInfo: { code, message: code, outcome: "failed", retryable: false },
};

describe("prepareUnsettledSaveRefusal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Native 発行後の同じエラー文字列からは専用の code を推定しない", () => {
    expect(classifyKnownIpcError(code)).toBeUndefined();
  });

  it.each([
    "open_workspace",
    "restore_backup",
    "restore_recovery_candidate",
  ] as const)(
    "%s: settle を通し、その直後にも同じ窓・世代と ready が揃った時だけ照合値を返す",
    async (command) => {
      const owner = {};
      const read = vi.fn(async () => ready);
      const refuse = await prepareUnsettledSaveRefusal(
        read,
        () => owner,
        () => 1,
      );
      expect(read).toHaveBeenCalledOnce();
      const settle = vi.fn(async () => {
        expect(read).toHaveBeenCalledOnce();
      });
      await expect(
        refuse({ blocked: false, settle }, command, undefined),
      ).resolves.toEqual({
        ...failure,
        errorInfo: { ...failure.errorInfo, details: { bindingToken: "old" } },
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(settle).toHaveBeenCalledExactlyOnceWith({
        command,
        path: undefined,
        envelope: failure,
      });
    },
  );

  it.each([
    "最初から窓なし",
    "開始時に窓交替",
    "窓消滅",
    "主文書交替",
    "世代交替",
    "settle 中に交替",
    "返答直前に世代交替",
    "ready でない",
    "activation 不一致",
    "束縛交替",
    "空",
    "読取失敗",
    "開始時に期限切れ",
    "返答時に期限切れ",
  ])("%s: 値を付けずに決着し、遅着で変えない", async (scenario) => {
    vi.useFakeTimers();
    let owner: object | null = scenario === "最初から窓なし" ? null : {};
    let generation = 1;
    let reads = 0;
    let finish!: (view: typeof ready) => void;
    const late = new Promise<typeof ready>((resolve) => {
      finish = resolve;
    });
    const read = async () => {
      if (++reads === 1) {
        if (scenario === "開始時に窓交替") owner = {};
        if (scenario === "開始時に期限切れ") return late;
        if (scenario === "ready でない")
          return { ...ready, status: "transition" as const };
        return ready;
      }
      if (scenario === "返答直前に世代交替") generation++;
      if (scenario === "返答時に期限切れ") return late;
      if (scenario === "activation 不一致")
        return { ...ready, activation: "none" as const };
      if (scenario === "束縛交替") return { ...ready, bindingToken: "new" };
      if (scenario === "空") return undefined;
      if (scenario === "読取失敗") throw new Error("unavailable");
      return ready;
    };
    const prepared = prepareUnsettledSaveRefusal(
      read,
      () => owner,
      () => generation,
    );
    await vi.advanceTimersByTimeAsync(5000);
    const refuse = await prepared;
    if (scenario === "最初から窓なし") owner = {};
    if (scenario === "窓消滅") owner = null;
    if (scenario === "主文書交替") owner = {};
    if (scenario === "世代交替") generation++;
    const settle = vi.fn(async () => {
      if (scenario === "settle 中に交替") generation++;
    });
    const result = refuse(
      { blocked: false, settle },
      "open_workspace",
      "/next",
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toStrictEqual(failure);
    expect(settle).toHaveBeenCalledOnce();
    finish(ready);
    await vi.runAllTimersAsync();
    expect(await result).toStrictEqual(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});
