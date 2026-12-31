import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CodexMatchTarget } from "./codexMatcher";

// ---------------------------------------------------------------------------
// Mock setup — simulate non-Tauri environment (fallback path)
// ---------------------------------------------------------------------------

// We test the JS fallback path since native IPC is not available in Vitest
// (neither Tauri nor Electron). The native path is covered by Rust unit tests
// in grimodex-core codex_matching.rs + the napi node:test smoke suite.

vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  isTauri: vi.fn().mockReturnValue(false),
}));

vi.mock("@/lib/shell", () => ({
  isElectron: vi.fn().mockReturnValue(false),
}));

vi.mock("@/features/project/projectLoadGate", () => ({
  isProjectLoading: vi.fn().mockReturnValue(false),
  whenProjectLoadDone: vi.fn().mockResolvedValue(undefined),
}));

import { invoke, isTauri } from "@/lib/tauri";
import { isElectron } from "@/lib/shell";
import {
  rebuildMatcher,
  matchText,
  findMentionedEntriesAsync,
} from "./rustMatcher";

const ENTRIES: CodexMatchTarget[] = [
  { id: "c1", name: "太郎", type: "character" },
  { id: "c2", name: "花子", type: "character" },
  { id: "c3", name: "Alice", type: "character" },
];

// In test env, __TAURI_INTERNALS__ is not in window → fallback path is used
beforeEach(() => {
  vi.clearAllMocks();
});

describe("rebuildMatcher (non-Tauri)", () => {
  it("does not call invoke when Tauri is unavailable", async () => {
    await rebuildMatcher(ENTRIES);
    expect(invoke).not.toHaveBeenCalled();
  });
});

it("旧 Tauri では照合の IPC を呼ばず JS で照合する", async () => {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(isElectron).mockReturnValue(false);
  try {
    await rebuildMatcher(ENTRIES);
    const matches = await matchText("太郎は走った", ENTRIES);
    expect(matches.map((match) => match.entryId)).toEqual(["c1"]);
    await expect(
      findMentionedEntriesAsync("花子が来た", ENTRIES),
    ).resolves.toEqual([ENTRIES[1]]);
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    vi.mocked(isTauri).mockReturnValue(false);
  }
});

describe("matchText (non-Tauri fallback)", () => {
  it("matches CJK entries via JS fallback", async () => {
    const matches = await matchText("太郎は走った", ENTRIES);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].entryId).toBe("c1");
  });

  it("respects excludeEntryIds", async () => {
    const matches = await matchText("太郎と花子", ENTRIES, ["c1"]);
    expect(matches.every((m) => m.entryId !== "c1")).toBe(true);
    expect(matches.some((m) => m.entryId === "c2")).toBe(true);
  });

  it("returns empty for text with no matches", async () => {
    const matches = await matchText("誰もいない", ENTRIES);
    expect(matches).toEqual([]);
  });

  it("returns empty for empty text", async () => {
    const matches = await matchText("", ENTRIES);
    expect(matches).toEqual([]);
  });
});

describe("findMentionedEntriesAsync (non-Tauri fallback)", () => {
  it("returns unique entries mentioned in text", async () => {
    const mentioned = await findMentionedEntriesAsync(
      "太郎と花子が会い、太郎は笑った",
      ENTRIES,
    );
    expect(mentioned).toHaveLength(2);
    const ids = mentioned.map((e) => e.id).sort();
    expect(ids).toEqual(["c1", "c2"]);
  });

  it("returns empty for empty text", async () => {
    const result = await findMentionedEntriesAsync("", ENTRIES);
    expect(result).toEqual([]);
  });

  it("returns empty for empty entries", async () => {
    const result = await findMentionedEntriesAsync("太郎が来た", []);
    expect(result).toEqual([]);
  });

  it("handles Latin entries case-insensitively", async () => {
    const mentioned = await findMentionedEntriesAsync(
      "alice went home",
      ENTRIES,
    );
    expect(mentioned).toHaveLength(1);
    expect(mentioned[0].id).toBe("c3");
  });
});

// ---------------------------------------------------------------------------
// Native path: the matcher is named by a key
// ---------------------------------------------------------------------------

