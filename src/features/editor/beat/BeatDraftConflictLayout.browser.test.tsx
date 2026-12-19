import { useEffect, useMemo } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { toast } from "sonner";
import { AppToaster } from "@/components/AppToaster";
import { _resetQuiescenceParticipantsForTests } from "@/application/lifecycle/quiescenceParticipants";
import { useQuiescentDraftParticipant } from "@/application/lifecycle/useQuiescentDraftParticipant";
import BeatDraftConflict from "./BeatDraftConflict";
import {
  _resetGridBeatMutationQueueForTests,
  useGridBeatConflicts,
} from "./gridBeatMutationQueue";

// sonner は mock しない。実際の通知と、解決欄の矩形を実 Chromium で比べる。
function ConflictFixture() {
  const draft = useMemo(
    () => ({ identity: "geometry-draft", generation: 1, dirty: true }),
    [],
  );
  useQuiescentDraftParticipant({
    id: draft.identity,
    enabled: true,
    isDirty: () => true,
    generation: () => 1,
    flush: () => Promise.reject(new Error("rejected")),
    discard: () => {},
    recovery: () => ({ kind: "grid-beat", text: "書きかけの文" }),
  });
  useEffect(() => {
    useGridBeatConflicts.setState(new Map([[draft, 1]]), true);
    return () => useGridBeatConflicts.setState(new Map(), true);
  }, [draft]);
  return null;
}

const overlaps = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

afterEach(() => {
  cleanup();
  _resetQuiescenceParticipantsForTests();
  _resetGridBeatMutationQueueForTests();
});

it.each([600, 720, 800, 1024, 1280])(
  "拒否の通知と解決欄のボタンは、幅 %i px で矩形が重ならない",
  async (width) => {
    await page.viewport(width, 800);
    render(
      <>
        <main
          className="relative isolate flex min-h-0 flex-1 overflow-hidden outline-none"
          style={{ position: "relative", width: "100vw", height: "100vh" }}
        >
          <ConflictFixture />
          <BeatDraftConflict />
        </main>
        <AppToaster />
      </>,
    );
    await waitFor(() => expect(document.querySelector("aside")).not.toBeNull());
    await act(async () => {
      toast.error("拒否の通知", {
        id: "grid-write-rejected:geometry",
        duration: 60_000,
      });
    });
    const notice = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-sonner-toast]");
      expect(el).not.toBeNull();
      expect(el?.dataset.mounted).toBe("true");
      return el!;
    });
    // 通知の出る動きが終わってから矩形を測る。
    await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
    const aside = document.querySelector("aside")!;
    const noticeRect = notice.getBoundingClientRect();
    expect(noticeRect.width).toBeGreaterThan(0);
    expect(overlaps(noticeRect, aside.getBoundingClientRect())).toBe(false);
    const buttons = aside.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(overlaps(noticeRect, button.getBoundingClientRect())).toBe(false);
    }
  },
);
