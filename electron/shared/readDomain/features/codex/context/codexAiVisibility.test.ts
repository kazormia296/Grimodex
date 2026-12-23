// MP-4b PR-8a: the pure decision of which Codex entries the AI may see.
// Relative imports only (the electron vitest config has no `@` alias).
import { describe, expect, it } from "vitest";

import type { CodexEntryPhase } from "../../../db/schema.js";
import type { TreeNodeData } from "../../tree/types.js";
import {
  closeResolvedCodexForUnresolvableScene,
  decideCodexAiVisibility,
  isEntryClosedByOrphanedHidingPhase,
  isPhaseAnchorOrphaned,
  listEntryIdsClosedForAi,
  listEntryIdsClosedWhenSceneUnresolvable,
  listEntryIdsWithOrphanedHiddenPhase,
  listOrphanedHidingPhases,
  type CodexResolutionState,
} from "./codexAiVisibility.js";
import { resolveApplicablePhases } from "./resolveApplicablePhases.js";
import { buildSceneTimeIndex, type TemporalAnchor } from "./sceneTimeIndex.js";

const NOW = "2026-01-01T00:00:00.000Z";

const scene = (
  id: string,
  sortOrder: string,
  storyTimeOrder: string | null = null,
): TreeNodeData => ({
  id,
  projectId: "p",
  parentId: null,
  nodeType: "scene",
  title: id,
  synopsis: null,
  intent: null,
  sortOrder,
  status: null,
  storyTimeOrder,
  storyTimeLabel: null,
  povCharacterId: null,
  locationId: null,
  charCount: 0,
  archivedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
});

/** Reading order s1 < s2 < s3. Story time: s3 (a2) is before s2 (a3). */
const FULL_STORY = [
  scene("s1", "a0", "a1"),
  scene("s2", "a1", "a3"),
  scene("s3", "a2", "a2"),
];
const NO_STORY = [scene("s1", "a0"), scene("s2", "a1"), scene("s3", "a2")];

const phase = (
  id: string,
  entryId: string,
  anchorNodeId: string | null,
  over: Partial<CodexEntryPhase> = {},
): CodexEntryPhase => ({
  id,
  entryId,
  anchorNodeId,
  label: id,
  summaryOverride: null,
  contentOverride: null,
  contextModeOverride: null,
  createdAt: NOW,
  updatedAt: NOW,
  version: 0,
  ...over,
});

const entry = (id: string, contextMode: string) => ({
  id,
  summary: `${id} summary`,
  content: `${id} content`,
  contextMode,
});

const PUBLIC = entry("pub", "mentioned");
const HIDDEN = entry("hid", "hidden");
const UNKNOWN = entry("odd", "not-a-mode");

const resolved = (
  mode: "reading" | "story" | "auto",
): CodexResolutionState => ({ kind: "resolved", mode });

const decide = (over: {
  entries?: Array<ReturnType<typeof entry>>;
  phases?: CodexEntryPhase[];
  sceneId?: string | null | undefined;
  nodes?: TreeNodeData[];
  resolutionMode?: CodexResolutionState;
}) =>
  decideCodexAiVisibility({
    entries: over.entries ?? [PUBLIC, HIDDEN, UNKNOWN],
    phases: over.phases ?? [],
    sceneId: "sceneId" in over ? over.sceneId : "s1",
    sceneTimeIndex: buildSceneTimeIndex(over.nodes ?? NO_STORY),
    resolutionMode: over.resolutionMode ?? resolved("reading"),
  });

