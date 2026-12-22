import { afterEach, describe, expect, it, vi } from "vitest";
import { registerQuiescenceParticipant } from "@/application/lifecycle/quiescenceParticipants";
import type { MapSticky } from "@/db/schema";
import i18next from "@/lib/i18n";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";
import { deleteStickyForHistory, pushMapDeletionHistory } from "./mapUndoGuard";

const h = vi.hoisted(() => ({
  execute: vi.fn(),
  getSticky: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@/db/client", async () => {
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  return { db: drizzle(h.execute) };
});
vi.mock("./mapApi", () => ({
  deleteStickyRow: () => h.execute("delete"),
  eraseAiBranchSnapshot: vi.fn(),
  getSticky: h.getSticky,
  recordMapEvent: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: h.toast } }));

afterEach(() => {
  useGlobalHistoryStore.getState().clear();
  vi.clearAllMocks();
});

describe.each(["undo", "redo"] as const)(
  "%s after a failed Map draft save",
  (direction) => {
    it.each(["unchanged", "changed"] as const)(
      "decides again when the saved content is %s",
      async (content) => {
        const sticky = {
          id: "sticky-1",
          title: null,
          body: '{"type":"doc","content":[]}',
        } as MapSticky;
        let current: MapSticky | undefined = sticky;
        h.getSticky.mockImplementation(async () => current);
        h.execute.mockImplementation(async (sql: string) => {
          if (sql.startsWith("delete")) current = undefined;
          return { rows: [] };
        });
        const history = useGlobalHistoryStore.getState;
        const replay = vi.fn(() =>
          deleteStickyForHistory(sticky, "stickyCreateBlocked"),
        );
        const other = async () => {};
        pushMapDeletionHistory({
          kind: "map",
          label: "Delete sticky",
          undo: direction === "undo" ? replay : other,
          redo: direction === "redo" ? replay : other,
        });
        if (direction === "redo") await history().undo();
        const source = direction === "undo" ? "past" : "future";
        const destination = source === "past" ? "future" : "past";
        const [entry] = history()[source];
        let fail = true;
        let dirty = true;
        const unregister = registerQuiescenceParticipant({
          id: sticky.id,
          scope: { kind: "map-sticky", entityId: sticky.id },
          isDirty: () => dirty,
          async flush() {
            if (fail) throw new Error("disk full");
            if (content === "changed")
              current = { ...sticky, title: "New title" };
            dirty = false;
          },
        });
        try {
          await history()[direction]();
          expect(history()[source]).toEqual([entry]);
          expect(history()[destination]).toEqual([]);
          expect(entry.retainOnVersionConflict).toBe(true);
          expect(h.toast).toHaveBeenCalledExactlyOnceWith(
            i18next.t("map.history.draftFlushFailed"),
          );
          expect(current).toBe(sticky);

          fail = false;
          h.toast.mockClear();
          await history()[direction]();
          expect(replay).toHaveBeenCalledTimes(2);
          expect(history()[source]).toEqual([]);
          expect(entry.retainOnVersionConflict).toBe(false);
          expect(dirty).toBe(false);
          if (content === "changed") {
            expect(history()[destination]).toEqual([]);
            expect(h.toast).toHaveBeenCalledExactlyOnceWith(
              i18next.t("map.history.stickyCreateBlocked"),
            );
            expect(current?.title).toBe("New title");
          } else {
            expect(history()[destination]).toEqual([entry]);
            expect(h.toast).not.toHaveBeenCalled();
            expect(current).toBeUndefined();
          }
        } finally {
          unregister();
        }
      },
    );
  },
);
