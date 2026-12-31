import { readFileSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatContextPreparationComposition } from "@/application/composition/chatContextPreparationComposition";
import { LEGACY_READ_PROJECTS } from "@/features/chat/agent/__fixtures__/legacyReadSeed";
import {
  bindLegacyReadHarnessPorts,
  seedLegacyReadFixture,
  setLegacyReadWorld,
} from "@/features/chat/agent/legacyReadHarness.testSupport";
import { legacyReadInvokeBridge as bridge } from "@/features/chat/agent/legacyReadInvokeBridge.testSupport";
import { useChatStore } from "@/features/chat/chatStore";
import { usePhaseStore } from "@/features/codex/phaseStore";
import type { SemanticSearchHit } from "@/features/semantic-search/api";
import { getNode } from "@/features/tree/api";
import { useTreeStore } from "@/features/tree/treeStore";
import { prosemirrorToText } from "@/lib/prosemirror";
import { invoke } from "@/lib/tauri";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { registerChatContextPreparation } from "./chatContextPreparation";

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  const { legacyReadInvokeBridge } =
    await import("@/features/chat/agent/legacyReadInvokeBridge.testSupport");
  legacyReadInvokeBridge.bindActual(actual.invoke);
  return { ...actual, invoke: legacyReadInvokeBridge.invoke };
});

vi.mock("tiktoken/lite/tiktoken_bg.wasm?url", () => {
  const wasm = readFileSync(
    new URL(
      "../../../node_modules/tiktoken/lite/tiktoken_bg.wasm",
      import.meta.url,
    ),
  );
  return { default: `data:application/wasm;base64,${wasm.toString("base64")}` };
});

async function indexedScene(sceneId: string): Promise<SemanticSearchHit> {
  const scene = await getNode(sceneId);
  if (!scene?.content) throw new Error(`場面の本文がありません: ${sceneId}`);
  const chunkText = prosemirrorToText(scene.content).trimEnd();
  return {
    sceneId,
    sceneTitle: scene.title,
    chunkText,
    charStart: 0,
    charEnd: [...chunkText].length,
    score: 0.95,
    dialogueRatio: 0,
    indexKey: {
      sceneId,
      modelId: "m",
      embeddingDim: 2,
      chunkerVersion: "v1",
      contentHash: "a".repeat(64),
    },
  };
}

it("場面の文脈には準備を始めた作業場の想起だけを含める", async () => {
  onTestFinished(
    registerChatContextPreparation(chatContextPreparationComposition),
  );
  onTestFinished(() => {
    bridge.reset();
    setCurrentWorkspaceIdentity(null);
    useChatStore.setState(useChatStore.getInitialState(), true);
    useTreeStore.setState(useTreeStore.getInitialState(), true);
    usePhaseStore.setState(usePhaseStore.getInitialState(), true);
  });
  bindLegacyReadHarnessPorts({
    executeRun: (sql, params) =>
      invoke("db_execute", { sql, params, method: "run" }),
    setTreeState: (state) => useTreeStore.setState(state),
    setPhaseState: (state) => usePhaseStore.setState(state),
  });
  await seedLegacyReadFixture();
  const projectId = LEGACY_READ_PROJECTS.big;
  const activeSceneId = "b-s1";
  await setLegacyReadWorld({ projectId, activeSceneId });
  useChatStore.setState({ activeProjectId: projectId, activeSceneId });

  // 作品と現在の場面を共通にし、埋め込み検索の索引だけを作業場ごとに替える。
  const a = { path: "/a", openRevision: 1 };
  const b = { path: "/b", openRevision: 1 };
  const hitA = await indexedScene("b-s2");
  const hitB = await indexedScene("b-s3");
  const indexes = new Map([
    [a.path, hitA],
    [b.path, hitB],
  ]);
  bridge.override("semantic_search", (args) => {
    const hit = indexes.get(String(args?.expectedWorkspacePath));
    if (!hit) throw new Error("索引の作業場が不明です");
    return args?.verify
      ? { sceneIds: [hit.sceneId], messageIds: [], repairSceneIds: [] }
      : [hit];
  });
  const prepare = () =>
    useChatStore.getState().refreshContextLayers({
      purpose: "preview",
      outgoingUserMessage: "続き",
      strict: true,
    });

  setCurrentWorkspaceIdentity(a);
  const same = await prepare();
  expect(same?.prompt).toContain(hitA.chunkText);
  expect(same?.prompt).not.toContain(hitB.chunkText);

  const pending = prepare();
  setCurrentWorkspaceIdentity(b);
  const switched = await pending;
  expect(bridge.calls("semantic_search").at(-1)?.args).toMatchObject({
    expectedWorkspacePath: b.path,
    query: expect.any(String),
  });
  expect(switched?.prompt).not.toContain(hitB.chunkText);
  expect((await prepare())?.prompt).toContain(hitB.chunkText);
});
