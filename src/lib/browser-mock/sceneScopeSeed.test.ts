// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserMock, type PersistentBrowserMock } from "../browser-mock";
import {
  initialSceneScopeRegistry,
  registrySourceToken,
  sceneScopeBindingSourceToken,
  sha256Hex,
} from "./sceneScopeSeed";

// grimodex-core の source_token と canonical_json_digest が出した値（固定の入力で一度だけ生成）。
// registry は initial_registry と同じ。binding は Unknown・既定の制約・version 1。
const RUST_REGISTRY_TOKEN =
  "sha256:99b754e92c97ebac501e5fc3c98bd8b00b5f0f0dd05e5894ac1e4e270d45dd8a";
const RUST_BINDING_TOKEN =
  "sha256:b2b6b97e8a2c817e58162fa1bdea1410bf2b8b73916cb910ce08e3a7303c7347";
const RUST_BINDING_INPUT = {
  projectId: "project-golden",
  sceneId: "scene-golden",
  sceneIncarnationId: "00000000-0000-4000-8000-000000000001",
  updatedAt: "2026-12-16T00:00:00.000Z",
};

async function rows(
  mock: PersistentBrowserMock,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const result = await mock.invoke<{ rows: Record<string, unknown>[] }>(
    "db_execute",
    { sql, params, method: "all" },
  );
  return result.rows;
}

describe("scene scope の写し（sceneScopeSeed）", () => {
  it("SHA-256 は既知の値と一致する", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  it("registry と binding の token は Rust の出力と一致する", () => {
    const registry = initialSceneScopeRegistry();
    expect(registrySourceToken(registry)).toBe(RUST_REGISTRY_TOKEN);
    expect(sceneScopeBindingSourceToken(registry, RUST_BINDING_INPUT)).toBe(
      RUST_BINDING_TOKEN,
    );
  });
});

describe("browser mock のサンプル場面の scope", () => {
  let mock: PersistentBrowserMock;

  beforeEach(async () => {
    mock = await createBrowserMock({
      onDatabaseDirty: vi.fn<() => void>(),
      allowProtectedWriterTestFixtures: true,
    });
  });

  afterEach(() => mock.close());

  it("製品の sample_seed と同じ registry と binding を入れ、書込みの読みが binding を見つける", async () => {
    await mock.invoke("seed_sample_workspace", { language: "ja" });

    const scenes = await rows(
      mock,
      "SELECT id, project_id FROM tree_nodes WHERE node_type = 'scene' ORDER BY id",
    );
    expect(scenes).toHaveLength(4);

    const registries = await rows(
      mock,
      `SELECT registry_version, timeline_refs_json, worldline_refs_json,
              narrative_layer_refs_json, version, source_token
         FROM narrative_scope_registries`,
    );
    expect(registries).toEqual([
      {
        registry_version: "narrative-scene-scope-registry/1",
        timeline_refs_json: '["timeline:main"]',
        worldline_refs_json: '["worldline:prime"]',
        narrative_layer_refs_json: '["layer:manuscript"]',
        version: 1,
        source_token: RUST_REGISTRY_TOKEN,
      },
    ]);

    for (const scene of scenes) {
      // 書込みの読み（loadBeatOperationTarget）と同じ結合と条件で読む。
      const [bound] = await rows(
        mock,
        `SELECT b.scene_incarnation_id, b.compatibility_marker,
                b.query_identity_json, b.material_constraint_json,
                b.knowledge_holder_json, b.audience_json, b.version,
                b.source_token, b.updated_at
           FROM tree_nodes tn
           LEFT JOIN narrative_scene_scope_bindings b
             ON b.scene_id = tn.id
            AND b.project_id = tn.project_id
            AND typeof(b.scene_incarnation_id) = 'text'
          WHERE tn.id = ?`,
        [scene.id],
      );
      expect(bound).toBeDefined();
      expect(String(bound.scene_incarnation_id).trim()).not.toBe("");
      expect(bound).toMatchObject({
        compatibility_marker: "unknown",
        query_identity_json:
          '{"timeline":{"kind":"unresolved","reason":"legacy-axis-unknown"},"worldline":{"kind":"unresolved","reason":"legacy-axis-unknown"},"narrativeLayer":{"kind":"unresolved","reason":"legacy-axis-unknown"}}',
        material_constraint_json:
          '{"timeline":{"kind":"any"},"worldline":{"kind":"any"},"narrativeLayer":{"kind":"any"}}',
        knowledge_holder_json: '{"kind":"reader"}',
        audience_json: '{"kind":"reader"}',
        version: 1,
      });
      expect(bound.source_token).toBe(
        sceneScopeBindingSourceToken(initialSceneScopeRegistry(), {
          projectId: scene.project_id as string,
          sceneId: scene.id as string,
          sceneIncarnationId: bound.scene_incarnation_id as string,
          updatedAt: bound.updated_at as string,
        }),
      );
    }
  });
});
