// @vitest-environment happy-dom
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { debugLog } from "@/lib/debugLog";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { ForeshadowPayoffMark } from "@/features/foreshadow/marks/ForeshadowPayoffMark";
import { ForeshadowSetupMark } from "@/features/foreshadow/marks/ForeshadowSetupMark";
import {
  applySceneSidecars,
  loadSceneSidecars,
  SceneForeshadowAnchorsUnavailableError,
} from "./sceneSidecars";

describe("loadSceneSidecars", () => {
  it("keeps successful sidecars when one parallel load fails", async () => {
    const loadAuthorshipSpans = vi
      .fn()
      .mockRejectedValue(new Error("authorship unavailable"));
    const loadForeshadowAnchors = vi.fn().mockResolvedValue([]);
    const listAnnotationsForScene = vi
      .fn()
      .mockResolvedValue({ annotations: [] });

    const result = await loadSceneSidecars("scene-1", "project-1", {
      loadAuthorshipSpans,
      loadForeshadowAnchors,
      listAnnotationsForScene,
    });

    expect(result.spans).toEqual([]);
    expect(result.foreshadowMarks).toEqual([]);
    expect(result.annotations).toEqual({ annotations: [] });
    expect(result.errors).toEqual([
      { label: "authorshipSpans", reason: expect.any(Error) },
    ]);
    expect(listAnnotationsForScene).toHaveBeenCalledWith({
      projectId: "project-1",
      sceneId: "scene-1",
    });
  });

  it("retains a D2a foreshadow denial for the caller to handle", async () => {
    const result = await loadSceneSidecars("scene-1", "project-1", {
      loadAuthorshipSpans: vi.fn().mockResolvedValue([]),
      loadForeshadowAnchors: vi
        .fn()
        .mockRejectedValue(
          new Error("D2A_EGRESS_DENIED: plaintext-publication"),
        ),
      listAnnotationsForScene: vi.fn().mockResolvedValue({ annotations: [] }),
    });

    expect(result.errors).toEqual([
      {
        label: "foreshadowAnchors",
        reason: expect.any(Error),
      },
    ]);
    expect((result.errors[0]?.reason as Error).message).toContain(
      "D2A_EGRESS_DENIED:",
    );
  });
});

describe("applySceneSidecars", () => {
  it.each(["note", "scene"] as const)(
    "projects stored foreshadow positions onto a %s",
    async () => {
      const editor = new Editor({
        extensions: [StarterKit, ForeshadowSetupMark, ForeshadowPayoffMark],
        content:
          '<p><span data-foreshadow-setup data-fs-setup-id="setup-1" data-fs-id="fs-1">旧位置</span>新位置<span data-foreshadow-payoff data-fp-id="fs-2">追加分</span></p>',
      });

      try {
        const sidecars = await loadSceneSidecars("node-1", "project-1", {
          loadAuthorshipSpans: vi.fn().mockResolvedValue([]),
          loadForeshadowAnchors: vi.fn().mockResolvedValue([
            {
              from: 4,
              to: 7,
              markName: "foreshadowSetup",
              attrs: {
                setupId: "setup-1",
                foreshadowId: "fs-1",
                baseVersion: 2,
              },
            },
          ]),
          listAnnotationsForScene: vi
            .fn()
            .mockResolvedValue({ annotations: [] }),
        });

        applySceneSidecars(editor, "node-1", sidecars, () => false);

        const { doc } = editor.state;
        expect(
          doc.rangeHasMark(1, 4, editor.schema.marks.foreshadowSetup),
        ).toBe(false);
        expect(doc.nodeAt(4)?.marks[0]?.attrs).toEqual({
          setupId: "setup-1",
          foreshadowId: "fs-1",
          baseVersion: 2,
        });
        expect(
          doc.rangeHasMark(7, 10, editor.schema.marks.foreshadowPayoff),
        ).toBe(false);
      } finally {
        editor.destroy();
      }
    },
  );

  it.each(["annotations", "authorshipSpans"])(
    "%s の通常の読込失敗は、他の読みが取り消されても記録する",
    async (failed) => {
      const error = vi.spyOn(debugLog, "error");
      onTestFinished(() => error.mockRestore());
      const reject = (label: string) =>
        vi
          .fn()
          .mockRejectedValue(
            label === failed
              ? new Error("DB failure")
              : { code: "IPC_READ_CANCELLED" },
          );
      const sidecars = await loadSceneSidecars("scene-1", "project-1", {
        loadAuthorshipSpans: reject("authorshipSpans"),
        loadForeshadowAnchors: vi.fn().mockResolvedValue([]),
        listAnnotationsForScene: reject("annotations"),
      });
      const editor = { schema: { marks: {} } };
      expect(
        applySceneSidecars(editor as never, "scene-1", sidecars, () => false),
      ).toBe("cancelled");
      expect(error).toHaveBeenCalledExactlyOnceWith(
        "EditorPane",
        `sceneLoad.loadAnchors:${failed} failed`,
        expect.stringContaining("DB failure"),
      );
    },
  );

  it("does not dispatch editor marks after cancellation", () => {
    const editor = {
      schema: { marks: {} },
      chain: vi.fn(),
    };

    applySceneSidecars(
      editor as never,
      "scene-1",
      {
        spans: [],
        foreshadowMarks: [],
        annotations: null,
        errors: [],
      },
      () => true,
    );

    expect(editor.chain).not.toHaveBeenCalled();
  });

  it("fails closed for a denied foreshadow read", () => {
    const editor = {
      schema: { marks: {} },
      chain: vi.fn(),
    };

    expect(() =>
      applySceneSidecars(
        editor as never,
        "scene-1",
        {
          spans: [],
          foreshadowMarks: [],
          annotations: { annotations: [] } as never,
          errors: [
            {
              label: "foreshadowAnchors",
              reason: new Error("D2A_EGRESS_DENIED: plaintext-publication"),
            },
          ],
        },
        () => false,
      ),
    ).toThrow(SceneForeshadowAnchorsUnavailableError);
    expect(editor.chain).not.toHaveBeenCalled();
  });

  it.each(["authorshipSpans", "annotations"] as const)(
    "fails closed for a D2a-denied %s read too, instead of hydrating without it (DR-DA2B-R5)",
    (label) => {
      const editor = { schema: { marks: {} }, chain: vi.fn() };
      expect(() =>
        applySceneSidecars(
          editor as never,
          "scene-1",
          {
            spans: [],
            foreshadowMarks: [],
            annotations: null,
            errors: [
              {
                label,
                reason: new Error(
                  "db_execute rejected: D2A_EGRESS_DENIED: plaintext-publication: route db_execute is unavailable in profile local-only mode",
                ),
              },
            ],
          },
          () => false,
        ),
      ).toThrow(SceneForeshadowAnchorsUnavailableError);
      expect(editor.chain).not.toHaveBeenCalled();
    },
  );
});
