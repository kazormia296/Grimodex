// MP-4b PR-8a: the Codex visibility decision over the read core's ports, run on a
// real SQLite (node:sqlite) through Main's checked path (every statement passes
// `checkReadSql` first). Relative imports only (the electron vitest config has no
// `@` alias).
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it } from "vitest";

import {
  CoreProjectRequiredError,
  type CoreCodexDetailData,
  type CoreCodexVisibilityPorts,
  type CoreReadDbClient,
} from "../../mastraRead/ports.js";
import { checkReadSql } from "../../mastraRead/sql.js";
import { MAIN_READ_TABLE_SET } from "../../mastraRead/tables.js";
import { summaryDocFromPlain } from "../../summaryDocument.js";
import { createMainCodexVisibilityPorts } from "./codexMainContext.js";
import {
  readCodexDetailValues,
  readCodexPhaseDetailOverrides,
  readCodexPhases,
} from "./codexReaders.js";
import {
  dropHiddenCodexRows,
  listHiddenCodexIds,
  resolveCodexAiVisibility,
  resolveCodexAiVisibilityWithDetails,
} from "./codexVisibility.js";
import { buildReadInputs, type ReadInputs } from "./readInputs.js";
import { createCoreReadDb } from "./readDb.js";

const T = "2026-01-01T00:00:00.000Z";

interface Seeded {
  readonly sqlite: DatabaseSync;
}

