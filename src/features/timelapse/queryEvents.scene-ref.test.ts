// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createBrowserMock,
  type PersistentBrowserMock,
} from "@/lib/browser-mock";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock("@/lib/tauri", () => ({ invoke: invokeMock }));
vi.mock("@/features/settings/api", () => ({
  getTimelapseResetSequence: vi.fn(async () => 0),
}));

import { loadProjectChangeEvents } from "./queryEvents";
import { eventsToChainJson } from "./zipExport";
import {
  bytesToHex,
  computeEventHash,
  GENESIS_HASH,
  hexToBytes,
  verifyChain,
} from "./hashChain";

describe("change event scene hash projection", () => {
  let browser: PersistentBrowserMock | undefined;
  afterEach(() => {
    browser?.close();
    browser = undefined;
    invokeMock.mockReset();
  });

  it("reads the recorded hash input for deleted scenes and null scenes", async () => {
    browser = await createBrowserMock({
      allowProtectedWriterTestFixtures: true,
    });
    invokeMock.mockImplementation((command, args) =>
      browser!.invoke(command, args),
    );
    await browser.invoke("db_execute", {
      sql: "INSERT INTO tree_nodes (id, project_id, node_type) VALUES ('gone', 'default-project', 'scene')",
      params: [],
      method: "run",
    });
    const body: Parameters<typeof computeEventHash>[0] = {
      projectId: "default-project",
      sceneId: "gone",
      domain: "editor",
      opType: "step",
      entityType: null,
      entityId: null,
      payload: "{}",
      sessionId: "s",
      sequence: 1,
      timestamp: 1700000000001,
      prevHash: GENESIS_HASH,
    };
    const hash = bytesToHex(await computeEventHash(body));
    const nullSceneBody = {
      ...body,
      sceneId: null,
      sequence: 2,
      timestamp: 1700000000002,
      prevHash: hexToBytes(hash),
    };
    const nullSceneHash = bytesToHex(await computeEventHash(nullSceneBody));
    const insert = async (
      event: Parameters<typeof computeEventHash>[0],
      eventHash: string,
    ) =>
      browser!.invoke("db_execute", {
        sql: "INSERT INTO change_events (project_id, scene_id, domain, op_type, entity_type, entity_id, payload, session_id, sequence, timestamp, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params: [
          event.projectId,
          event.sceneId,
          event.domain,
          event.opType,
          event.entityType,
          event.entityId,
          event.payload,
          event.sessionId,
          event.sequence,
          event.timestamp,
          bytesToHex(event.prevHash),
          eventHash,
        ],
        method: "run",
      });
    await insert(body, hash);
    await insert(nullSceneBody, nullSceneHash);
    await browser.invoke("db_execute", {
      sql: "DELETE FROM tree_nodes WHERE id = 'gone'",
      params: [],
      method: "run",
    });

    const hashed = await loadProjectChangeEvents("default-project");
    const recorded = await loadProjectChangeEvents("default-project", {
      sceneIdSource: "recorded",
    });
    expect(hashed.map(({ sceneId }) => sceneId)).toEqual(["gone", null]);
    expect(recorded.map(({ sceneId }) => sceneId)).toEqual([null, null]);
    const chain = eventsToChainJson(hashed);
    expect((await verifyChain(chain)).ok).toBe(true);
    expect((await verifyChain(eventsToChainJson(recorded))).ok).toBe(false);
  });
});
