import type { NapiBackendLike } from "../shared/ipcContract.js";
import { isRecord } from "./agentToolInputDigest.js";

type Scene = { projectId: string; sceneId: string };
type Write = {
  binding: string | null;
  owner: symbol | null;
  scene?: Scene;
  issued: boolean;
  unknown: boolean;
};

const writes = new Set<Write>();

/** null は受付時に束縛を確定できなかった分。切替時は旧束縛と両方を見る。 */
export function readSceneEditWrites(binding: string | null, scene?: Scene) {
  const counts = { total: 0, issued: 0, unclassified: 0, unknown: 0 };
  for (const write of writes) {
    if (write.binding !== binding) continue;
    if (
      scene &&
      (write.scene?.projectId !== scene.projectId ||
        write.scene.sceneId !== scene.sceneId)
    )
      continue;
    counts.total++;
    if (write.issued) counts.issued++;
    if (!write.scene) counts.unclassified++;
    if (write.unknown) counts.unknown++;
  }
  return counts;
}

export function invalidatePendingSceneEditWrites(binding: string | null) {
  for (const write of writes) {
    if (write.binding === binding && !write.issued) writes.delete(write);
  }
}

function writeMethod(cmd: unknown, args: unknown) {
  if (cmd === "save_scene_body_bundle") return "saveSceneBodyBundle";
  if (cmd === "agent_apply_prose_stage") return "agentApplyProseStage";
  if (cmd === "agent_revert_prose_stage") return "agentRevertProseStage";
  if (
    cmd === "tree_node_patch" &&
    isRecord(args) &&
    isRecord(args.payload) &&
    isRecord(args.payload.patch) &&
    Object.hasOwn(args.payload.patch, "unplacedBeatsDoc")
  )
    return "treeNodePatch";
}

function observe<T>(read: () => T | undefined) {
  try {
    return read() ?? null;
  } catch {
    return null;
  }
}

export function beginSceneEditWrite(
  cmd: unknown,
  args: unknown,
  readBinding: () => string | undefined,
  readOwner: () => symbol | undefined,
) {
  const method = writeMethod(cmd, args);
  if (!method) return;
  const binding = observe(readBinding);
  const owner = observe(readOwner);
  const write: Write = {
    binding,
    owner,
    issued: false,
    unknown: !binding || !owner,
  };
  writes.add(write);
  const release = () => writes.delete(write);
  return {
    finish() {
      if (!write.issued) release();
    },
    wrap(backend: NapiBackendLike | null): NapiBackendLike | null {
      const native = backend?.[method];
      if (!backend || typeof native !== "function") return backend;
      // ipcContract が検証した引数だけを、元の Native インスタンスへ渡す。
      const issue = (payload: unknown) => {
        const target =
          isRecord(payload) && method.startsWith("agent")
            ? payload.body
            : payload;
        let scene: Scene | undefined;
        if (isRecord(target)) {
          const { projectId } = target;
          const sceneId =
            method === "treeNodePatch" ? target.nodeId : target.sceneId;
          if (typeof projectId === "string" && typeof sceneId === "string")
            scene = { projectId, sceneId };
        }
        const current = observe(readBinding);
        const document = observe(readOwner);
        if (!writes.has(write) || write.issued)
          throw new Error("WORKSPACE_SWITCHING");
        // W6 は交替を記録するだけ。旧文書の保存も実決着まで数える。
        write.unknown ||= current !== write.binding || document !== write.owner;
        write.scene = scene;
        write.issued = true;
        try {
          const terminal = native.call(backend, payload);
          // 4 経路とも、この Promise 自体が worker の join を待つ。
          if (terminal instanceof Promise) void terminal.then(release, release);
          else write.unknown = true;
          return terminal;
        } catch (error) {
          write.unknown = true;
          throw error;
        }
      };
      return Object.create(backend, { [method]: { value: issue } });
    },
  };
}
