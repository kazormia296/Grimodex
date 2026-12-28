import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Database, SqlValue } from "sql.js";
import type { ChangeEvent } from "@/db/schema";
import {
  buildCompositeTimelapsePlan,
  pickRenderTarget,
} from "./compositeTimelapse";
import { loadProjectChangeEvents } from "./queryEvents";
import { formatEventCaption } from "./formatEventCaption";
import { getTimelapseResetSequence } from "@/features/settings/api";
import { GeneratedProseBlockNode } from "@/features/editor/GeneratedProseBlockNode";

const select = vi.hoisted(() =>
  vi.fn<(query: string, params: SqlValue[]) => SqlValue[][]>(),
);
vi.mock("@/db/client", async () => {
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  return {
    db: drizzle(async (query, params) => ({ rows: select(query, params) })),
  };
});
vi.mock("@/features/settings/api", () => ({
  getTimelapseResetSequence: vi.fn(async () => 0),
}));
vi.mock("./queryEvents", () => ({ loadProjectChangeEvents: vi.fn() }));
vi.mock("@/features/editor/extensions", () => ({
  getEditorExtensions: () => [StarterKit, GeneratedProseBlockNode],
}));
import StarterKit from "@tiptap/starter-kit";

const load = vi.mocked(loadProjectChangeEvents);
const resetSequence = vi.mocked(getTimelapseResetSequence);
let sqlite: Database;

beforeAll(async () => {
  const initSqlJs = (await import("sql.js/dist/sql-asm.js")).default;
  const SQL = await initSqlJs();
  sqlite = new SQL.Database();
  sqlite.run(`
    CREATE TABLE state_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT, domain TEXT, entity_type TEXT, entity_id TEXT,
      anchor_sequence INTEGER, anchor_timestamp INTEGER,
      payload TEXT, encoding TEXT DEFAULT 'json', created_at INTEGER
    )
  `);
  select.mockImplementation((query, params) => {
    const stmt = sqlite.prepare(query, params);
    try {
      const rows: SqlValue[][] = [];
      while (stmt.step()) rows.push(stmt.get());
      return rows;
    } finally {
      stmt.free();
    }
  });
});
beforeEach(() => {
  sqlite.run("DELETE FROM state_snapshots");
  select.mockClear();
  resetSequence.mockResolvedValue(0);
});
afterAll(() => sqlite?.close());

type Domain = "editor" | "codex" | "snippet";
function event(
  sequence: number,
  opType: string,
  domain: Domain = "editor",
): ChangeEvent {
  return {
    id: sequence,
    projectId: "p",
    sequence,
    eventUid: null,
    sceneId: domain === "editor" ? "target" : null,
    domain,
    opType,
    entityType:
      domain === "editor"
        ? "scene"
        : domain === "codex"
          ? "codex_entry"
          : "snippet",
    entityId: "target",
    payload: "{}",
    sessionId: "s",
    timestamp: sequence * 1000,
    prevHash: "0".repeat(64),
    hash: "0".repeat(64),
  };
}
function step(
  sequence: number,
  pos: number,
  text: string,
  domain?: Domain,
): ChangeEvent {
  return {
    ...event(sequence, "doc.step", domain),
    payload: JSON.stringify({
      steps: [
        {
          stepType: "replace",
          from: pos,
          to: pos,
          slice: { content: [{ type: "text", text }] },
        },
      ],
    }),
  };
}
function body(text: string) {
  return JSON.stringify({
    type: "doc",
    content: [
      {
        type: "paragraph",
        ...(text ? { content: [{ type: "text", text }] } : {}),
      },
    ],
  });
}
function snapshot(
  sequence: number,
  content: string | object,
  domain: Domain = "editor",
  id: number | null = null,
) {
  sqlite.run(
    "INSERT INTO state_snapshots (id, project_id, domain, entity_id, anchor_sequence, payload) VALUES (?, 'p', ?, 'target', ?, ?)",
    [
      id,
      domain,
      sequence,
      typeof content === "string" ? body(content) : JSON.stringify(content),
    ],
  );
}
function generatedBody(
  text: string,
  modified: boolean,
  beatId = "beat",
  bold = false,
) {
  return {
    type: "doc",
    content: [
      {
        type: "generatedProseBlock",
        attrs: { beatId, modified },
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text,
                ...(bold ? { marks: [{ type: "bold" }] } : {}),
              },
            ],
          },
        ],
      },
    ],
  };
}
async function replay(events: ChangeEvent[], domain: Domain = "editor") {
  load.mockResolvedValue(events);
  const plan = await buildCompositeTimelapsePlan({ projectId: "p" });
  const key = `${domain === "editor" ? "scene" : domain}:target`;
  return { plan, key, cursor: plan.cursors.get(key)! };
}