describe("decideCodexAiVisibility", () => {
  it("hides hidden entries and unknown modes, and gives the others their own text unchanged", () => {
    const r = decide({});
    expect([...r.hidden]).toEqual(["hid", "odd"]);
    expect([...r.texts.entries()]).toEqual([
      [
        "pub",
        {
          summary: "pub summary",
          content: "pub content",
          released: false,
          mode: "mentioned",
        },
      ],
    ]);
    expect(r.released).toEqual([]);
  });

  it("releases a hidden entry that a phase turns visible at the current scene, with the text after the phase", () => {
    const phases = [
      phase("ph", "hid", "s2", {
        contextModeOverride: "mentioned",
        summaryOverride: "after summary",
        contentOverride: "after content",
      }),
    ];
    const before = decide({ entries: [HIDDEN], phases, sceneId: "s1" });
    expect([...before.hidden]).toEqual(["hid"]);
    expect(before.released).toEqual([]);

    const at = decide({ entries: [HIDDEN], phases, sceneId: "s2" });
    expect([...at.hidden]).toEqual([]);
    expect(at.texts.get("hid")).toEqual({
      summary: "after summary",
      content: "after content",
      released: true,
      contentFromPhase: true,
      mode: "mentioned",
    });
    expect(at.released).toHaveLength(1);
    expect(at.released[0]!.id).toBe("hid");
  });

  it("keeps the entry objects it was given in `released` (identity)", () => {
    const hid = entry("hid", "hidden");
    const r = decideCodexAiVisibility({
      entries: [hid],
      phases: [phase("ph", "hid", "s1", { contextModeOverride: "mentioned" })],
      sceneId: "s1",
      sceneTimeIndex: buildSceneTimeIndex(NO_STORY),
      resolutionMode: resolved("reading"),
    });
    expect(r.released[0]).toBe(hid);
  });

  it("keeps a public entry visible before, at, and after a hidden Phase (N1)", () => {
    const phases = [
      phase("ph", "pub", "s2", { contextModeOverride: "hidden" }),
    ];
    expect([
      ...decide({ entries: [PUBLIC], phases, sceneId: "s1" }).hidden,
    ]).toEqual([]);
    expect([
      ...decide({ entries: [PUBLIC], phases, sceneId: "s2" }).hidden,
    ]).toEqual([]);
    expect([
      ...decide({ entries: [PUBLIC], phases, sceneId: "s3" }).hidden,
    ]).toEqual([]);
  });

  it("a visible entry whose phase changes the text but not the mode is not released (the base text stays)", () => {
    const phases = [
      phase("ph", "pub", "s1", {
        summaryOverride: "phase summary",
        contentOverride: "phase content",
        contextModeOverride: "suppress",
      }),
    ];
    const r = decide({ entries: [PUBLIC], phases, sceneId: "s2" });
    expect(r.texts.get("pub")).toEqual({
      summary: "pub summary",
      content: "pub content",
      released: false,
      mode: "suppress",
    });
  });

  it("a phase that turns a hidden entry to an unknown mode keeps it hidden", () => {
    const phases = [phase("ph", "hid", "s1", { contextModeOverride: "weird" })];
    expect([...decide({ entries: [HIDDEN], phases }).hidden]).toEqual(["hid"]);
  });

  describe("unresolved", () => {
    it("hides every entry it is given, whatever its own mode and its phases, and releases nothing", () => {
      const phases = [
        phase("ph", "hid", "s1", { contextModeOverride: "mentioned" }),
      ];
      for (const resolutionMode of [
        { kind: "unresolved" } as const,
        // A `ReadInputMode` carries a reason; it is not read.
        { kind: "unresolved", reason: "project-missing" } as const,
        { kind: "unresolved", reason: "mode-unknown" } as const,
      ]) {
        const r = decide({
          entries: [PUBLIC, HIDDEN, UNKNOWN],
          phases,
          sceneId: "s1",
          resolutionMode,
        });
        expect([...r.hidden]).toEqual(["pub", "hid", "odd"]);
        expect(r.texts.size).toBe(0);
        expect(r.released).toEqual([]);
      }
    });

    it("is not the base anchor: a public entry stays hidden even where no phase applies", () => {
      const r = decide({
        entries: [PUBLIC],
        sceneId: null,
        resolutionMode: { kind: "unresolved" },
      });
      expect([...r.hidden]).toEqual(["pub"]);
      expect(r.texts.size).toBe(0);
    });
  });

  describe("the anchor", () => {
    const phases = [
      phase("ph-hide", "pub", "s2", { contextModeOverride: "hidden" }),
      phase("ph-rel", "hid", "s2", { contextModeOverride: "mentioned" }),
    ];

    it("no scene uses the base anchor and only the hidden base stays closed (N4)", () => {
      for (const sceneId of [null, undefined, "", "   "]) {
        const r = decide({ entries: [PUBLIC, HIDDEN], phases, sceneId });
        expect([...r.hidden], String(sceneId)).toEqual(["hid"]);
        expect([...r.texts.keys()], String(sceneId)).toEqual(["pub"]);
        expect(r.released, String(sceneId)).toEqual([]);
        expect(r.anchor, String(sceneId)).toEqual({ kind: "base" });
      }
    });

    it("a scene that is not in the reading order: the anchor is still that scene, and no phase applies", () => {
      const r = decide({
        entries: [PUBLIC, HIDDEN],
        phases,
        sceneId: "archived-or-missing",
      });
      expect(r.anchor).toEqual({
        kind: "scene",
        sceneId: "archived-or-missing",
      });
      // `hid` stays hidden: it is hidden at base and its phase (which would release it) does not apply.
      expect(r.hidden.has("hid")).toBe(true);
      // N4: a hidden Phase leaves the public base visible.
      expect(r.texts.get("pub")?.summary).toBe(PUBLIC.summary);
      expect(r.released).toEqual([]);
    });

    it("the scene id is trimmed", () => {
      const r = decide({ entries: [PUBLIC, HIDDEN], phases, sceneId: "  s2 " });
      // N1: the hidden Phase is skipped at the trimmed scene.
      expect(r.hidden.size).toBe(0);
      expect(r.released).toEqual([HIDDEN]);
      expect(r.anchor).toEqual({ kind: "scene", sceneId: "s2" });
    });
  });

  describe("the resolution mode", () => {
    // The unknown override (N3) is after s2 in reading order and before it in story time.
    const phases = [
      phase("ph", "pub", "s3", { contextModeOverride: "not-a-mode" }),
    ];
    const at = (mode: "reading" | "story" | "auto", nodes: TreeNodeData[]) => [
      ...decide({
        entries: [PUBLIC],
        phases,
        sceneId: "s2",
        nodes,
        resolutionMode: resolved(mode),
      }).hidden,
    ];

    it("reading orders by the reading order only", () => {
      expect(at("reading", FULL_STORY)).toEqual([]);
    });

    it("story and auto (every scene scheduled) order by story time", () => {
      expect(at("story", FULL_STORY)).toEqual(["pub"]);
      expect(at("auto", FULL_STORY)).toEqual(["pub"]);
    });

    it("auto falls back to the reading order when a scene has no story time of its own", () => {
      const partial = [
        scene("s1", "a0", "a1"),
        scene("s2", "a1", "a3"),
        scene("s3", "a2", "a2"),
        scene("s4", "a3"),
      ];
      expect(at("auto", partial)).toEqual([]);
      expect(at("story", partial)).toEqual(["pub"]);
    });
  });

  // DR-MP4-41 (a): a scene id is given but the reading order does not have it, so no
  // Phase applies. An entry with an unknown Phase override is closed (N4).
  describe("a scene that cannot be resolved (DR-MP4-41)", () => {
    const MISSING = "archived-or-missing";
    const hideLater = phase("ph-hide", "pub", "s2", {
      contextModeOverride: "hidden",
    });

    it("returns the public base when the only Phase is hidden (N4)", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [hideLater],
        sceneId: MISSING,
      });
      expect(r.hidden.size).toBe(0);
      expect(r.texts.get("pub")?.summary).toBe(PUBLIC.summary);
      expect(r.released).toEqual([]);
    });

    it("keeps the entry visible with a hidden Phase among other known overrides (N4)", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [
          phase("ph-a", "pub", "s1", { contextModeOverride: "always" }),
          phase("ph-b", "pub", "s2", { contextModeOverride: "hidden" }),
          phase("ph-c", "pub", "s3", { contextModeOverride: null }),
        ],
        sceneId: MISSING,
      });
      expect(r.hidden.size).toBe(0);
      expect(r.texts.get("pub")?.mode).toBe(PUBLIC.contextMode);
    });

    it("hides it when the phase turns the mode to an unknown value (an unknown mode is hidden)", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [
          phase("ph", "pub", "s2", { contextModeOverride: "not-a-mode" }),
        ],
        sceneId: MISSING,
      });
      expect([...r.hidden]).toEqual(["pub"]);
    });

    it("keeps a hidden entry hidden when a phase would make it public", () => {
      const r = decide({
        entries: [HIDDEN],
        phases: [
          phase("ph", "hid", "s1", { contextModeOverride: "mentioned" }),
        ],
        sceneId: MISSING,
      });
      expect([...r.hidden]).toEqual(["hid"]);
      expect(r.released).toEqual([]);
    });

    it("leaves an entry with no phase as it was (public stays public)", () => {
      const r = decide({
        entries: [PUBLIC, HIDDEN, UNKNOWN],
        sceneId: MISSING,
      });
      expect([...r.hidden]).toEqual(["hid", "odd"]);
      expect([...r.texts.keys()]).toEqual(["pub"]);
    });

    it("leaves an entry whose phases hide nothing as it was (only text, or a visible mode, or null)", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [
          phase("ph-t", "pub", "s1", { summaryOverride: "new summary" }),
          phase("ph-m", "pub", "s2", { contextModeOverride: "suppress" }),
          phase("ph-n", "pub", "s3", { contextModeOverride: "always" }),
        ],
        sceneId: MISSING,
      });
      expect([...r.hidden]).toEqual([]);
      // The base text and mode stay: no phase applied.
      expect(r.texts.get("pub")).toEqual({
        summary: "pub summary",
        content: "pub content",
        released: false,
        mode: "mentioned",
      });
    });

    it("only closes the entry with an unknown override (N4)", () => {
      const other = entry("other", "always");
      const unknown = entry("unknown-phase", "mentioned");
      const r = decide({
        entries: [PUBLIC, other, unknown],
        phases: [
          hideLater,
          phase("ph-unknown", unknown.id, "s2", {
            contextModeOverride: "not-a-mode",
          }),
        ],
        sceneId: MISSING,
      });
      expect([...r.hidden]).toEqual([unknown.id]);
      expect([...r.texts.keys()]).toEqual(["pub", "other"]);
    });

    it("closes unknown overrides for a missing scene in every resolution mode (N4)", () => {
      for (const mode of ["reading", "story", "auto"] as const) {
        const r = decide({
          entries: [PUBLIC],
          phases: [{ ...hideLater, contextModeOverride: "not-a-mode" }],
          sceneId: MISSING,
          nodes: FULL_STORY,
          resolutionMode: resolved(mode),
        });
        expect([...r.hidden], mode).toEqual(["pub"]);
      }
    });

    it("trims the scene id before testing the unknown-override rule (N4)", () => {
      const unknown = { ...hideLater, contextModeOverride: "not-a-mode" };
      const inIndex = decide({
        entries: [PUBLIC],
        phases: [unknown],
        sceneId: "  s1  ",
      });
      expect([...inIndex.hidden]).toEqual([]);
      const missing = decide({
        entries: [PUBLIC],
        phases: [unknown],
        sceneId: "  nope  ",
      });
      expect([...missing.hidden]).toEqual(["pub"]);
    });

    it("keeps the entry visible even if the hidden Phase anchor is deleted (N4 and N5)", () => {
      const dangling = phase("ph-dangling", "pub", "deleted-scene", {
        contextModeOverride: "hidden",
      });
      for (const sceneId of [MISSING, null, "s1"]) {
        const r = decide({ entries: [PUBLIC], phases: [dangling], sceneId });
        expect(r.hidden.size, String(sceneId)).toBe(0);
        expect(r.texts.get("pub")?.summary).toBe(PUBLIC.summary);
      }
    });

    it("at scenes in the index, a hidden Phase is skipped and a public Phase can release (N1)", () => {
      const before = decide({
        entries: [PUBLIC],
        phases: [hideLater],
        sceneId: "s1",
      });
      expect([...before.hidden]).toEqual([]);
      const after = decide({
        entries: [PUBLIC],
        phases: [hideLater],
        sceneId: "s2",
      });
      expect(after.hidden.size).toBe(0);
      const released = decide({
        entries: [HIDDEN],
        phases: [
          phase("ph", "hid", "s2", { contextModeOverride: "mentioned" }),
        ],
        sceneId: "s3",
      });
      expect([...released.hidden]).toEqual([]);
      expect(released.released).toEqual([HIDDEN]);
    });

    it("an empty reading order with a scene id closes an unknown override (N4)", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [{ ...hideLater, contextModeOverride: "not-a-mode" }],
        sceneId: "s2",
        nodes: [],
      });
      expect([...r.hidden]).toEqual(["pub"]);
    });

    it("with an unresolved resolution mode every entry is hidden, as before", () => {
      const r = decide({
        entries: [PUBLIC],
        sceneId: MISSING,
        resolutionMode: { kind: "unresolved" },
      });
      expect([...r.hidden]).toEqual(["pub"]);
    });
  });

  // DR-MP4-41 Q1 (2026-11-23): "no scene" cannot be resolved either, so the same rule
  // applies. The anchor stays base; only the visibility decision changes.
  describe("no scene (null, undefined, empty, only spaces; DR-MP4-41 Q1)", () => {
    const NO_SCENE = [null, undefined, "", "   "];
    const hidePhase = (entryId: string) =>
      phase(`ph-hide-${entryId}`, entryId, "s2", {
        contextModeOverride: "hidden",
      });

    it("keeps public bases with hidden Phases visible and closes hidden or unknown bases (N4)", () => {
      const entries = [
        entry("pub-phase-hide", "mentioned"), // base public x phase hidden -> public (N4)
        entry("hid-phase-hide", "hidden"), // base hidden x phase hidden -> hidden (as before)
        entry("hid-phase-pub", "hidden"), // base hidden x phase public -> hidden (as before)
        entry("pub-no-phase", "mentioned"), // no phase -> public (as before)
        entry("pub-phase-pub", "mentioned"), // phases that hide nothing -> public (as before)
        entry("odd-phase-pub", "not-a-mode"), // unknown mode -> hidden (as before)
      ];
      const phases = [
        hidePhase("pub-phase-hide"),
        hidePhase("hid-phase-hide"),
        phase("ph-rel", "hid-phase-pub", "s2", {
          contextModeOverride: "mentioned",
        }),
        phase("ph-text", "pub-phase-pub", "s2", {
          contentOverride: "later text",
        }),
        phase("ph-suppress", "pub-phase-pub", "s3", {
          contextModeOverride: "suppress",
        }),
      ];
      for (const sceneId of NO_SCENE) {
        const r = decide({ entries, phases, sceneId });
        expect([...r.hidden].sort(), String(sceneId)).toEqual([
          "hid-phase-hide",
          "hid-phase-pub",
          "odd-phase-pub",
        ]);
        expect([...r.texts.keys()].sort(), String(sceneId)).toEqual([
          "pub-no-phase",
          "pub-phase-hide",
          "pub-phase-pub",
        ]);
        expect(r.released, String(sceneId)).toEqual([]);
        expect(r.anchor, String(sceneId)).toEqual({ kind: "base" });
      }
    });

    it("gives the entries that stay public their own base text", () => {
      const r = decide({
        entries: [PUBLIC],
        phases: [
          phase("ph-text", "pub", "s2", { contentOverride: "later text" }),
        ],
        sceneId: null,
      });
      expect(r.texts.get("pub")).toMatchObject({
        content: "pub content",
        released: false,
        mode: "mentioned",
      });
    });

    it("keeps a public base with a hidden Phase in every mode and for an empty index (N4)", () => {
      for (const mode of ["reading", "story", "auto"] as const) {
        for (const nodes of [FULL_STORY, NO_STORY, []]) {
          const r = decide({
            entries: [PUBLIC],
            phases: [hidePhase("pub")],
            sceneId: "  ",
            nodes,
            resolutionMode: resolved(mode),
          });
          expect(r.hidden.size, mode).toBe(0);
        }
      }
    });

    it("with an unresolved resolution mode every entry is hidden, as before", () => {
      const r = decide({
        entries: [PUBLIC],
        sceneId: null,
        resolutionMode: { kind: "unresolved" },
      });
      expect([...r.hidden]).toEqual(["pub"]);
    });

    it("an entry with no phase at all is unchanged (the whole call is not hidden)", () => {
      const r = decide({ entries: [PUBLIC, HIDDEN, UNKNOWN], sceneId: null });
      expect([...r.hidden].sort()).toEqual(["hid", "odd"]);
      expect([...r.texts.keys()]).toEqual(["pub"]);
    });
  });

  it("a later hidden Phase preserves the release from an earlier public Phase (N1)", () => {
    const phases = [
      phase("ph-2", "hid", "s2", { contextModeOverride: "hidden" }),
      phase("ph-1", "hid", "s1", { contextModeOverride: "mentioned" }),
    ];
    expect([
      ...decide({ entries: [HIDDEN], phases, sceneId: "s1" }).hidden,
    ]).toEqual([]);
    expect([
      ...decide({ entries: [HIDDEN], phases, sceneId: "s2" }).hidden,
    ]).toEqual([]);
  });

  it("breaks same-scene and same-time ties by id with an unknown override (N3)", () => {
    // The same created_at and the same anchor: ordered by id with localeCompare (K-4).
    const phases = [
      phase("ph-b", "hid", "s1", { contextModeOverride: "not-a-mode" }),
      phase("ph-a", "hid", "s1", { contextModeOverride: "mentioned" }),
    ];
    expect([
      ...decide({ entries: [HIDDEN], phases, sceneId: "s1" }).hidden,
    ]).toEqual(["hid"]);
    const reversed = [
      phase("ph-b", "hid", "s1", { contextModeOverride: "mentioned" }),
      phase("ph-a", "hid", "s1", { contextModeOverride: "not-a-mode" }),
    ];
    expect([
      ...decide({ entries: [HIDDEN], phases: reversed, sceneId: "s1" }).hidden,
    ]).toEqual([]);
  });

  it("does not change its input and returns fresh collections", () => {
    const entries = [PUBLIC, HIDDEN];
    const phases = [
      phase("ph", "pub", "s1", { contextModeOverride: "hidden" }),
    ];
    const before = JSON.stringify({ entries, phases });
    const a = decide({ entries, phases });
    const b = decide({ entries, phases });
    expect(JSON.stringify({ entries, phases })).toBe(before);
    expect(a.hidden).not.toBe(b.hidden);
    expect(a.texts).not.toBe(b.texts);
  });

  it("no entries is nothing hidden and nothing visible", () => {
    const r = decide({ entries: [] });
    expect(r.hidden.size).toBe(0);
    expect(r.texts.size).toBe(0);
  });
});

