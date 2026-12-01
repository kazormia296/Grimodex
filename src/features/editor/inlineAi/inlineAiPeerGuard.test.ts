import { describe, expect, it } from "vitest";
import { peerPersistedBindingDisposition } from "./inlineAiPeerGuard";

describe("EditorPane の peer 保存通知", () => {
  it.each([false, true])(
    "差分の持ち主は保存通知を保留する (dirty=%s)",
    (dirty) => {
      expect(
        peerPersistedBindingDisposition({
          currentVersion: 4,
          incomingVersion: 5,
          dirty,
          ownsInlineAiDiff: true,
        }),
      ).toBe("defer");
    },
  );

  it.each([
    [4, false, "apply"],
    [4, true, "ignore"],
    [6, false, "ignore"],
    [undefined, false, "ignore"],
  ] as const)(
    "差分の持ち主以外は従来の版と dirty の条件に従う",
    (currentVersion, dirty, expected) => {
      expect(
        peerPersistedBindingDisposition({
          currentVersion,
          incomingVersion: 5,
          dirty,
          ownsInlineAiDiff: false,
        }),
      ).toBe(expected);
    },
  );
});