describe("composite checkpoint replay", () => {
  it.each(["codex.renamePropagate", "codex.renameUndo"])(
    "%s の通知を足しても字幕・表示先・置換後の編集は変わらない",
    async (opType) => {
      snapshot(0, "元");
      snapshot(2, "更新版");
      const rename = {
        ...event(2, opType, "codex"),
        entityType:
          opType === "codex.renameUndo" ? "codex_rename" : "codex_entry",
      };
      const notices = [
        event(3, "entry.update", "codex"),
        {
          ...event(4, "scene.content_update"),
          entityType: "tree_batch",
          payload: '{"via":"codexRename"}',
        },
        {
          ...event(5, "tree.node.patch"),
          domain: "tree",
          entityType: "tree_node",
        },
      ].map((row) => ({ ...row, timestamp: rename.timestamp }));
      for (const row of [rename, ...notices])
        expect(formatEventCaption(row)).toBeNull();
      const first = step(1, 2, "一");
      const last = step(6, 4, "二");
      const original = await replay([first, rename, last]);
      const { cursor, plan, key } = await replay([
        first,
        rename,
        ...notices,
        last,
      ]);
      expect(plan.frameCaptions).toEqual(original.plan.frameCaptions);
      expect([...plan.cursors.keys()]).toEqual([key]);
      expect(pickRenderTarget(plan.events, 5, plan.cursors, null)).toBe(key);
      cursor.applyUntil(5);
      expect(cursor.doc.textContent).toBe("更新版");
      cursor.applyUntil(6);
      expect(cursor.failure).toBeNull();
      expect(cursor.doc.textContent).toBe("更新版二");
    },
  );

  it.each(["editor", "codex", "snippet"] as const)(
    "%s starts with the body before three ordinary saves and keeps all three edits",
    async (domain) => {
      snapshot(0, "古い", domain);
      snapshot(1, "元", domain);
      snapshot(3, "元一", domain);
      snapshot(5, "元一二", domain);
      snapshot(7, "元一二三", domain);
      const { plan, key, cursor } = await replay(
        [
          event(1, "body.create", domain),
          step(2, 2, "一", domain),
          event(3, "body.save", domain),
          step(4, 3, "二", domain),
          event(5, "body.save", domain),
          step(6, 4, "三", domain),
          event(7, "body.save", domain),
        ],
        domain,
      );
      expect(plan.schedule[0]).toBe(1);
      cursor.applyUntil(plan.schedule[0]);
      expect(cursor.doc.textContent).toBe("元");
      expect(pickRenderTarget(plan.events, 1, plan.cursors, null)).toBeNull();
      expect(pickRenderTarget(plan.events, 2, plan.cursors, null)).toBe(key);
      for (const [sequence, text] of [
        [2, "元一"],
        [4, "元一二"],
        [7, "元一二三"],
      ] as const) {
        cursor.applyUntil(sequence);
        expect(cursor.doc.textContent).toBe(text);
      }
      expect(cursor.appliedSteps).toBe(3);
    },
  );

  it.each([
    ["AI の適用", "scene-body.save", "editor"],
    ["版の復元", "content.restore", "editor"],
    ["一括の改名", "codex.renamePropagate", "codex"],
  ] as const)(
    "%sの控えで本文を差し替え、その後の差分を当てる",
    async (_name, opType, domain) => {
      snapshot(0, "元");
      snapshot(2, "元一");
      snapshot(3, "更新版");
      snapshot(4, "更新版二");
      const { cursor } = await replay([
        step(1, 2, "一"),
        event(2, "scene-body.save"),
        event(3, opType, domain),
        step(4, 4, "二"),
      ]);
      cursor.applyUntil(2);
      expect(cursor.doc.textContent).toBe("元一");
      cursor.applyUntil(3);
      expect(cursor.doc.textContent).toBe("更新版");
      expect(cursor.appliedSteps).toBe(1);
      cursor.applyUntil(4);
      expect(cursor.doc.textContent).toBe("更新版二");
      expect(cursor.appliedSteps).toBe(2);
    },
  );

  it("replays public-release steps after a lone genesis snapshot, then handles an import/restore", async () => {
    snapshot(0, "旧");
    const steps = [step(1, 2, "一"), step(2, 3, "二")];
    const original = await replay(steps);
    expect(original.cursor.doc.textContent).toBe("旧");
    original.cursor.applyUntil(2);
    expect(original.cursor.doc.textContent).toBe("旧一二");
    expect(original.cursor.appliedSteps).toBe(2);

    snapshot(3, "新本文");
    const { cursor } = await replay([
      ...steps,
      event(3, "content.restore"),
      step(4, 4, "三"),
    ]);
    cursor.applyUntil(2);
    expect(cursor.doc.textContent).toBe("旧");
    expect(cursor.appliedSteps).toBe(0);
    cursor.applyUntil(3);
    expect(cursor.doc.textContent).toBe("新本文");
    cursor.applyUntil(4);
    expect(cursor.doc.textContent).toBe("新本文三");
    expect(cursor.appliedSteps).toBe(1);
  });

  it.each([1, 4])(
    "applies filtered project restores in order on the last scene frame (%i frames)",
    async (fps) => {
      snapshot(0, "元");
      snapshot(2, "元一");
      snapshot(4, "復元一");
      snapshot(5, "復元二");
      load.mockResolvedValue([
        step(1, 2, "一"),
        event(2, "scene-body.save"),
        event(3, "scene-body.save"),
        ...[4, 5].map((sequence) => ({
          ...event(sequence, "project.snapshot.restore"),
          domain: "revision",
          sceneId: null,
          entityType: "project_snapshot",
          entityId: `snapshot-${sequence}`,
        })),
      ]);
      const plan = await buildCompositeTimelapsePlan({
        projectId: "p",
        sceneId: "target",
        fps,
        targetDurationSec: 1,
      });
      const cursor = plan.cursors.get("scene:target")!;
      expect(plan.schedule).toHaveLength(fps);
      if (fps > 1) {
        cursor.applyUntil(2);
        expect(cursor.doc.textContent).toBe("元一");
      }
      cursor.applyUntil(plan.schedule.at(-1)!);
      expect(cursor.doc.textContent).toBe("復元二");
      expect(cursor.appliedSteps).toBe(1);
    },
  );

  it.each([
    ["modified only", "元一", "beat", false, 1],
    ["text", "別", "beat", false, 0],
    ["marks", "元一", "beat", true, 0],
    ["beatId", "元一", "other-beat", false, 0],
  ] as const)(
    "checks generated prose edits against the saved body (%s)",
    async (_difference, savedText, beatId, bold, appliedSteps) => {
      snapshot(0, generatedBody("元", false));
      const saved = generatedBody(savedText, true, beatId, bold);
      snapshot(2, saved);
      const { cursor } = await replay([
        step(1, 3, "一"),
        event(2, "scene-body.save"),
      ]);
      cursor.applyUntil(1);
      expect(cursor.doc.textContent).toBe(appliedSteps ? "元一" : "元");
      expect(cursor.appliedSteps).toBe(appliedSteps);
      cursor.applyUntil(2);
      expect(cursor.doc.textContent).toBe(savedText);
      if (!appliedSteps) expect(cursor.doc.toJSON()).toEqual(saved);
    },
  );

  it("drops an entire unverified gap and holds the last body through a bad tail edit", async () => {
    snapshot(0, "元");
    snapshot(2, "元一");
    snapshot(6, "回復済");
    const { cursor } = await replay([
      step(1, 2, "一"),
      event(2, "scene-body.save"),
      step(3, 3, "見せない"),
      step(5, 99, "欠落"),
      event(6, "scene-body.save"),
      step(7, 4, "後"),
      step(8, 99, "欠落"),
      step(9, 1, "当てない"),
    ]);
    for (const sequence of [3, 5]) {
      cursor.applyUntil(sequence);
      expect(cursor.doc.textContent).toBe("元一");
      expect(cursor.appliedSteps).toBe(1);
    }
    cursor.applyUntil(6);
    expect(cursor.doc.textContent).toBe("回復済");
    cursor.applyUntil(9);
    expect(cursor.doc.textContent).toBe("回復済後");
    expect(cursor.appliedSteps).toBe(2);
    expect(cursor.failure).toBeNull();
  });

  it.each([false, true])(
    "enforces the reset floor (snapshot at reset: %s)",
    async (hasBoundary) => {
      resetSequence.mockResolvedValue(5);
      snapshot(4, "消去前");
      if (hasBoundary) snapshot(5, "再開");
      const { cursor } = await replay([step(6, hasBoundary ? 3 : 1, "新")]);
      expect(cursor.doc.textContent).toBe(hasBoundary ? "再開" : "");
      cursor.applyUntil(6);
      expect(cursor.doc.textContent).toBe(hasBoundary ? "再開新" : "新");
    },
  );

  it.each([0, 1])(
    "holds the snapshot at %i when no edit can be applied",
    async (anchor) => {
      snapshot(anchor, "控えの本文");
      const { cursor } = await replay([
        step(1, 99, "範囲外"),
        step(2, 99, "範囲外"),
      ]);
      cursor.applyUntil(2);
      expect(cursor.doc.textContent).toBe("控えの本文");
      expect(cursor.appliedSteps).toBe(0);
      expect(cursor.failure).toBeNull();
    },
  );

  it("reads up to 32 snapshots at a time and resumes at the next id for a tied anchor", async () => {
    snapshot(0, "元", "editor", 1);
    for (let sequence = 1; sequence <= 31; sequence += 1) {
      snapshot(sequence, "元一", "editor", sequence + 1);
    }
    snapshot(31, "境目", "editor", 33);
    snapshot(31, "境目後", "editor", 34);
    snapshot(31, "別の対象", "codex", 35);
    const { cursor } = await replay([
      step(1, 2, "一"),
      event(31, "content.restore"),
      step(32, 4, "追"),
    ]);
    expect(select.mock.results.map(({ value }) => value?.length)).toEqual([
      32, 2,
    ]);
    expect(select.mock.calls.map(([, params]) => params.at(-1))).toEqual([
      32, 32,
    ]);
    cursor.applyUntil(30);
    expect(cursor.doc.textContent).toBe("元一");
    cursor.applyUntil(31);
    expect(cursor.doc.textContent).toBe("境目後");
    cursor.applyUntil(32);
    expect(cursor.doc.textContent).toBe("境目後追");
    expect(cursor.appliedSteps).toBe(2);
  });

  it("keeps snapshot-only targets outside body replay", async () => {
    snapshot(1, "控え");
    load.mockResolvedValue([event(1, "content.restore")]);
    const plan = await buildCompositeTimelapsePlan({ projectId: "p" });
    expect(plan.cursors.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });
});
