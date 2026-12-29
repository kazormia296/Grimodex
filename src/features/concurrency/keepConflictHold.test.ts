import { beforeEach, describe, expect, it } from "vitest";
import { clearExternalEditConflictRegistry } from "@/lib/externalEditConflictRegistry";
import { useExternalWriteStore } from "./externalWriteStore";
import { holdConflict } from "./keepConflictHold";

describe("keepConflictHold の release", () => {
  const documentKey = { kind: "snippet", id: "snippet-1" } as const;
  const push = () =>
    useExternalWriteStore.getState().pushConflict({
      documentKey,
      sceneId: documentKey.id,
      domain: "snippet",
      opType: "snippet.update",
      entityId: documentKey.id,
    });

  beforeEach(() => {
    useExternalWriteStore.getState().clear();
    clearExternalEditConflictRegistry();
  });

  it("待つ間に新しい書込みが無ければ帯を外し、true を返す", () => {
    push();
    const held = holdConflict(documentKey);
    expect(held.release()).toBe(true);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(0);
  });

  it("待つ間に 2 件目が届いていれば帯を外さず、false を返す", () => {
    push();
    const held = holdConflict(documentKey);
    push();
    expect(held.release()).toBe(false);
    expect(useExternalWriteStore.getState().conflicts).toHaveLength(1);
  });
});
