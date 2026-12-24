import type { Database } from "sql.js";

/*
 * ブラウザ用モックの sample 場面に、製品の作成と同じ scope の行（registry と binding）を入れる。
 *
 * 製品では sample_seed.rs が ensure_scene_scope_binding_in_tx（UnknownRepairOrRestore）で
 * 行を作る。registry は同じ呼び出しの中で作られる。ここでは、同じ列・同じ値・同じ digest を写す。
 * 正本は次の Rust：
 * - grimodex-core/src/narrative_scene_scope.rs（契約 ID、serde の形、source_token）
 * - grimodex-core/src/canonical_json.rs（正準 JSON：キーは UTF-16 順、空白なし、digest は sha256:）
 * - grimodex-db/src/narrative_extraction/scene_scope.rs（initial_registry、registry_source_token、
 *   default_query_identity、default_material_constraint、ensure_scene_scope_binding_in_tx）
 *
 * 同期の SHA-256 を持つのは、この seed が同期の呼び出しの中にあり、非同期に変えると呼び出し側まで
 * 広がるため。値の一致は sceneScopeSeed.test.ts で Rust の出力と照合する。
 */

const SCOPE_CONTRACT_ID = "narrative-scene-scope/1";
const REGISTRY_CONTRACT_ID = "narrative-scene-scope-registry/1";
const MAIN_LINE_TIMELINE_REF = "timeline:main";
const MAIN_LINE_WORLDLINE_REF = "worldline:prime";
const MAIN_LINE_LAYER_REF = "layer:manuscript";

/** Unknown の binding の既定値（default_query_identity / default_material_constraint と同じ）。serde の宣言順で書く。 */
const UNRESOLVED_AXIS = {
  kind: "unresolved",
  reason: "legacy-axis-unknown",
} as const;
const DEFAULT_QUERY_IDENTITY = {
  timeline: UNRESOLVED_AXIS,
  worldline: UNRESOLVED_AXIS,
  narrativeLayer: UNRESOLVED_AXIS,
} as const;
const DEFAULT_MATERIAL_CONSTRAINT = {
  timeline: { kind: "any" },
  worldline: { kind: "any" },
  narrativeLayer: { kind: "any" },
} as const;
const READER = { kind: "reader" } as const;

/** 値の正準 JSON：オブジェクトのキーは UTF-16 順、空白なし（canonical_json.rs と同じ）。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** UTF-8 文字列の SHA-256（小文字 16 進）。既知の値との照合に使う。 */
export function sha256Hex(text: string): string {
  return toHex(sha256(new TextEncoder().encode(text)));
}

/** 正準 JSON の sha256 digest（"sha256:" + 小文字 16 進）。 */
export function canonicalJsonSha256Digest(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

/** production の registry_source_token(registry, 1) と同じ式。 */
export function registrySourceToken(registry: {
  registryVersion: string;
  timelineRefs: readonly string[];
  worldlineRefs: readonly string[];
  narrativeLayerRefs: readonly string[];
}): string {
  return canonicalJsonSha256Digest({
    contractId: REGISTRY_CONTRACT_ID,
    registry,
    version: 1,
  });
}

export interface SceneScopeBindingInput {
  projectId: string;
  sceneId: string;
  sceneIncarnationId: string;
  updatedAt: string;
  version?: number;
}

/** production の narrative_scene_scope::source_token と同じ式（Unknown の既定値）。 */
export function sceneScopeBindingSourceToken(
  registry: Parameters<typeof registrySourceToken>[0],
  input: SceneScopeBindingInput,
): string {
  return canonicalJsonSha256Digest({
    contractId: SCOPE_CONTRACT_ID,
    registry,
    projectId: input.projectId,
    sceneId: input.sceneId,
    sceneIncarnationId: input.sceneIncarnationId,
    compatibilityMarker: "unknown",
    queryIdentity: DEFAULT_QUERY_IDENTITY,
    materialConstraint: DEFAULT_MATERIAL_CONSTRAINT,
    knowledgeHolder: READER,
    audience: READER,
    version: input.version ?? 1,
    updatedAt: input.updatedAt,
  });
}

/** main 線の registry（initial_registry と同じ）。 */
export function initialSceneScopeRegistry() {
  return {
    registryVersion: REGISTRY_CONTRACT_ID,
    timelineRefs: [MAIN_LINE_TIMELINE_REF],
    worldlineRefs: [MAIN_LINE_WORLDLINE_REF],
    narrativeLayerRefs: [MAIN_LINE_LAYER_REF],
  };
}

/**
 * 場面に registry と binding を入れる（ensure_scene_scope_binding_in_tx の UnknownRepairOrRestore と同じ列・値）。
 * 製品の新規作成（NewSceneInheritProjectDefault）も、作品に既定が無ければ同じ値になる。モックには既定の機能が
 * 無いので、既定を持つ作品の値はここでは再現しない。registry は最初の呼び出しで一度だけ作る（ON CONFLICT DO NOTHING）。
 */
export function seedSceneScopeBindings(
  db: Database,
  projectId: string,
  sceneIds: readonly string[],
  updatedAt: string,
  version = 1,
): void {
  const registry = initialSceneScopeRegistry();
  db.run(
    `INSERT INTO narrative_scope_registries (
        project_id, registry_version, timeline_refs_json, worldline_refs_json,
        narrative_layer_refs_json, version, source_token, updated_at
     ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(project_id) DO NOTHING`,
    [
      projectId,
      registry.registryVersion,
      JSON.stringify(registry.timelineRefs),
      JSON.stringify(registry.worldlineRefs),
      JSON.stringify(registry.narrativeLayerRefs),
      registrySourceToken(registry),
      updatedAt,
    ],
  );
  for (const sceneId of sceneIds) {
    const sceneIncarnationId = crypto.randomUUID();
    db.run(
      `INSERT INTO narrative_scene_scope_bindings (
          project_id, scene_id, scene_incarnation_id, compatibility_marker,
          query_identity_json, material_constraint_json, knowledge_holder_json,
          audience_json, version, source_token, updated_at
       ) VALUES (?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, scene_id) DO NOTHING`,
      [
        projectId,
        sceneId,
        sceneIncarnationId,
        JSON.stringify(DEFAULT_QUERY_IDENTITY),
        JSON.stringify(DEFAULT_MATERIAL_CONSTRAINT),
        JSON.stringify(READER),
        JSON.stringify(READER),
        version,
        sceneScopeBindingSourceToken(registry, {
          version,
          projectId,
          sceneId,
          sceneIncarnationId,
          updatedAt,
        }),
        updatedAt,
      ],
    );
  }
}

// --- SHA-256（FIPS 180-4）。外部依存を増やさないための同期実装。 ---

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256(message: Uint8Array): Uint8Array {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLength = message.length * 8;
  const padded = new Uint8Array(Math.ceil((message.length + 9) / 64) * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(padded.length - 4, bitLength >>> 0);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]);
  return out;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}