describe("listEntryIdsClosedWhenSceneUnresolvable (the rule chat's context shares with the agent tool)", () => {
  const index = buildSceneTimeIndex(NO_STORY);
  const phasesByEntry = (rows: CodexEntryPhase[]) => {
    const map = new Map<string, CodexEntryPhase[]>();
    for (const row of rows) {
      map.set(row.entryId, [...(map.get(row.entryId) ?? []), row]);
    }
    return map;
  };
  const KINDS: CodexEntryPhase[] = [
    phase("p-hide", "hide", "s2", { contextModeOverride: "hidden" }),
    phase("p-odd", "odd-mode", "s2", { contextModeOverride: "not-a-mode" }),
    phase("p-pub", "pub-phase", "s2", { contextModeOverride: "mentioned" }),
    phase("p-suppress", "suppress", "s2", { contextModeOverride: "suppress" }),
    phase("p-always", "always", "s2", { contextModeOverride: "always" }),
    phase("p-text", "text-only", "s2", { summaryOverride: "text" }),
    phase("p-dangle", "dangling", "gone", { contextModeOverride: "hidden" }),
    phase("p-null", "null-anchor", null, { contextModeOverride: "hidden" }),
    phase("p-a", "multi", "s1", { contextModeOverride: "mentioned" }),
    phase("p-b", "multi", "s3", { contextModeOverride: "hidden" }),
  ];
  // N4: only an unknown override closes the entry at an unresolvable scene.
  const CLOSED = ["odd-mode"];
  const closed = (anchor: TemporalAnchor, rows = KINDS) =>
    [
      ...listEntryIdsClosedWhenSceneUnresolvable({
        anchor,
        sceneTimeIndex: index,
        phasesByEntry: phasesByEntry(rows),
      }),
    ].sort();

  it("names only entries with an unknown override when the anchor is base (N4)", () => {
    expect(closed({ kind: "base" })).toEqual([...CLOSED].sort());
  });

  it("names the same when the scene is not in the reading order (a note, a deleted id, a padded id)", () => {
    for (const sceneId of ["n-note", "no-such-scene", " s1 ", ""]) {
      expect(closed({ kind: "scene", sceneId }), sceneId).toEqual(
        [...CLOSED].sort(),
      );
    }
  });

  it("names nothing while the scene is in the reading order", () => {
    expect(closed({ kind: "scene", sceneId: "s1" })).toEqual([]);
    expect(closed({ kind: "scene", sceneId: "s3" })).toEqual([]);
  });

  it("names nothing for latest and for a Phase preview (they do not depend on a current scene)", () => {
    expect(closed({ kind: "latest" })).toEqual([]);
    expect(closed({ kind: "phase", phaseId: "p-hide" })).toEqual([]);
  });

  it("names every entry of an empty reading order the same way (the index was just reset)", () => {
    const empty = buildSceneTimeIndex([]);
    const ids = listEntryIdsClosedWhenSceneUnresolvable({
      anchor: { kind: "scene", sceneId: "s1" },
      sceneTimeIndex: empty,
      phasesByEntry: phasesByEntry(KINDS),
    });
    expect([...ids].sort()).toEqual([...CLOSED].sort());
  });

  it("leaves known overrides and text-only Phases out of the closure set (N4)", () => {
    const names = closed({ kind: "base" });
    for (const id of ["pub-phase", "suppress", "always", "text-only", "hide"]) {
      expect(names).not.toContain(id);
    }
  });

  it("is the DR-MP4-41 half of the rule decideCodexAiVisibility applies: when the scene cannot be resolved, for a base-public entry its hidden set is the named set", () => {
    const entries = [
      ...new Set(KINDS.map((row) => row.entryId)),
      "no-phase",
    ].map((id) => entry(id, "mentioned"));
    // A scene the reading order has ("s1", and " s1 ", which decide trims) is left out here: since
    // DR-MP4-46 decide also hides the entries with a hiding Phase that lost its anchor there, which
    // this half does not name. The whole rule is compared with listEntryIdsClosedForAi below.
    for (const sceneId of [null, "", "n-note"]) {
      const decision = decideCodexAiVisibility({
        entries,
        phases: KINDS,
        sceneId,
        sceneTimeIndex: index,
        resolutionMode: resolved("reading"),
      });
      const named = listEntryIdsClosedWhenSceneUnresolvable({
        anchor: decision.anchor,
        sceneTimeIndex: index,
        phasesByEntry: phasesByEntry(KINDS),
      });
      expect([...decision.hidden].sort(), String(sceneId)).toEqual(
        [...named].sort(),
      );
    }
  });
});

