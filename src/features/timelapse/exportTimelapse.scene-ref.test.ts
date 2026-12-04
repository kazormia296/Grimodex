// @vitest-environment happy-dom
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";
import type { ChangeEvent } from "@/db/schema";

const query = vi.hoisted(() => ({ source: "hashed" as "hashed" | "recorded" }));
const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/features/settings/api", () => ({
  getTimelapseResetSequence: vi.fn(async () => 0),
}));
vi.mock("./queryEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./queryEvents")>();
  return {
    ...actual,
    loadProjectChangeEvents: (projectId: string) =>
      actual.loadProjectChangeEvents(projectId, {
        sceneIdSource: query.source,
      }),
  };
});
vi.mock("@/features/editor/extensions", () => ({
  getEditorExtensions: () => [StarterKit],
}));
vi.mock("./renderers/editorRenderer", () => ({ renderDocToCanvas: vi.fn() }));
vi.mock("./chromeRenderer", () => ({
  renderChromeOverlay: vi.fn(),
  renderEmptyFrame: vi.fn(),
}));
vi.mock("./resolveEditorTheme", () => ({ resolveEditorTheme: vi.fn() }));

import { renderChromeOverlay, renderEmptyFrame } from "./chromeRenderer";
import { buildCompositeTimelapsePlan } from "./compositeTimelapse";
import { makeCompositeDrawFrame } from "./exportTimelapse";
import { renderDocToCanvas } from "./renderers/editorRenderer";
import { loadLatestSnapshot } from "./snapshots";

const projectId = "default-project";
const liveId = "live";
const deletedId = "deleted";
const restoredId = "restored-scene:01234567-89ab-4cde-8fab-0123456789ab";
const emptyDoc = JSON.stringify({
  type: "doc",
  content: [{ type: "paragraph" }],
});

