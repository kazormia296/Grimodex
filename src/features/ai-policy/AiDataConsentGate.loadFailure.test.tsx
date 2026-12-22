// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testDisclosure as disclosure } from "./aiDataConsentTestDisclosure";

// dialog の chunk を読み込めない時、要求は「同意なし」として断られ、送信されない
// （fail-closed）ことを固定する。遅い場合は AiDataConsentGate.lazyLoad.test.tsx。
vi.mock("./AiDataConsentDialog", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

const STORAGE_KEY = "grimodex:ai-data-consents/v1";

/** Gate が持つ「読み込み済みの dialog」の記憶ごと、試験ごとに作り直す。 */
async function freshGate() {
  vi.resetModules();
  const { AiDataConsentGate } = await import("./AiDataConsentGate");
  const broker = await import("./aiDataConsentBroker");
  return { AiDataConsentGate, ...broker };
}

describe("AiDataConsentGate の dialog を読み込めない時", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("同意なしとして断り、同意の記録を作らない。待っている次の要求も断る", async () => {
    const { AiDataConsentGate, requestAiDataConsent } = await freshGate();
    render(<AiDataConsentGate />);

    let results!: Promise<PromiseSettledResult<void>[]>;
    let done = false;
    await act(async () => {
      results = Promise.allSettled([
        requestAiDataConsent(disclosure),
        requestAiDataConsent({
          ...disclosure,
          consentId: "consent_byok_openai_2026_07_19_second",
        }),
      ]);
      void results.then(() => {
        done = true;
      });
    });
    await waitFor(() => expect(done).toBe(true));

    const settled = await results;
    expect(settled.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    for (const result of settled) {
      expect((result as PromiseRejectedResult).reason).toMatchObject({
        message: "ai-data-consent-required",
      });
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("画面は壊れない（error を上の ErrorBoundary へ投げない）", async () => {
    const { AiDataConsentGate, requestAiDataConsent } = await freshGate();
    const { container } = render(<AiDataConsentGate />);

    let outcome = "";
    await act(async () => {
      void requestAiDataConsent(disclosure).then(
        () => {
          outcome = "resolved";
        },
        (cause: Error) => {
          outcome = cause.message;
        },
      );
    });
    await waitFor(() => expect(outcome).not.toBe(""));
    expect(outcome).toBe("ai-data-consent-required");
    expect(container.childElementCount).toBe(0);
  });
});