describe("closeResolvedCodexForUnresolvableScene", () => {
  const resolvedState = (id: string, contextMode: string) => ({
    id,
    summary: `${id} summary`,
    content: `${id} content`,
    contextMode,
    detailValues: new Map([["d", `${id} detail`]]),
  });

  it("replaces only the mode of the named entries and leaves their text, details and the other entries as they are", () => {
    const input = new Map([
      ["a", resolvedState("a", "mentioned")],
      ["b", resolvedState("b", "always")],
      ["c", resolvedState("c", "suppress")],
    ]);
    const out = closeResolvedCodexForUnresolvableScene(
      input,
      new Set(["a", "c"]),
    );
    expect(out.get("a")).toEqual({ ...input.get("a"), contextMode: "hidden" });
    expect(out.get("c")).toEqual({ ...input.get("c"), contextMode: "hidden" });
    expect(out.get("b")).toBe(input.get("b"));
    expect([...out.keys()]).toEqual(["a", "b", "c"]);
  });

  it("returns a copy and does not change the input", () => {
    const input = new Map([["a", resolvedState("a", "mentioned")]]);
    const out = closeResolvedCodexForUnresolvableScene(input, new Set(["a"]));
    expect(out).not.toBe(input);
    expect(input.get("a")?.contextMode).toBe("mentioned");
  });

  it("ignores a named id the map does not have, and changes nothing for an empty set", () => {
    const input = new Map([["a", resolvedState("a", "mentioned")]]);
    expect(
      closeResolvedCodexForUnresolvableScene(input, new Set(["x"])).get("a"),
    ).toBe(input.get("a"));
    expect(
      closeResolvedCodexForUnresolvableScene(input, new Set()).get("a"),
    ).toBe(input.get("a"));
  });
});