describe("scene reference timelapse export", () => {
  let browser: PersistentBrowserMock | undefined;

  afterEach(() => {
    browser?.close();
    browser = undefined;
    invokeMock.mockReset();
    vi.clearAllMocks();
    query.source = "hashed";
  });

  async function setup() {
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    invokeMock.mockImplementation((command, args) =>
      browser!.invoke(command, args),
    );
    const exec = (sql: string, params: unknown[] = []) =>
      browser!.invoke("db_execute", { sql, params, method: "run" });
    for (const id of [liveId, deletedId, restoredId]) {
      await exec(
        "INSERT INTO tree_nodes (id, project_id, node_type, title, content) VALUES (?, ?, 'scene', ?, ?)",
        [id, projectId, id, emptyDoc],
      );
    }
    let sequence = 0;
    const event = async (
      sceneId: string,
      domain: string,
      opType: string,
      payload: string,
      entityType: string | null = "scene",
      entityId: string | null = sceneId,
    ) => {
      sequence += 1;
      await exec(
        `INSERT INTO change_events
          (project_id, scene_id, domain, op_type, entity_type, entity_id, payload,
           session_id, sequence, timestamp, prev_hash, hash, event_uid)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?, ?, '0', 'h', ?)`,
        [
          projectId,
          sceneId,
          domain,
          opType,
          entityType,
          entityId,
          payload,
          sequence,
          sequence * 1000,
          `e${sequence}`,
        ],
      );
      return sequence;
    };
    const step = (from: number, text: string) =>
      JSON.stringify({
        steps: [
          {
            stepType: "replace",
            from,
            to: from,
            slice: { content: [{ type: "text", text }] },
          },
        ],
      });
    await event(liveId, "editor", "doc.step", step(1, "現存"));
    await event(deletedId, "editor", "doc.step", step(6, "削除"));
    await event(
      deletedId,
      "chat",
      "chat.message.add",
      JSON.stringify({ role: "user", text: "削除sceneの会話" }),
      "chat_message",
      "chat-1",
    );
    await exec("DELETE FROM tree_nodes WHERE id = ?", [deletedId]);
    return { event, step };
  }

  async function plan(source: "hashed" | "recorded", sceneId?: string) {
    query.source = source;
    return buildCompositeTimelapsePlan({
      projectId,
      sceneId,
      fps: 20,
      targetDurationSec: 1,
    });
  }

  function draw(
    planValue: Awaited<ReturnType<typeof buildCompositeTimelapsePlan>>,
  ) {
    const drawFrame = makeCompositeDrawFrame({
      plan: planValue,
      ctx: {} as CanvasRenderingContext2D,
      width: 320,
      height: 180,
    });
    for (let i = 0; i < planValue.schedule.length; i += 1) drawFrame(i);
    return {
      docs: vi
        .mocked(renderDocToCanvas)
        .mock.calls.map(([, doc]) => doc.textContent),
      blanks: vi.mocked(renderEmptyFrame).mock.calls.length,
      captions: planValue.frameCaptions,
    };
  }

  it("compares deleted scene identity, captions, and preserves the preceding document on replay failure", async () => {
    await setup();
    const recorded = await plan("recorded");
    const recordedDraw = draw(recorded);
    vi.mocked(renderDocToCanvas).mockClear();
    vi.mocked(renderEmptyFrame).mockClear();
    vi.mocked(renderChromeOverlay).mockClear();
    const hashed = await plan("hashed");
    const hashedDraw = draw(hashed);
    expect({
      sceneCount: recorded.sceneCount,
      frames: recorded.schedule.length,
    }).toEqual({ sceneCount: 1, frames: 20 });
    expect({
      sceneCount: hashed.sceneCount,
      frames: hashed.schedule.length,
    }).toEqual({ sceneCount: 2, frames: 20 });
    expect(recordedDraw.captions).toEqual(hashedDraw.captions);
    expect(hashedDraw.docs).toHaveLength(hashed.schedule.length);
    expect(hashedDraw.docs.every((text) => text === "現存")).toBe(true);
    expect(hashedDraw.blanks).toBe(0);
    expect(recordedDraw.blanks).toBe(0);
  });

  it("replays a deleted scene from its real state snapshot", async () => {
    await setup();
    await browser!.invoke("db_execute", {
      sql: `INSERT INTO state_snapshots
        (project_id, domain, entity_type, entity_id, anchor_sequence, anchor_timestamp, payload, encoding, created_at)
        VALUES (?, 'editor', 'scene', ?, 1, 0, ?, 'json', 0)`,
      params: [
        projectId,
        deletedId,
        JSON.stringify({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "削除前本文" }],
            },
          ],
        }),
      ],
      method: "run",
    });
    query.source = "hashed";
    const value = await buildCompositeTimelapsePlan({
      projectId,
      fps: 20,
      targetDurationSec: 1,
    });
    expect(value.cursors.get(`scene:${deletedId}`)?.failure).toBeNull();
    expect(draw(value).docs).toContain("削除前本文削除");
    expect(
      await loadLatestSnapshot({
        projectId,
        domain: "editor",
        entityId: deletedId,
      }),
    ).not.toBeNull();
  });

  it("holds the last successfully rendered document after a live-scene failure", async () => {
    const { event, step } = await setup();
    await event(liveId, "editor", "doc.step", step(3, "次"));
    await event(liveId, "editor", "doc.step", step(99, "範囲外"));
    const value = await plan("recorded");
    const result = draw(value);
    expect(result.docs.at(-1)).toBe("現存次");
    expect(result.docs.slice(-2)).toEqual(["現存次", "現存次"]);
    expect(result.blanks).toBe(0);
  });

  it("draws an empty frame when the first document replay fails", async () => {
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    invokeMock.mockImplementation((command, args) =>
      browser!.invoke(command, args),
    );
    await browser.invoke("db_execute", {
      sql: "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('first-fail', ?, 'scene')",
      params: [projectId],
      method: "run",
    });
    await browser!.invoke("db_execute", {
      sql: `INSERT INTO change_events
        (project_id, scene_id, domain, op_type, entity_type, entity_id, payload, session_id, sequence, timestamp, prev_hash, hash, event_uid)
        VALUES (?, ?, 'editor', 'doc.step', 'scene', ?, ?, 'test', 4, 4000, '0', 'h', 'first-failure')`,
      params: [
        projectId,
        "first-fail",
        "first-fail",
        JSON.stringify({
          steps: [
            {
              stepType: "replace",
              from: 99,
              to: 99,
              slice: { content: [{ type: "text", text: "bad" }] },
            },
          ],
        }),
      ],
      method: "run",
    });
    const value = await plan("hashed");
    draw(value);
    expect(renderEmptyFrame).toHaveBeenCalled();
  });

  it("filters deleted-scene chat from a scene-specific export according to the selected identity source", async () => {
    await setup();
    const recorded = await plan("recorded", liveId);
    const hashed = await plan("hashed", liveId);
    expect(
      recorded.events.some((row: ChangeEvent) => row.domain === "chat"),
    ).toBe(true);
    expect(
      hashed.events.some((row: ChangeEvent) => row.domain === "chat"),
    ).toBe(false);
  });

  it("counts restored and pre-restore scene ids as separate scenes", async () => {
    const { step } = await setup();
    await browser!.invoke("db_execute", {
      sql: `INSERT INTO change_events
        (project_id, scene_id, domain, op_type, entity_type, entity_id, payload, session_id, sequence, timestamp, prev_hash, hash, event_uid)
        VALUES (?, ?, 'editor', 'doc.step', 'scene', ?, ?, 'test', 10, 10000, '0', 'h', 'restored-step')`,
      params: [projectId, restoredId, restoredId, step(1, "復元")],
      method: "run",
    });
    const value = await plan("hashed");
    expect(value.sceneCount).toBe(3);
    expect(value.cursors.has(`scene:${restoredId}`)).toBe(true);
    expect(value.cursors.has(`scene:${deletedId}`)).toBe(true);
  });
});
