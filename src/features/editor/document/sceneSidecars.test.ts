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
  it("keeps a mark on its text in the body when the stored position is older", () => {
    const editor = new Editor({
      extensions: [StarterKit, ForeshadowSetupMark, ForeshadowPayoffMark],
      content:
        '<p>ハリソンは<span data-foreshadow-setup data-fs-setup-id="key" data-fs-id="fs-1">銀<strong>の鍵</strong></span>を<span data-foreshadow-payoff data-fp-id="fs-2">持つ</span></p>',
    });
    onTestFinished(() => editor.destroy());
    const marked = (name: string) => {
      const texts: string[] = [];
      editor.state.doc.descendants((node) => {
        const mark = node.marks.find(({ type }) => type.name === name);
        if (mark) texts.push(`${node.text}@${mark.attrs.baseVersion}`);
      });
      return texts;
    };

    // 名前を 2 字から 4 字にする前の位置。
    applySceneSidecars(
      editor,
      "scene-1",
      {
        spans: [],
        foreshadowMarks: [
          {
            from: 4,
            to: 7,
            markName: "foreshadowSetup",
            attrs: { setupId: "key", foreshadowId: "fs-1", baseVersion: 3 },
          },
          {
            from: 8,
            to: 10,
            markName: "foreshadowPayoff",
            attrs: { foreshadowId: "fs-2", baseVersion: 5 },
          },
        ],
        annotations: null,
        errors: [],
      },
      () => false,
    );

    expect(marked("foreshadowSetup")).toEqual(["銀@3", "の鍵@3"]);
    expect(marked("foreshadowPayoff")).toEqual(["持つ@5"]);
  });

  it("does not let a row without a mark cut a mark in the body", () => {
    const editor = new Editor({
      extensions: [StarterKit, ForeshadowSetupMark],
      content:
        '<p>太郎は<span data-foreshadow-setup data-fs-setup-id="key" data-fs-id="fs-1">銀の鍵</span>を持つ</p>',
    });
    onTestFinished(() => editor.destroy());
    const mark = (setupId: string, from: number, to: number) => ({
      from,
      to,
      markName: "foreshadowSetup" as const,
      attrs: { setupId, foreshadowId: "fs-1", baseVersion: 1 },
    });

    // 「adopted」は行だけにあり、「鍵を」を指す。
    applySceneSidecars(
      editor,
      "scene-1",
      {
        spans: [],
        foreshadowMarks: [mark("key", 4, 7), mark("adopted", 6, 8)],
        annotations: null,
        errors: [],
      },
      () => false,
    );

    const marked: string[] = [];
    editor.state.doc.descendants((node) => {
      for (const { attrs } of node.marks)
        marked.push(`${attrs.setupId}:${node.text}`);
    });
    expect(marked).toEqual(["key:銀の鍵", "adopted:を"]);
  });

  it.each(["note", "scene"] as const)(
    "projects stored foreshadow positions onto a %s",
    async () => {
      const editor = new Editor({
        extensions: [StarterKit, ForeshadowSetupMark, ForeshadowPayoffMark],
        content:
          '<p><span data-foreshadow-setup data-fs-setup-id="orphaned" data-fs-id="fs-1">旧位置</span>新位置<span data-foreshadow-payoff data-fp-id="fs-2">追加分</span></p>',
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