function makeDb(extra?: (sqlite: DatabaseSync) => void): Seeded {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    create table codex_entries (
      id text primary key, project_id text not null, summary text,
      context_mode text not null, content text not null default ''
    );
    create table codex_entry_phases (
      id text primary key, entry_id text not null, anchor_node_id text,
      label text not null default '', summary_override text,
      content_override text, context_mode_override text,
      created_at text not null, updated_at text not null,
      version integer not null default 0
    );
    create table codex_detail_values (
      id text primary key, entry_id text not null, definition_id text not null,
      value text, version integer not null default 0,
      created_at text, updated_at text
    );
    create table codex_phase_detail_overrides (
      phase_id text not null, definition_id text not null, value text
    );
    insert into codex_entries values
      ('pub', 'p-a', 'pub summary', 'mentioned', 'pub content'),
      ('hid', 'p-a', 'hid summary', 'hidden', 'hid content'),
      ('rel', 'p-a', 'base summary', 'hidden', 'base content'),
      ('hide-later', 'p-a', 'hl summary', 'mentioned', 'hl content'),
      ('b-pub', 'p-b', 'b summary', 'mentioned', 'b content'),
      ('b-hid', 'p-b', 'b hidden', 'hidden', 'b hidden content');
    insert into codex_entry_phases
      (id, entry_id, anchor_node_id, label, summary_override, content_override, context_mode_override, created_at, updated_at) values
      ('ph-rel', 'rel', 's3', 'revealed', 'phase summary', 'phase content', 'mentioned', '${T}', '${T}'),
      ('ph-hide', 'hide-later', 's2', 'hidden Phase', null, null, 'hidden', '${T}', '${T}'),
      ('ph-b', 'b-hid', 's1', 'another project', null, null, 'mentioned', '${T}', '${T}');
  `);
  extra?.(sqlite);
  return { sqlite };
}

type Log = string[];

function clientOver(sqlite: DatabaseSync, log: Log = []) {
  const sent: { sql: string; params: unknown[]; method: string }[] = [];
  const client: CoreReadDbClient = async (sql, params, method) => {
    const checked = checkReadSql(sql, MAIN_READ_TABLE_SET);
    if (!checked.ok) throw new Error(`refused: ${checked.code}`);
    if (method !== "all" && method !== "values") {
      throw new Error(`method ${method}`);
    }
    sent.push({ sql, params, method });
    log.push(`sql:${checked.tables.join(",")}`);
    const rows = sqlite.prepare(sql).all(...(params as never[]));
    return { rows: rows.map((r) => Object.values(r as object)) };
  };
  return { client, sent };
}

const treeRows = [
  { id: "s1", sortOrder: "a0" },
  { id: "s2", sortOrder: "a1" },
  { id: "s3", sortOrder: "a2" },
].map((r) => ({
  ...r,
  parentId: null,
  nodeType: "scene",
  storyTimeOrder: null,
  archivedAt: null,
}));

const inputsOf = (
  projectId: string,
  project: { phaseResolutionMode: unknown } | null = {
    phaseResolutionMode: "reading",
  },
): ReadInputs =>
  buildReadInputs({ projectId, treeRows, project, currentSceneId: "s1" });

function setup(
  projectId = "p-a",
  project: { phaseResolutionMode: unknown } | null = {
    phaseResolutionMode: "reading",
  },
  extra?: (sqlite: DatabaseSync) => void,
) {
  const { sqlite } = makeDb(extra);
  const log: Log = [];
  const { client, sent } = clientOver(sqlite, log);
  const db = createCoreReadDb(client);
  const ports = createMainCodexVisibilityPorts({
    db,
    inputs: inputsOf(projectId, project),
  });
  return { sqlite, db, ports, sent, log };
}

/** The ports with a log of the order of the three awaits. */
function logged(
  ports: CoreCodexVisibilityPorts,
  log: Log,
): CoreCodexVisibilityPorts {
  return {
    getDb: ports.getDb,
    getPhaseState: () => {
      log.push("state");
      return ports.getPhaseState();
    },
    codex: {
      listPhases: (ids) => {
        log.push(`listPhases(${ids.join(",")})`);
        return ports.codex.listPhases(ids);
      },
    },
  };
}

function withDetailData(
  ports: CoreCodexVisibilityPorts,
  calls: { overrides: string[][]; values: string[][] } = {
    overrides: [],
    values: [],
  },
): {
  readonly deps: CoreCodexVisibilityPorts & {
    readonly codex: CoreCodexDetailData;
  };
  readonly calls: { overrides: string[][]; values: string[][] };
} {
  return {
    calls,
    deps: {
      ...ports,
      codex: {
        ...ports.codex,
        listPhaseDetailOverrides: async (phaseIds) => {
          calls.overrides.push([...phaseIds]);
          return phaseIds.flatMap((phaseId) =>
            phaseId === "ph-rel"
              ? [
                  { phaseId, definitionId: "d-value", value: "Phase の値" },
                  { phaseId, definitionId: "d-clear", value: null },
                ]
              : [],
          );
        },
        listRawDetailValues: async (entryIds) => {
          calls.values.push([...entryIds]);
          return entryIds.flatMap((entryId) =>
            entryId === "rel"
              ? [
                  { entryId, definitionId: "d-value", value: "base の値" },
                  { entryId, definitionId: "d-clear", value: "消去される値" },
                  { entryId, definitionId: "d-base", value: "base のみの値" },
                ]
              : [],
          );
        },
      },
    },
  };
}

const ask = (
  ports: CoreCodexVisibilityPorts,
  entryIds: string[],
  sceneId: string | null | undefined = "s1",
  projectId = "p-a",
  withContent = false,
) =>
  resolveCodexAiVisibility(ports, {
    projectId,
    entryIds,
    sceneId,
    withContent,
  });

describe("resolveCodexAiVisibility", () => {
  it("reads a visible Base document and a released Phase document as text", async () => {
    const { ports, sqlite } = setup();
    sqlite
      .prepare("UPDATE codex_entries SET summary = ? WHERE id = 'pub'")
      .run(summaryDocFromPlain("テストの概要"));
    sqlite
      .prepare(
        "UPDATE codex_entry_phases SET summary_override = ? WHERE id = 'ph-rel'",
      )
      .run(summaryDocFromPlain("一行目\n二行目"));

    const result = await ask(ports, ["pub", "rel"], "s3");
    expect(result.texts.get("pub")?.summary).toBe("テストの概要");
    expect(result.texts.get("rel")?.summary).toBe("一行目\n二行目");
    expect(JSON.stringify([...result.texts])).not.toContain(
      '\\"type\\":\\"doc\\"',
    );
  });

  it("does not parse inherited text as a second document on Phase release", async () => {
    const { ports, sqlite } = setup();
    const literal = '{"type":"doc"}';
    sqlite
      .prepare("UPDATE codex_entries SET summary = ? WHERE id = 'rel'")
      .run(summaryDocFromPlain(literal));
    sqlite.exec(
      "UPDATE codex_entry_phases SET summary_override = NULL WHERE id = 'ph-rel'",
    );

    const result = await ask(ports, ["rel"], "s3");
    expect(result.texts.get("rel")).toMatchObject({
      summary: literal,
      released: true,
    });
  });

  it("decides hidden and texts from the project's entries and phases at the current scene", async () => {
    const { ports } = setup();
    const ids = ["pub", "hid", "rel", "hide-later", "gone"];

    const s1 = await ask(ports, ids, "s1");
    expect([...s1.hidden].sort()).toEqual(["gone", "hid", "rel"]);
    expect([...s1.texts.keys()].sort()).toEqual(["hide-later", "pub"]);

    const s2 = await ask(ports, ids, "s2");
    // N1: the hidden Phase leaves the base entry visible.
    expect([...s2.hidden].sort()).toEqual(["gone", "hid", "rel"]);
    expect(s2.texts.get("hide-later")?.summary).toBe("hl summary");

    const s3 = await ask(ports, ids, "s3");
    expect([...s3.hidden].sort()).toEqual(["gone", "hid"]);
    expect(s3.texts.get("rel")).toEqual({
      summary: "phase summary",
      // Not asked for the body, a released entry still has the phase's text.
      content: "phase content",
      released: true,
      contentFromPhase: true,
      mode: "mentioned",
    });
  });

  it("missing or absent scenes keep a public base with a hidden Phase visible (N4)", async () => {
    const { ports } = setup();
    const ids = ["pub", "hid", "rel", "hide-later"];

    // Archived, in the trash, deleted, or another project's scene: given, but not in the reading order.
    for (const sceneId of ["s-archived", "  s-archived  "]) {
      const missing = await ask(ports, ids, sceneId);
      expect([...missing.hidden].sort(), sceneId).toEqual(["hid", "rel"]);
      expect([...missing.texts.keys()].sort(), sceneId).toEqual([
        "hide-later",
        "pub",
      ]);
    }

    // N4: absent scenes use the same base-only visibility.
    // (`ask` defaults an undefined scene to "s1", so undefined goes through the function directly.)
    for (const sceneId of [null, undefined, "", "   "]) {
      const none = await resolveCodexAiVisibility(ports, {
        projectId: "p-a",
        entryIds: ids,
        sceneId,
        withContent: false,
      });
      expect([...none.hidden].sort(), String(sceneId)).toEqual(["hid", "rel"]);
      expect([...none.texts.keys()].sort(), String(sceneId)).toEqual([
        "hide-later",
        "pub",
      ]);
    }

    // `listHiddenCodexIds` is the same decision.
    const hiddenIds = await listHiddenCodexIds(ports, {
      projectId: "p-a",
      entryIds: ids,
      sceneId: "s-archived",
    });
    expect([...hiddenIds].sort()).toEqual(["hid", "rel"]);
    const hiddenIdsNoScene = await listHiddenCodexIds(ports, {
      projectId: "p-a",
      entryIds: ids,
      sceneId: null,
    });
    expect([...hiddenIdsNoScene].sort()).toEqual(["hid", "rel"]);
  });

  it("reads the body only when asked, and a released entry then has the phase's text", async () => {
    const { ports, sent } = setup();
    const without = await ask(ports, ["pub"], "s1");
    expect(without.texts.get("pub")?.content).toBe("");
    expect(sent[0]!.sql).not.toContain('"content"');

    sent.length = 0;
    const withContent = await ask(ports, ["pub", "rel"], "s3", "p-a", true);
    expect(sent[0]!.sql).toContain('"content"');
    expect(withContent.texts.get("pub")?.content).toBe("pub content");
    expect(withContent.texts.get("rel")).toMatchObject({
      released: true,
      content: "phase content",
    });
  });

  it("details を足すのは released の項目だけで、Phase の null は base の値を消す", async () => {
    const { ports } = setup();
    const { deps, calls } = withDetailData(ports);
    const result = await resolveCodexAiVisibilityWithDetails(deps, {
      projectId: "p-a",
      entryIds: ["pub", "hid", "rel", "hide-later"],
      sceneId: "s3",
      withContent: true,
    });

    expect([...result.hidden]).toEqual(["hid"]);
    // N1: a skipped hidden Phase leaves the public base without released details.
    expect(result.texts.get("hide-later")?.released).toBe(false);
    expect(result.texts.get("hide-later")?.detailValues).toBeUndefined();
    expect(calls.overrides).toEqual([["ph-rel"]]);
    expect(calls.values).toEqual([["rel"]]);
    expect(result.texts.get("rel")?.detailValues?.get("d-value")).toBe(
      "Phase の値",
    );
    expect(result.texts.get("rel")?.detailValues?.get("d-clear")).toBeNull();
    expect(result.texts.get("rel")?.detailValues?.get("d-base")).toBe(
      "base のみの値",
    );
    expect(result.texts.get("pub")?.detailValues).toBeUndefined();
  });

  it("awaits in the renderer's order: the entries, then the phases, and only then the phase state", async () => {
    const { ports, log } = setup();
    await ask(logged(ports, log), ["pub", "hid"]);
    expect(log).toEqual([
      "sql:codex_entries",
      "listPhases(hid,pub)", // the order the database returned the entries in
      "sql:codex_entry_phases",
      "state",
    ]);
  });

  it("returns before reading anything for no ids, and before the phases when no id is an entry of the project", async () => {
    const { ports, log, sent } = setup();
    const none = await ask(logged(ports, log), []);
    expect(none.hidden.size + none.texts.size).toBe(0);
    expect(log).toEqual([]);

    const gone = await ask(logged(ports, log), ["gone-1", "gone-1", "b-pub"]);
    expect([...gone.hidden]).toEqual(["gone-1", "b-pub"]);
    expect(gone.texts.size).toBe(0);
    expect(log).toEqual(["sql:codex_entries"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params).toEqual(["p-a", "gone-1", "b-pub"]);
  });

  it("drops a repeated id, and keeps the missing ids first, in the order given, then the decided ones", async () => {
    const { ports } = setup();
    const r = await ask(ports, ["hid", "gone-1", "pub", "gone-2", "hid"]);
    expect([...r.hidden]).toEqual(["gone-1", "gone-2", "hid"]);
  });

  it("keeps the project in the statement: an id of another project is an id the project has no entry for", async () => {
    const { ports, sent } = setup();
    const r = await ask(ports, ["b-pub", "b-hid", "pub"]);
    expect([...r.hidden].sort()).toEqual(["b-hid", "b-pub"]);
    expect(sent[0]!.sql).toMatch(/"project_id" = \?/u);
    expect(sent[0]!.params).toEqual(["p-a", "b-pub", "b-hid", "pub"]);
    // Only the ids the project has an entry for reach the phases select.
    expect(sent[1]!.params).toEqual(["pub"]);
  });

  it("every statement passes the pre-send check and is a select; the phases select names the allowlisted table", async () => {
    const { ports, sent } = setup();
    await ask(ports, ["pub", "rel"], "s3");
    expect(sent).toHaveLength(2);
    for (const s of sent) {
      expect(s.sql.trim().toLowerCase().startsWith("select ")).toBe(true);
      expect(checkReadSql(s.sql, MAIN_READ_TABLE_SET).ok).toBe(true);
    }
    expect(checkReadSql(sent[1]!.sql, MAIN_READ_TABLE_SET)).toMatchObject({
      tables: ["codex_entry_phases"],
    });
  });

  it("throws before reading anything when the project is empty", async () => {
    const { ports, sent } = setup();
    for (const projectId of ["", "  "]) {
      await expect(ask(ports, ["pub"], "s1", projectId)).rejects.toBeInstanceOf(
        CoreProjectRequiredError,
      );
      // Even for no ids: the guard comes first.
      await expect(ask(ports, [], "s1", projectId)).rejects.toBeInstanceOf(
        CoreProjectRequiredError,
      );
    }
    expect(sent).toEqual([]);
  });

  it("does not cache: every call reads the entries and the phases again", async () => {
    const { ports, sent, sqlite } = setup();
    const first = await ask(ports, ["pub"], "s1");
    expect([...first.hidden]).toEqual([]);
    expect(sent).toHaveLength(2);
    // The author turns the entry hidden between two calls.
    sqlite.exec(
      "update codex_entries set context_mode = 'hidden' where id = 'pub'",
    );
    const second = await ask(ports, ["pub"], "s1");
    expect([...second.hidden]).toEqual(["pub"]);
    expect(sent).toHaveLength(4);
  });

  it("splits more than 500 ids into statements of at most 500, for the entries and for the phases, and decides over all of them", async () => {
    const { ports, sent, log } = setup("p-a", undefined, (sqlite) => {
      const insert = sqlite.prepare(
        "insert into codex_entries values (?, 'p-a', 's', 'mentioned', '')",
      );
      for (let i = 0; i < 1100; i += 1) insert.run(`bulk-${i}`);
      // The last entry has an applicable hidden Phase (N1).
      sqlite.exec(
        `insert into codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override, created_at, updated_at) values ('ph-bulk', 'bulk-1099', 's1', 'hidden', '${T}', '${T}')`,
      );
    });
    const ids = Array.from({ length: 1100 }, (_, i) => `bulk-${i}`);
    const r = await ask(logged(ports, log), [...ids, "gone"], "s1");
    expect([...r.hidden]).toEqual(["gone"]);
    expect(r.texts.size).toBe(1100);
    expect(r.texts.get("bulk-1099")?.mode).toBe("mentioned");
    const entrySql = sent.filter((s) => s.sql.includes("codex_entries"));
    const phaseSql = sent.filter((s) => s.sql.includes("codex_entry_phases"));
    expect(entrySql.map((s) => s.params.length - 1)).toEqual([500, 500, 101]);
    expect(phaseSql.map((s) => s.params.length)).toEqual([500, 500, 100]);
    // One phase state read, after every select.
    expect(log.filter((l) => l === "state")).toHaveLength(1);
    expect(log[log.length - 1]).toBe("state");
  });

  it("details の phase ids と entry ids も 500 件ずつに分ける", async () => {
    const { ports } = setup("p-a", undefined, (sqlite) => {
      const insertEntry = sqlite.prepare(
        "insert into codex_entries values (?, 'p-a', 's', 'hidden', '')",
      );
      const insertPhase = sqlite.prepare(
        "insert into codex_entry_phases (id, entry_id, anchor_node_id, context_mode_override, created_at, updated_at) values (?, ?, 's1', 'mentioned', ?, ?)",
      );
      for (let i = 0; i < 501; i += 1) {
        const id = `detail-${i}`;
        insertEntry.run(id);
        insertPhase.run(`ph-${id}`, id, T, T);
      }
    });
    const { deps, calls } = withDetailData(ports);
    const ids = Array.from({ length: 501 }, (_, i) => `detail-${i}`);
    const result = await resolveCodexAiVisibilityWithDetails(deps, {
      projectId: "p-a",
      entryIds: ids,
      sceneId: "s1",
    });

    expect(result.texts.size).toBe(501);
    expect(calls.overrides.map((chunk) => chunk.length)).toEqual([500, 1]);
    expect(calls.values.map((chunk) => chunk.length)).toEqual([500, 1]);
  });

  it("propagates a failure of a port (it is not caught, so nothing reaches the AI)", async () => {
    const { ports } = setup();
    await expect(
      ask(
        {
          ...ports,
          codex: { listPhases: () => Promise.reject(new Error("phases down")) },
        },
        ["pub"],
      ),
    ).rejects.toThrow("phases down");
    await expect(
      ask(
        {
          ...ports,
          getPhaseState: () => {
            throw new Error("state down");
          },
        },
        ["pub"],
      ),
    ).rejects.toThrow("state down");
  });

  describe("the phase state's project", () => {
    it("refuses a phase state that belongs to another project", async () => {
      // `hide-later` has a Phase placed using the project's reading order.
      const { ports } = setup("p-b");
      await expect(ask(ports, ["hide-later"], "s2", "p-a")).rejects.toThrow(
        /different project/u,
      );
      await expect(
        listHiddenCodexIds(ports, {
          projectId: "p-a",
          entryIds: ["pub"],
          sceneId: "s2",
        }),
      ).rejects.toThrow(/different project/u);
      await expect(
        dropHiddenCodexRows(ports, [{ id: "pub" }], {
          projectId: "p-a",
          sceneId: "s2",
        }),
      ).rejects.toThrow(/different project/u);
      const { deps, calls } = withDetailData(ports);
      await expect(
        resolveCodexAiVisibilityWithDetails(deps, {
          projectId: "p-a",
          entryIds: ["pub"],
          sceneId: "s1",
        }),
      ).rejects.toThrow(/different project/u);
      expect(calls).toEqual({ overrides: [], values: [] });
    });

    it("accepts a phase state of the same project, and one that names no project (the renderer's)", async () => {
      const { ports } = setup("p-a");
      // N1: either valid state skips the hidden Phase and retains the base.
      expect(
        (await ask(ports, ["hide-later"], "s2")).texts.get("hide-later")?.mode,
      ).toBe("mentioned");
      const { projectId: _omitted, ...stateWithoutProject } =
        ports.getPhaseState();
      const anonymous: CoreCodexVisibilityPorts = {
        ...ports,
        getPhaseState: () => stateWithoutProject,
      };
      expect(
        (await ask(anonymous, ["hide-later"], "s2")).texts.get("hide-later")
          ?.mode,
      ).toBe("mentioned");
    });

    it("does not read the phase state at all when no entry was found (nothing to decide)", async () => {
      const { ports } = setup("p-b");
      const r = await ask(ports, ["gone"], "s1", "p-a");
      expect([...r.hidden]).toEqual(["gone"]);
    });
  });

  describe("unresolved", () => {
    it("hides every entry that was found, after the same reads (a missing project row is the only way to reach it)", async () => {
      const { ports, log } = setup("p-a", null);
      expect(ports.getPhaseState().resolutionMode).toMatchObject({
        kind: "unresolved",
      });
      const r = await ask(logged(ports, log), ["pub", "rel", "gone"], "s3");
      expect([...r.hidden].sort()).toEqual(["gone", "pub", "rel"]);
      expect(r.texts.size).toBe(0);
      expect(log).toEqual([
        "sql:codex_entries",
        "listPhases(pub,rel)",
        "sql:codex_entry_phases",
        "state",
      ]);
    });

    it("details を読まず、見つかった項目を hidden にする", async () => {
      const { ports } = setup("p-a", null);
      const { deps, calls } = withDetailData(ports);
      const r = await resolveCodexAiVisibilityWithDetails(deps, {
        projectId: "p-a",
        entryIds: ["rel"],
        sceneId: "s3",
      });
      expect([...r.hidden]).toEqual(["rel"]);
      expect(r.texts.size).toBe(0);
      expect(calls).toEqual({ overrides: [], values: [] });
    });

    it.each([
      ["a null mode", { phaseResolutionMode: null }],
      ["an unknown mode", { phaseResolutionMode: "sometimes" }],
      ["an empty mode", { phaseResolutionMode: "" }],
    ])("hides every entry for %s", async (_label, project) => {
      const { ports } = setup("p-a", project);
      const r = await ask(ports, ["pub", "hid", "rel"], "s3");
      expect([...r.hidden].sort()).toEqual(["hid", "pub", "rel"]);
      expect(r.texts.size).toBe(0);
    });
  });
});

// N5: orphaned hidden Phases leave the public base visible.
describe("hidden Phases that lost their anchors (N5)", () => {
  const withOrphans = (sqlite: DatabaseSync) => {
    sqlite.exec(`
      insert into codex_entries values
        ('orph-null', 'p-a', 'on summary', 'mentioned', 'on content'),
        ('orph-gone', 'p-a', 'og summary', 'mentioned', 'og content');
      insert into codex_entry_phases
        (id, entry_id, anchor_node_id, label, summary_override, content_override, context_mode_override, created_at, updated_at) values
        ('ph-on', 'orph-null', null, 'null anchor', null, null, 'hidden', '${T}', '${T}'),
        ('ph-og', 'orph-gone', 's-deleted', 'deleted anchor', null, null, 'hidden', '${T}', '${T}');
    `);
  };

  it("keeps both public bases in all three visibility APIs at each readable scene", async () => {
    const { ports } = setup("p-a", undefined, withOrphans);
    const ids = ["orph-gone", "orph-null"];
    for (const sceneId of ["s1", "s2", "s3"]) {
      const r = await ask(ports, ids, sceneId);
      expect(r.hidden.size, sceneId).toBe(0);
      expect([...r.texts.keys()].sort(), sceneId).toEqual(ids);
      const hidden = await listHiddenCodexIds(ports, {
        projectId: "p-a",
        entryIds: ids,
        sceneId,
      });
      expect(hidden.size, sceneId).toBe(0);
      const rows = await dropHiddenCodexRows(
        ports,
        ids.map((id) => ({ id })),
        { projectId: "p-a", sceneId },
      );
      expect(rows, sceneId).toEqual(ids.map((id) => ({ id })));
    }
  });
});

describe("listHiddenCodexIds", () => {
  it("is the hidden set of the same decision, and does not tell a hidden id from one the project has no entry for", async () => {
    const { ports } = setup();
    const ids = ["pub", "hid", "gone", "rel", "b-pub"];
    const hidden = await listHiddenCodexIds(ports, {
      projectId: "p-a",
      entryIds: ids,
      sceneId: "s1",
    });
    const decided = await ask(ports, ids, "s1");
    expect([...hidden]).toEqual([...decided.hidden]);
    expect(hidden.has("hid")).toBe(true);
    expect(hidden.has("gone")).toBe(true);
    expect(hidden.has("b-pub")).toBe(true);
    expect(hidden.has("pub")).toBe(false);
  });

  it("takes the scene from the caller and not from anything else: the same ids differ between two scenes", async () => {
    const { ports } = setup();
    const at = (sceneId: string) =>
      listHiddenCodexIds(ports, {
        projectId: "p-a",
        entryIds: ["hide-later", "rel"],
        sceneId,
      });
    expect([...(await at("s1"))].sort()).toEqual(["rel"]);
    // N1: hide-later remains visible while rel still releases at s3.
    expect([...(await at("s2"))]).toEqual(["rel"]);
    expect([...(await at("s3"))]).toEqual([]);
  });
});

describe("dropHiddenCodexRows", () => {
  it("drops the hidden rows, keeps the order, and gives a released row that has a summary the summary after the phase", async () => {
    const { ports } = setup();
    const rows = [
      { id: "hid", summary: "x" },
      { id: "rel", summary: "base summary" },
      { id: "pub", summary: "pub summary" },
      { id: "gone", summary: "y" },
    ];
    const kept = await dropHiddenCodexRows(ports, rows, {
      projectId: "p-a",
      sceneId: "s3",
    });
    expect(kept).toEqual([
      { id: "rel", summary: "phase summary" },
      { id: "pub", summary: "pub summary" },
    ]);
    // The row that was not released is the same object.
    expect(kept[1]).toBe(rows[2]);
  });

  it("leaves a released row that has no summary key as it is", async () => {
    const { ports } = setup();
    const rows = [{ id: "rel", name: "n" }];
    const kept = await dropHiddenCodexRows(ports, rows, {
      projectId: "p-a",
      sceneId: "s3",
    });
    expect(kept).toEqual([{ id: "rel", name: "n" }]);
    expect(kept[0]).toBe(rows[0]);
  });

  it("reads nothing for no rows (it does not even check the project)", async () => {
    const { ports, sent } = setup();
    expect(
      await dropHiddenCodexRows(ports, [], { projectId: "", sceneId: "s1" }),
    ).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("readCodexPhases", () => {
  it("reads every column of the phases of the given entries, oldest first, and nothing for no ids", async () => {
    const { db, sent } = setup();
    expect(await readCodexPhases(db, [])).toEqual([]);
    expect(sent).toEqual([]);
    const rows = await readCodexPhases(db, ["rel", "hide-later"]);
    expect(rows.map((r) => r.id).sort()).toEqual(["ph-hide", "ph-rel"]);
    expect(Object.keys(rows[0]!).sort()).toEqual([
      "anchorNodeId",
      "contentOverride",
      "contextModeOverride",
      "createdAt",
      "entryId",
      "id",
      "label",
      "summaryOverride",
      "updatedAt",
      "version",
    ]);
    expect(sent[0]!.sql.toLowerCase()).toContain(
      'order by "codex_entry_phases"."created_at"',
    );
  });

  it("has no project column to condition on: it returns the phases of any entry id it is given (the caller passes only entries read under a project)", async () => {
    const { db } = setup();
    const rows = await readCodexPhases(db, ["b-hid"]);
    expect(rows.map((r) => r.id)).toEqual(["ph-b"]);
  });
});

describe("readCodexPhaseDetailOverrides と readCodexDetailValues", () => {
  it("空の id では読まず、指定された Phase／entry の行だけを読む", async () => {
    const { db, sent, sqlite } = setup();
    sqlite.exec(`
      insert into codex_phase_detail_overrides values ('ph-rel', 'd-rel', 'Phase 値');
      insert into codex_phase_detail_overrides values ('ph-b', 'd-other', '別 project');
      insert into codex_detail_values
        (id, entry_id, definition_id, value) values
        ('v-rel', 'rel', 'd-rel', 'base 値'),
        ('v-b', 'b-hid', 'd-other', '別 project');
    `);
    expect(await readCodexPhaseDetailOverrides(db, [])).toEqual([]);
    expect(await readCodexDetailValues(db, [])).toEqual([]);
    expect(sent).toEqual([]);

    expect(await readCodexPhaseDetailOverrides(db, ["ph-rel"])).toEqual([
      { phaseId: "ph-rel", definitionId: "d-rel", value: "Phase 値" },
    ]);
    expect(await readCodexDetailValues(db, ["rel"])).toEqual([
      { entryId: "rel", definitionId: "d-rel", value: "base 値" },
    ]);
    expect(
      sent.map((statement) => statement.sql.match(/from "(\w+)"/u)?.[1]),
    ).toEqual(["codex_phase_detail_overrides", "codex_detail_values"]);
    expect(sent.map((statement) => statement.params)).toEqual([
      ["ph-rel"],
      ["rel"],
    ]);
  });
});

describe("a live store's project epoch (PR-8b, DR-MP4-41 (b) carried into the core)", () => {
  const withEpoch = (
    ports: CoreCodexVisibilityPorts,
    epoch: () => number,
    log: Log,
  ): CoreCodexVisibilityPorts => ({
    ...logged(ports, log),
    getProjectEpoch: () => {
      log.push("epoch");
      return epoch();
    },
  });

  it("notes the epoch before the first read and compares it after the phase state is read: an unchanged epoch changes nothing", async () => {
    const { ports, log } = setup();
    const result = await ask(
      withEpoch(ports, () => 7, log),
      ["pub", "hid"],
    );
    expect([...result.hidden]).toEqual(["hid"]);
    expect([...result.texts.keys()]).toEqual(["pub"]);
    expect(log).toEqual([
      "epoch",
      "sql:codex_entries",
      "listPhases(hid,pub)",
      "sql:codex_entry_phases",
      "state",
      "epoch",
    ]);
  });

  it("a different epoch after the reads hides every id that was asked about (the ones the database lacks and the public ones too) and returns no text", async () => {
    const { ports } = setup();
    let epoch = 0;
    const log: Log = [];
    const deps = withEpoch(ports, () => epoch, log);
    const switching: CoreCodexVisibilityPorts = {
      ...deps,
      codex: {
        listPhases: async (ids) => {
          const phases = await deps.codex.listPhases(ids);
          epoch += 1; // the project was switched during the phases read
          return phases;
        },
      },
    };
    const result = await ask(switching, ["pub", "hid", "gone", "pub"]);
    expect([...result.hidden].sort()).toEqual(["gone", "hid", "pub"]);
    expect(result.texts.size).toBe(0);
    // dropHiddenCodexRows and listHiddenCodexIds go through the same decision.
    epoch = 0;
    expect(
      await dropHiddenCodexRows(switching, [{ id: "pub" }], {
        projectId: "p-a",
        sceneId: "s1",
      }),
    ).toEqual([]);
    epoch = 0;
    expect([
      ...(await listHiddenCodexIds(switching, {
        projectId: "p-a",
        entryIds: ["pub"],
        sceneId: "s1",
      })),
    ]).toEqual(["pub"]);
  });

  it("withDetails でも epoch が変わったら追加の detail reader を呼ばない", async () => {
    const { ports } = setup();
    let epoch = 0;
    const log: Log = [];
    const epochPorts = withEpoch(ports, () => epoch, log);
    const { deps, calls } = withDetailData(epochPorts);
    const switching = {
      ...deps,
      codex: {
        ...deps.codex,
        listPhases: async (ids: readonly string[]) => {
          const phases = await deps.codex.listPhases(ids);
          epoch += 1;
          return phases;
        },
      },
    };
    const result = await resolveCodexAiVisibilityWithDetails(switching, {
      projectId: "p-a",
      entryIds: ["pub", "hid", "gone"],
      sceneId: "s1",
      withContent: true,
    });
    expect([...result.hidden].sort()).toEqual(["gone", "hid", "pub"]);
    expect(result.texts.size).toBe(0);
    expect(calls).toEqual({ overrides: [], values: [] });
  });

  it("reads no epoch when there is nothing to ask about, and does not compare one when no entry was found (nothing was read that a switch could spoil)", async () => {
    const { ports, log } = setup();
    const deps = withEpoch(ports, () => 0, log);
    await ask(deps, []);
    expect(log).toEqual([]);
    await ask(deps, ["gone"]);
    expect(log).toEqual(["epoch", "sql:codex_entries"]);
  });

  it("ports with no getProjectEpoch (Main's) are decided as before", async () => {
    const { ports } = setup();
    expect(ports.getProjectEpoch).toBeUndefined();
    const result = await ask(ports, ["pub", "hid"]);
    expect([...result.hidden]).toEqual(["hid"]);
  });
});
