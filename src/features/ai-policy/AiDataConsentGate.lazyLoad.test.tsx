// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { testDisclosure as disclosure } from "./aiDataConsentTestDisclosure";

// dialog は同意の要求が出た時に動的 import で読み込む。読み込みが遅い間も、
// 同意なしに送信されない（fail-closed）ことを固定する。失敗の側は
// AiDataConsentGate.loadFailure.test.tsx（mock の結果は file 内で使い回されるため別 file）。
const control = vi.hoisted(() => ({ gate: null as Promise<void> | null }));

vi.mock("./AiDataConsentDialog", async (importOriginal) => {
  const actual = await importOriginal();
  await control.gate; // 試験が放すまで読み込みを止める
  return actual;
});

const STORAGE_KEY = "grimodex:ai-data-consents/v1";

describe("AiDataConsentGate の dialog の読み込みが遅い時", () => {
  it("dialog は出ず要求は保留のまま。同意は dialog の操作だけで通る", async () => {
    localStorage.clear();
    let release!: () => void;
    control.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { AiDataConsentGate } = await import("./AiDataConsentGate");
    const { requestAiDataConsent } = await import("./aiDataConsentBroker");
    render(<AiDataConsentGate />);

    let settled = false;
    let pending!: Promise<void>;
    await act(async () => {
      pending = requestAiDataConsent(disclosure);
      pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // 読み込み中：dialog は無く、要求は解決も拒否もされず、同意の記録も無い。
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(settled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();

    await act(async () => {
      release();
    });
    await screen.findByRole(
      "dialog",
      { name: "AIで処理する前に確認" },
      { timeout: 5_000 },
    );
    // dialog が出ただけでは解決しない。
    expect(settled).toBe(false);

    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "同意してAIを使う" }));
    await expect(pending).resolves.toBeUndefined();
    expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
  });

  it("読み込み済みの dialog は、Gate を付け直しても壊れずに出る", async () => {
    localStorage.clear();
    control.gate = null;
    vi.resetModules();
    const { AiDataConsentGate } = await import("./AiDataConsentGate");
    const { declineActiveAiDataConsent, requestAiDataConsent } =
      await import("./aiDataConsentBroker");
    const name = { name: "AIで処理する前に確認" };

    const first = render(<AiDataConsentGate />);
    let firstRequest!: Promise<void>;
    await act(async () => {
      firstRequest = requestAiDataConsent(disclosure);
    });
    await screen.findByRole("dialog", name, { timeout: 5_000 });
    act(() => declineActiveAiDataConsent());
    await expect(firstRequest).rejects.toThrow("ai-data-consent-required");
    first.unmount();

    // 付け直し：読み込み済みの dialog が最初から使われる（関数を useState に直に渡すと、
    // React がそれを初期値の関数として props なしで呼び、描画中に落ちる）。
    render(<AiDataConsentGate />);
    let secondRequest!: Promise<void>;
    await act(async () => {
      secondRequest = requestAiDataConsent(disclosure);
    });
    expect(
      await screen.findByRole("dialog", name, { timeout: 5_000 }),
    ).toBeTruthy();
    act(() => declineActiveAiDataConsent());
    await expect(secondRequest).rejects.toThrow("ai-data-consent-required");
  });
});
