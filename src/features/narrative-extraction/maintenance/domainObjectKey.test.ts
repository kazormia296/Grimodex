import { describe, expect, it } from "vitest";
import { CONTRACT_WHITESPACE_CODE_POINTS } from "../../narrative-semantic-core/contracts/contractString";

import {
  assertValidDomainObjectKey,
  domainObjectKeysEqual,
  domainObjectKeyToString,
  type DomainObjectKey,
} from "./domainObjectKey";

describe("domainObjectKeyToString", () => {
  it("does not collide when identifier values contain delimiters", () => {
    const left: DomainObjectKey = {
      kind: "import-source",
      sourceSetId: "source:object",
    };
    const right: DomainObjectKey = {
      kind: "import-source",
      sourceSetId: "source",
      objectKey: "object",
    };

    expect(domainObjectKeyToString(left)).not.toBe(
      domainObjectKeyToString(right),
    );
    expect(domainObjectKeysEqual(left, right)).toBe(false);
  });

  it("is stable for the same typed key", () => {
    expect(domainObjectKeyToString({ kind: "scene", sceneId: "scene:1" })).toBe(
      '["scene","scene:1"]',
    );
  });

  it("preserves the full state change id in the tagged key", () => {
    const key: DomainObjectKey = {
      kind: "codex-state-change",
      changeId: "change:1",
    };
    assertValidDomainObjectKey(key);
    expect(domainObjectKeyToString(key)).toBe(
      '["codex-state-change","change:1"]',
    );
  });

  it("rejects malformed state change keys and unknown kinds", () => {
    for (const key of [
      { kind: "codex-state-change" },
      { kind: "codex-state-change", changeId: "" },
      { kind: "codex-state-change", changeId: " " },
      { kind: "codex-state-change", changeId: 1 },
      { kind: "codex-state-change", changeId: "c", extra: true },
      { kind: "unknown", changeId: "c" },
    ]) {
      expect(() => assertValidDomainObjectKey(key as DomainObjectKey)).toThrow(
        TypeError,
      );
    }
  });

  it.each([
    ["a byte-order mark alone", "﻿"],
    ["a next-line control alone", "\u0085"],
    ["leading contract whitespace", " c"],
    ["trailing contract whitespace", "c﻿"],
    ["a C0 control", "a\u0001b"],
    ["a tab", "a\tb"],
    ["DEL", "a\u007Fb"],
    ["an internal next-line control", "a\u0085b"],
    ["257 UTF-8 bytes", "a".repeat(257)],
    ["258 UTF-8 bytes in 86 characters", "あ".repeat(86)],
    ["a lone high surrogate", "\uD800"],
    ["a lone low surrogate", "a\uDC00"],
  ])("rejects a state change id with %s", (_label, changeId) => {
    expect(() =>
      assertValidDomainObjectKey({ kind: "codex-state-change", changeId }),
    ).toThrow(TypeError);
  });

  it.each(
    CONTRACT_WHITESPACE_CODE_POINTS.flatMap((codePoint) => {
      const whitespace = String.fromCodePoint(codePoint);
      const label = `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
      return [
        [`${label} alone`, whitespace],
        [`${label} leading`, `${whitespace}c`],
        [`${label} trailing`, `c${whitespace}`],
      ];
    }),
  )(
    "rejects a state change id with contract whitespace %s",
    (_label, changeId) => {
      expect(() =>
        assertValidDomainObjectKey({ kind: "codex-state-change", changeId }),
      ).toThrow(TypeError);
    },
  );

  it.each([
    ["256 ASCII bytes", "a".repeat(256)],
    ["256 UTF-8 bytes", "あ".repeat(85) + "a"],
    ["an internal space", "a b"],
    ["an internal byte-order mark", "a﻿b"],
    ["a surrogate pair", "a\u{1F600}"],
  ])("accepts a state change id with %s", (_label, changeId) => {
    expect(() =>
      assertValidDomainObjectKey({ kind: "codex-state-change", changeId }),
    ).not.toThrow();
  });

  it("keeps child identities independent from aggregate roots", () => {
    expect(
      domainObjectKeyToString({ kind: "plot-marker", markerId: "marker-1" }),
    ).toBe('["plot-marker","marker-1"]');
    expect(
      domainObjectKeyToString({
        kind: "foreshadow-setup",
        setupId: "setup-1",
      }),
    ).not.toBe(
      domainObjectKeyToString({ kind: "foreshadow", foreshadowId: "setup-1" }),
    );
  });

  it("rejects missing identities instead of coalescing malformed keys", () => {
    expect(() =>
      assertValidDomainObjectKey({ kind: "scene", sceneId: "" }),
    ).toThrow("sceneId is required");
    expect(() =>
      assertValidDomainObjectKey({
        kind: "import-source",
        sourceSetId: "source",
        objectKey: " ",
      }),
    ).toThrow("objectKey is required");
  });
});
