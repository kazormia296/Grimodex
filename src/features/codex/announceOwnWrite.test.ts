import { describe, expect, it, vi } from "vitest";

import { registerPersistedBindingHandler } from "@/features/editor/editorSaveRegistry";
import { createEditorInstanceId } from "@/features/editor/document/documentKey";
import { announceOwnWrite } from "./announceOwnWrite";

const key = { kind: "codex", id: "entry-1", phaseId: null } as const;
const handler = vi.fn();
registerPersistedBindingHandler(key, createEditorInstanceId("test"), handler);

describe("announceOwnWrite", () => {
  it("書いた版と、1 つ前の照合版を知らせる", () => {
    announceOwnWrite("codex", key.id, 2);
    expect(handler).toHaveBeenCalledWith(
      { ...key, loadedVersion: 2 },
      undefined,
      undefined,
      1,
      1,
    );
  });

  it("受け手の例外は呼び手へ出さない", () => {
    handler.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    expect(() => announceOwnWrite("codex", key.id, 2)).not.toThrow();
  });
});