describe("native matcher keys", () => {
  /** A stand-in for the native cache: one matcher per distinct entry set. */
  function fakeNative() {
    const sets = new Map<string, { key: string; ids: string[] }>();
    const live = new Set<string>();
    let serial = 0;
    const calls: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      calls.push(command);
      if (command === "codex_rebuild_matcher") {
        const entries = args!.entries as { id: string }[];
        const fingerprint = JSON.stringify(entries);
        let slot = sets.get(fingerprint);
        if (!slot || !live.has(slot.key)) {
          slot = { key: `m${++serial}`, ids: entries.map((e) => e.id) };
          sets.set(fingerprint, slot);
          live.add(slot.key);
        }
        return slot.key;
      }
      const key = args!.matcherKey as string;
      if (!live.has(key)) return null;
      const slot = [...sets.values()].find((s) => s.key === key)!;
      return slot.ids.map((entryId) => ({ entryId, from: 0, to: 1 }));
    });
    return {
      calls,
      /** What opening a workspace does to the native cache. */
      reset: () => live.clear(),
      rebuilds: () => calls.filter((c) => c === "codex_rebuild_matcher").length,
    };
  }

  const entry = (id: string): CodexMatchTarget => ({
    id,
    name: id,
    type: "character",
  });
  const ids = (matches: { entryId: string }[]) => matches.map((m) => m.entryId);

  async function load() {
    vi.resetModules();
    const shell = await import("@/lib/shell");
    vi.mocked(shell.isElectron).mockReturnValue(true);
    return import("./rustMatcher");
  }

  afterEach(async () => {
    const shell = await import("@/lib/shell");
    vi.mocked(shell.isElectron).mockReturnValue(false);
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it("matches each request against its own set, rebuilding each set once", async () => {
    const native = fakeNative();
    const { matchText: match } = await load();
    const all = [entry("a"), entry("hidden")];
    const part = [entry("a")];

    const results = await Promise.all([
      match("t", all),
      match("t", part),
      match("t", all),
      match("t", part),
    ]);

    expect(results.map(ids)).toEqual([
      ["a", "hidden"],
      ["a"],
      ["a", "hidden"],
      ["a"],
    ]);
    expect(native.rebuilds()).toBe(2);
  });

  it("rebuilds and retries after the native side dropped the matcher", async () => {
    const native = fakeNative();
    const { matchText: match } = await load();
    await match("t", [entry("a")]);
    native.reset();

    expect(ids(await match("t", [entry("a")]))).toEqual(["a"]);
    expect(native.rebuilds()).toBe(2);
  });

  it("throws instead of reporting no mentions when no matcher can be had", async () => {
    const calls: string[] = [];
    vi.mocked(invoke).mockImplementation(async (command) => {
      calls.push(command);
      return command === "codex_rebuild_matcher" ? "gone" : null;
    });
    const { findMentionedEntriesAsync: find } = await load();

    await expect(find("t", [entry("a")])).rejects.toThrow("unavailable");
    expect(calls.filter((c) => c === "codex_match_text")).toHaveLength(3);
  });

  it("keeps sets apart even when a name contains separator characters", async () => {
    const native = fakeNative();
    const { matchText: match } = await load();
    const joined = [
      { id: "a", name: "Alice:character:[]:[]|b:Chloe", type: "character" },
    ];
    const two = [
      { id: "a", name: "Alice", type: "character" },
      { id: "b", name: "Chloe", type: "character" },
    ];

    expect(ids(await match("t", joined))).toEqual(["a"]);
    expect(ids(await match("t", two))).toEqual(["a", "b"]);
    expect(native.rebuilds()).toBe(2);
  });

  it("matches without waiting for a Project load that is draining scans", async () => {
    fakeNative();
    const { findMentionedEntriesAsync: find } = await load();
    const gate = await import("@/features/project/projectLoadGate");
    vi.mocked(gate.isProjectLoading).mockReturnValue(true);
    vi.mocked(gate.whenProjectLoadDone).mockReturnValue(
      new Promise<void>(() => undefined),
    );
    try {
      const mentioned = await find("t", [
        { id: "a", name: "Alice", type: "character" },
      ]);
      expect(mentioned.map((entry) => entry.id)).toEqual(["a"]);
    } finally {
      vi.mocked(gate.isProjectLoading).mockReturnValue(false);
      vi.mocked(gate.whenProjectLoadDone).mockResolvedValue(undefined);
    }
  });

  it("does not remember a rebuild that failed", async () => {
    let attempts = 0;
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command !== "codex_rebuild_matcher") return [];
      if (++attempts === 1) throw new Error("boom");
      return "m1";
    });
    const { matchText: match } = await load();

    await expect(match("t", [entry("a")])).rejects.toThrow("boom");
    await expect(match("t", [entry("a")])).resolves.toEqual([]);
    expect(attempts).toBe(2);
  });
});

describe("native matcher receives string-only alias lists", () => {
  it("codex_rebuild_matcher には文字の別名と除外だけが渡る", async () => {
    vi.resetModules();
    const shell = await import("@/lib/shell");
    vi.mocked(shell.isElectron).mockReturnValue(true);
    const rebuilt: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === "codex_rebuild_matcher") {
        rebuilt.push(args!.entries);
        return "k";
      }
      return [];
    });
    const { matchText } = await import("./rustMatcher");
    await matchText("本文", [
      {
        id: "a",
        name: "霞",
        type: "character",
        aliases: '["別名",1,null]',
        excludedAliases: '["除外",2]',
      },
    ]);
    expect(rebuilt).toEqual([
      [
        {
          id: "a",
          name: "霞",
          entryType: "character",
          aliases: ["別名"],
          excludedAliases: ["除外"],
        },
      ],
    ]);
    vi.mocked(shell.isElectron).mockReturnValue(false);
  });
});

describe("native entries with an unreadable exclusion column", () => {
  it.each(["[", "{}"])(
    "除外の列 %s が読めなければ、別名を渡さない",
    async (excluded) => {
      vi.resetModules();
      const shell = await import("@/lib/shell");
      vi.mocked(shell.isElectron).mockReturnValue(true);
      const rebuilt: unknown[] = [];
      vi.mocked(invoke).mockImplementation(async (command, args) => {
        if (command === "codex_rebuild_matcher") {
          rebuilt.push(args!.entries);
          return "k";
        }
        return [];
      });
      const { matchText } = await import("./rustMatcher");
      await matchText("本文", [
        {
          id: "a",
          name: "霞",
          type: "character",
          aliases: '["別名"]',
          excludedAliases: excluded,
        },
      ]);
      expect(rebuilt).toEqual([
        [
          {
            id: "a",
            name: "霞",
            entryType: "character",
            aliases: [],
            excludedAliases: [],
          },
        ],
      ]);
      vi.mocked(shell.isElectron).mockReturnValue(false);
    },
  );
});