// DR-MP4-46: a Phase that hides an entry but whose anchor scene the resolver cannot place
// (null, deleted, archived, under an archived folder) is skipped by `resolveApplicablePhases`
// for every anchor, so base alone would be read as public. The AI visibility closes such an
// entry (fail closed, over-hiding on purpose: where the Phase would have applied cannot be told).
// Before DR-MP4-46 the first test below expected the entry to stay public (the known hole).
describe("a Phase that lost its anchor (DR-MP4-46 / N5)", () => {
  const folderArchived = {
    ...scene("f-arch", "a8"),
    nodeType: "folder" as const,
    archivedAt: NOW,
  };
  const NODES: TreeNodeData[] = [
    ...FULL_STORY,
    { ...scene("s-arch", "a9", "a9"), archivedAt: NOW },
    folderArchived,
    { ...scene("s-under", "a0", "a0"), parentId: "f-arch" },
    { ...scene("n-note", "a7"), nodeType: "note" as const },
  ];
  const index = buildSceneTimeIndex(NODES);
  const hide = { contextModeOverride: "hidden" } as const;
  const unknown = { contextModeOverride: "not-a-mode" } as const;
  const ORPHANS: Array<[string, CodexEntryPhase]> = [
    ["anchor is null", phase("ph-null", "pub", null, hide)],
    ["anchor scene is deleted", phase("ph-gone", "pub", "deleted-scene", hide)],
    ["anchor scene is archived", phase("ph-arch", "pub", "s-arch", hide)],
    [
      "anchor scene is under an archived folder",
      phase("ph-under", "pub", "s-under", hide),
    ],
    ["anchor is a note", phase("ph-note", "pub", "n-note", hide)],
    ["an unknown mode", phase("ph-odd", "pub", null, unknown)],
  ];
  const MODES = ["reading", "story", "auto"] as const;
  const byEntry = (rows: CodexEntryPhase[]) => {
    const map = new Map<string, CodexEntryPhase[]>();
    for (const row of rows) {
      map.set(row.entryId, [...(map.get(row.entryId) ?? []), row]);
    }
    return map;
  };

  it.each(ORPHANS)(
    "%s: only unknown overrides close the entry, at every readable scene and in every mode (N5)",
    (_label, orphan) => {
      const closed = orphan.contextModeOverride === unknown.contextModeOverride;
      for (const mode of MODES) {
        for (const sceneId of ["s1", "s2", "s3"]) {
          const r = decide({
            entries: [PUBLIC],
            phases: [orphan],
            sceneId,
            nodes: NODES,
            resolutionMode: resolved(mode),
          });
          expect([...r.hidden], `${mode} ${sceneId}`).toEqual(
            closed ? ["pub"] : [],
          );
          expect(r.texts.size, `${mode} ${sceneId}`).toBe(closed ? 0 : 1);
          expect(r.released, `${mode} ${sceneId}`).toEqual([]);
        }
      }
    },
  );

  it("keeps a public entry visible with an orphaned hidden Phase and a placeable public Phase (N5)", () => {
    const r = decide({
      entries: [PUBLIC],
      phases: [
        phase("ph-gone", "pub", "deleted-scene", hide),
        phase("ph-ok", "pub", "s2", { contextModeOverride: "always" }),
      ],
      sceneId: "s3",
      nodes: NODES,
    });
    expect(r.hidden.size).toBe(0);
    expect(r.texts.get("pub")?.mode).toBe("always");
  });

  it("does not close an entry whose hiding Phases all have a placeable anchor (the resolver applies them), nor one whose orphaned Phase does not hide", () => {
    const placeable = decide({
      entries: [PUBLIC],
      phases: [phase("ph-s2", "pub", "s2", hide)],
      sceneId: "s1",
      nodes: NODES,
    });
    expect([...placeable.hidden]).toEqual([]);
    expect(placeable.texts.get("pub")).toBeDefined();
    for (const contextModeOverride of [
      "suppress",
      "mentioned",
      "always",
      null,
    ]) {
      const r = decide({
        entries: [PUBLIC],
        phases: [
          phase("ph-o", "pub", null, { contextModeOverride }),
          phase("ph-d", "pub", "deleted-scene", {
            contextModeOverride,
            summaryOverride: "text only",
          }),
        ],
        sceneId: "s1",
        nodes: NODES,
      });
      expect([...r.hidden], String(contextModeOverride)).toEqual([]);
    }
  });

  it("releases a base-hidden entry despite an orphaned hidden Phase (N5)", () => {
    const r = decide({
      entries: [HIDDEN],
      phases: [
        phase("ph-gone", "hid", null, hide),
        phase("ph-rel", "hid", "s1", { contextModeOverride: "mentioned" }),
      ],
      sceneId: "s2",
      nodes: NODES,
    });
    expect(r.hidden.size).toBe(0);
    expect(r.released).toEqual([HIDDEN]);
    expect(r.texts.get("hid")?.mode).toBe("mentioned");
  });

  it("an empty reading order skips a hidden Phase without closing the public base (N5)", () => {
    const r = decide({
      entries: [PUBLIC],
      phases: [phase("ph-gone", "pub", "s2", hide)],
      sceneId: "s1",
      nodes: [],
    });
    expect(r.hidden.size).toBe(0);
    expect(r.texts.get("pub")?.mode).toBe(PUBLIC.contextMode);
  });

  it("an unresolved resolution state hides everything, as before", () => {
    const r = decide({
      entries: [PUBLIC],
      phases: [phase("ph-gone", "pub", null, hide)],
      resolutionMode: { kind: "unresolved" },
    });
    expect([...r.hidden]).toEqual(["pub"]);
  });

  describe("isPhaseAnchorOrphaned", () => {
    it("is true for a null anchor and for an id the reading order does not have, false for a placeable one", () => {
      const at = (anchorNodeId: string | null) =>
        isPhaseAnchorOrphaned({ anchorNodeId }, index);
      expect(at(null)).toBe(true);
      for (const id of [
        "deleted-scene",
        "s-arch",
        "s-under",
        "f-arch",
        "n-note",
        "",
      ]) {
        expect(at(id), id).toBe(true);
      }
      for (const id of ["s1", "s2", "s3"]) expect(at(id), id).toBe(false);
    });

    it("is the resolver's skip condition: it picks exactly the Phases resolveApplicablePhases puts in skippedPhaseIds, for every index, mode and anchor", () => {
      const phases = [
        ...ORPHANS.map(([, p]) => p),
        phase("ph-gone-2", "pub", "", hide),
        phase("ph-s1", "pub", "s1", hide),
        phase("ph-s2", "pub", "s2", { contextModeOverride: "mentioned" }),
        phase("ph-s3", "pub", "s3", { summaryOverride: "text" }),
      ];
      const indexes = [
        buildSceneTimeIndex(NODES),
        buildSceneTimeIndex(NO_STORY),
        buildSceneTimeIndex(FULL_STORY),
        buildSceneTimeIndex([]),
      ];
      const anchors: TemporalAnchor[] = [
        { kind: "base" },
        { kind: "latest" },
        { kind: "scene", sceneId: "s1" },
        { kind: "scene", sceneId: "s3" },
        { kind: "scene", sceneId: "no-such-scene" },
        { kind: "phase", phaseId: "ph-s1" },
        { kind: "phase", phaseId: "ph-null" },
        { kind: "phase", phaseId: "no-such-phase" },
      ];
      for (const [i, sceneIndex] of indexes.entries()) {
        const picked = phases
          .filter((p) => isPhaseAnchorOrphaned(p, sceneIndex))
          .map((p) => p.id)
          .sort();
        for (const mode of MODES) {
          for (const anchor of anchors) {
            const out = resolveApplicablePhases({
              phases,
              index: sceneIndex,
              mode,
              anchor,
            });
            expect(
              [...out.skippedPhaseIds].sort(),
              `index ${i} ${mode} ${anchor.kind}`,
            ).toEqual(picked);
          }
        }
      }
    });
  });

  describe("unknown-override closure", () => {
    it("an unknown override in skippedPhaseIds closes the entry (N5)", () => {
      const phases = [
        ...ORPHANS.map(([, p]) => p).map((p, i) => ({
          ...p,
          id: `${p.id}-${i}`,
          entryId: `e-${i}`,
        })),
        phase("ph-ok-1", "e-ok-1", "s1", hide),
        phase("ph-ok-2", "e-ok-2", "s3", hide),
        phase("ph-ok-3", "e-ok-3", "s2", { contextModeOverride: "suppress" }),
      ];
      const entries = [...new Set(phases.map((p) => p.entryId))].map((id) =>
        entry(id, "mentioned"),
      );
      for (const mode of MODES) {
        for (const sceneId of ["s1", "s2", "s3"]) {
          const decision = decideCodexAiVisibility({
            entries,
            phases,
            sceneId,
            sceneTimeIndex: index,
            resolutionMode: resolved(mode),
          });
          const skipped = new Set(
            resolveApplicablePhases({
              phases,
              index,
              mode,
              anchor: { kind: "scene", sceneId },
            }).skippedPhaseIds,
          );
          for (const p of phases) {
            if (decision.hidden.has(p.entryId)) continue;
            const unknownOverride =
              p.contextModeOverride !== null &&
              p.contextModeOverride !== "hidden" &&
              p.contextModeOverride !== "mentioned" &&
              p.contextModeOverride !== "always" &&
              p.contextModeOverride !== "suppress";
            expect(
              unknownOverride && skipped.has(p.id),
              `${mode} ${sceneId} ${p.id}`,
            ).toBe(false);
          }
        }
      }
    });
  });

  describe("listEntryIdsWithOrphanedHiddenPhase", () => {
    const rows: CodexEntryPhase[] = [
      phase("a-null", "null-hide", null, hide),
      phase("a-gone", "gone-hide", "deleted-scene", hide),
      phase("a-arch", "arch-hide", "s-arch", hide),
      phase("a-odd", "odd-mode", null, { contextModeOverride: "not-a-mode" }),
      phase("a-odd-gone", "odd-gone", "deleted-scene", unknown),
      phase("a-odd-live", "odd-live", "s2", unknown),
      phase("a-sup", "suppress", null, { contextModeOverride: "suppress" }),
      phase("a-men", "mentioned", "deleted-scene", {
        contextModeOverride: "mentioned",
      }),
      phase("a-alw", "always", null, { contextModeOverride: "always" }),
      phase("a-txt", "text-only", null, { summaryOverride: "t" }),
      phase("a-ok", "placeable", "s2", hide),
      phase("a-m1", "multi", "s1", { contextModeOverride: "mentioned" }),
      phase("a-m2", "multi", "gone", hide),
    ];
    const named = (index_ = index, map = byEntry(rows)) =>
      [
        ...listEntryIdsWithOrphanedHiddenPhase({
          sceneTimeIndex: index_,
          phasesByEntry: map,
        }),
      ].sort();

    it("names only unknown overrides with a null or missing anchor (N5)", () => {
      expect(named()).toEqual(["odd-gone", "odd-mode"]);
    });

    it("leaves out known overrides, text-only Phases and placeable unknown overrides (N5)", () => {
      const names = named();
      for (const id of [
        "suppress",
        "mentioned",
        "always",
        "text-only",
        "placeable",
        "null-hide",
        "odd-live",
      ]) {
        expect(names).not.toContain(id);
      }
    });

    it("an empty reading order names every entry with an unknown override (N5)", () => {
      expect(named(buildSceneTimeIndex([]))).toEqual([
        "odd-gone",
        "odd-live",
        "odd-mode",
      ]);
    });

    it("names nothing for no Phases and for an entry with an empty list", () => {
      expect(named(index, new Map())).toEqual([]);
      expect(named(index, new Map([["x", []]]))).toEqual([]);
    });
  });

  describe("listOrphanedHidingPhases", () => {
    // The decision table: anchor kind x mode. `index` is the file's shared fixture
    // (s1..s3 readable; s-arch, s-under, f-arch, n-note, deleted-scene are not).
    const anchors: [string, string | null, boolean][] = [
      ["null", null, true],
      ["a deleted scene id", "deleted-scene", true],
      ["an archived scene", "s-arch", true],
      ["a scene under an archived folder", "s-under", true],
      ["another project's id", "other-project-id", true],
      ["a placeable scene", "s2", false],
    ];
    const modes: [string, string | null, boolean][] = [
      ["hidden", "hidden", false], // N5: a hidden Phase is skipped.
      ["an unknown mode", "not-a-mode", true],
      ["suppress", "suppress", false],
      ["mentioned", "mentioned", false],
      ["always", "always", false],
      ["null (text only)", null, false],
    ];
    for (const [anchorName, anchorNodeId, orphaned] of anchors) {
      for (const [modeName, mode, hides] of modes) {
        it(`${anchorName} x ${modeName}: ${orphaned && hides ? "listed" : "not listed"}`, () => {
          const p = phase("ph", "e", anchorNodeId, {
            contextModeOverride: mode,
          });
          const out = listOrphanedHidingPhases([p], index);
          expect(out.length).toBe(orphaned && hides ? 1 : 0);
          if (orphaned && hides) {
            expect(out[0]).toEqual({
              id: "ph",
              label: "ph",
              mode,
              cause:
                anchorNodeId === null
                  ? "anchor-null"
                  : "anchor-not-in-reading-order",
            });
          }
        });
      }
    }

    it("keeps unknown-override Phases in order and reports both anchor causes (N5)", () => {
      const out = listOrphanedHidingPhases(
        [
          phase("b", "e", "deleted-scene", unknown),
          phase("ok", "e", "s1", unknown),
          phase("a", "e", null, { ...unknown, label: "L" }),
        ],
        index,
      );
      expect(out.map((o) => [o.id, o.label, o.cause])).toEqual([
        ["b", "b", "anchor-not-in-reading-order"],
        ["a", "L", "anchor-null"],
      ]);
    });

    it("is what the entry-level rule is made of: an entry is named exactly when its list is not empty, for every index", () => {
      const rows = [
        phase("a1", "x", null, { contextModeOverride: "hidden" }),
        phase("a2", "y", "s1", { contextModeOverride: "hidden" }),
        phase("a3", "z", "gone", { contextModeOverride: "suppress" }),
        phase("a4", "w", "gone", { contextModeOverride: "odd" }),
      ];
      for (const idx of [index, buildSceneTimeIndex([])]) {
        const map = byEntry(rows);
        const named = listEntryIdsWithOrphanedHiddenPhase({
          sceneTimeIndex: idx,
          phasesByEntry: map,
        });
        for (const [entryId, phases] of map) {
          expect(named.has(entryId), entryId).toBe(
            listOrphanedHidingPhases(phases, idx).length > 0,
          );
        }
      }
    });
  });

  describe("isEntryClosedByOrphanedHidingPhase", () => {
    const sets: Array<[string, CodexEntryPhase[]]> = [
      [
        "only an orphaned hidden Phase is skipped (N5)",
        [phase("o", "e", null, hide)],
      ],
      [
        "orphaned hidden is skipped with a placeable always (N5)",
        [
          phase("o", "e", null, hide),
          phase("a", "e", "s2", { contextModeOverride: "always" }),
        ],
      ],
      [
        "orphaned unknown + placeable mentioned and suppress (N5)",
        [
          phase("o", "e", "deleted-scene", unknown),
          phase("m", "e", "s1", { contextModeOverride: "mentioned" }),
          phase("s", "e", "s3", { contextModeOverride: "suppress" }),
        ],
      ],
      [
        "orphaned unknown + a placeable hidden Phase (N5)",
        [phase("o", "e", null, unknown), phase("h", "e", "s2", hide)],
      ],
      [
        "orphaned unknown + a placeable text-only Phase (N5)",
        [
          phase("o", "e", null, unknown),
          phase("t", "e", "s1", { summaryOverride: "x" }),
        ],
      ],
      [
        "orphaned unknown + an always Phase that is itself orphaned (N5)",
        [
          phase("o", "e", null, unknown),
          phase("a", "e", "gone", { contextModeOverride: "always" }),
        ],
      ],
      [
        "orphaned unknown mode + a placeable always",
        [
          phase("o", "e", "s-arch", { contextModeOverride: "not-a-mode" }),
          phase("a", "e", "s1", { contextModeOverride: "always" }),
        ],
      ],
      [
        "no orphaned hiding Phase, a placeable always",
        [phase("a", "e", "s2", { contextModeOverride: "always" })],
      ],
      ["no Phase", []],
    ];
    const BASES = ["mentioned", "hidden", "not-a-mode"] as const;

    for (const base of BASES) {
      for (const [name, phases] of sets) {
        // It is true exactly when the orphaned Phase is what closes the entry: there is one,
        // and without them (the rule off: they are removed) the entry would be visible in some scene.
        it(`base ${base}: ${name}`, () => {
          const orphaned = listOrphanedHidingPhases(phases, index);
          const withoutOrphans = phases.filter(
            (p) => !orphaned.some((o) => o.id === p.id),
          );
          const visibleWithoutRule = ["s1", "s2", "s3"].some(
            (sceneId) =>
              !decide({
                entries: [entry("e", base)],
                phases: withoutOrphans,
                sceneId,
                nodes: NODES,
              }).hidden.has("e"),
          );
          const closedWithRule = ["s1", "s2", "s3"].every((sceneId) =>
            decide({
              entries: [entry("e", base)],
              phases,
              sceneId,
              nodes: NODES,
            }).hidden.has("e"),
          );
          const result = isEntryClosedByOrphanedHidingPhase({
            entryContextMode: base,
            phases,
            index,
          });
          expect(result).toBe(orphaned.length > 0 && visibleWithoutRule);
          if (orphaned.length > 0) expect(closedWithRule).toBe(true);
        });
      }
    }

    it("an orphaned unknown override blocks a public Phase from releasing a hidden base (N5)", () => {
      const phases = [
        phase("o", "e", null, unknown),
        phase("a", "e", "s2", { contextModeOverride: "always" }),
      ];
      expect(
        isEntryClosedByOrphanedHidingPhase({
          entryContextMode: "hidden",
          phases,
          index,
        }),
      ).toBe(true);
      // without the orphaned Phase the always Phase releases it at s2
      expect(
        decide({
          entries: [entry("e", "hidden")],
          phases: [phases[1]],
          sceneId: "s2",
          nodes: NODES,
        }).hidden.has("e"),
      ).toBe(false);
    });
  });

  describe("listEntryIdsClosedForAi", () => {
    const rows: CodexEntryPhase[] = [
      phase("p-ok", "placeable", "s2", unknown),
      phase("p-gone", "orphaned", "deleted-scene", unknown),
      phase("p-null", "null-anchor", null, unknown),
      phase("p-hidden", "orphan-hidden", null, hide),
      phase("p-pub", "orphan-public", null, {
        contextModeOverride: "mentioned",
      }),
    ];
    const closed = (anchor: TemporalAnchor) =>
      [
        ...listEntryIdsClosedForAi({
          anchor,
          sceneTimeIndex: index,
          phasesByEntry: byEntry(rows),
        }),
      ].sort();

    it("combines both rules: an unresolvable scene closes all unknown overrides (N4 and N5)", () => {
      const all = ["null-anchor", "orphaned", "placeable"];
      expect(closed({ kind: "base" })).toEqual(all);
      expect(closed({ kind: "scene", sceneId: "no-such-scene" })).toEqual(all);
      expect(closed({ kind: "scene", sceneId: "n-note" })).toEqual(all);
    });

    it("closes only orphaned unknown overrides when the scene can be resolved (N5)", () => {
      expect(closed({ kind: "scene", sceneId: "s1" })).toEqual([
        "null-anchor",
        "orphaned",
      ]);
      expect(closed({ kind: "scene", sceneId: "s3" })).toEqual([
        "null-anchor",
        "orphaned",
      ]);
    });

    it("closes orphaned unknown overrides for latest and for a Phase preview (N5)", () => {
      expect(closed({ kind: "latest" })).toEqual(["null-anchor", "orphaned"]);
      expect(closed({ kind: "phase", phaseId: "p-ok" })).toEqual([
        "null-anchor",
        "orphaned",
      ]);
    });

    it("is the rule decideCodexAiVisibility applies: for a base-public entry its hidden set is the named set (where no placeable Phase applies; the named set is always hidden)", () => {
      const entries = [
        ...new Set(KIND_ROWS.map((row) => row.entryId)),
        "no-phase",
      ].map((id) => entry(id, "mentioned"));
      const kindIndex = buildSceneTimeIndex(NO_STORY);
      for (const sceneId of [null, "", "n-note", " s1 ", "s1", "s2", "s3"]) {
        const decision = decideCodexAiVisibility({
          entries,
          phases: KIND_ROWS,
          sceneId,
          sceneTimeIndex: kindIndex,
          resolutionMode: resolved("reading"),
        });
        const named = listEntryIdsClosedForAi({
          anchor: decision.anchor,
          sceneTimeIndex: kindIndex,
          phasesByEntry: byEntry(KIND_ROWS),
        });
        if (sceneId === "s2" || sceneId === "s3") {
          // The placeable unknown override applies here and adds a closed entry.
          for (const id of named)
            expect(decision.hidden.has(id), id).toBe(true);
        } else {
          expect([...decision.hidden].sort(), String(sceneId)).toEqual(
            [...named].sort(),
          );
        }
      }
    });
  });
});

/** The rows of the "listEntryIdsClosedWhenSceneUnresolvable" describe above, for the whole-rule comparison. */
const KIND_ROWS: CodexEntryPhase[] = [
  phase("p-hide", "hide", "s2", { contextModeOverride: "hidden" }),
  phase("p-odd", "odd-mode", "s2", { contextModeOverride: "not-a-mode" }),
  phase("p-pub", "pub-phase", "s2", { contextModeOverride: "mentioned" }),
  phase("p-suppress", "suppress", "s2", { contextModeOverride: "suppress" }),
  phase("p-always", "always", "s2", { contextModeOverride: "always" }),
  phase("p-text", "text-only", "s2", { summaryOverride: "text" }),
  phase("p-dangle", "dangling", "gone", { contextModeOverride: "hidden" }),
  phase("p-null", "null-anchor", null, { contextModeOverride: "hidden" }),
  phase("p-a", "multi", "s1", { contextModeOverride: "mentioned" }),
  phase("p-b", "multi", "s3", { contextModeOverride: "hidden" }),
];
