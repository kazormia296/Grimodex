import { describe, expect, it, vi } from "vitest";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { deriveSceneBodySnapshot } from "@/features/editor/sceneBodySnapshot";
import { useTreeStore } from "./treeStore";
import { getCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { db } from "@/db/client";
import { projects, treeNodes } from "@/db/schema";
import { getNode, saveSceneBeatsOnly, saveSceneContent } from "./api";

describe("未配置ビートの一覧と番号", () => {
  it("空欄を飛ばした先頭 8 件を同じ順で残し、同じ 60 字でも区別する", () => {
    const prefix = "x".repeat(60);
    const beats = Array.from({ length: 10 }, (_, i) => ({
      id: `beat-${i}`,
      beatType: "free" as const,
      pov: null,
      collapsed: false,
      content: [{ text: i === 1 ? " \t" : prefix + i }],
    }));
    const snapshot = deriveSceneBodySnapshot(
      {
        descendants: vi.fn(),
        toJSON: () => ({ type: "doc" }),
        content: { size: 0 },
      } as unknown as ProseMirrorNode,
      beats,
    );
    expect(snapshot.unplacedBeatPreview).toBe(
      JSON.stringify(Array(8).fill(prefix)),
    );
    expect(snapshot).toHaveProperty(
      "unplacedBeatIds",
      [0, 2, 3, 4, 5, 6, 7, 8].map((i) => `beat-${i}`),
    );
  });

  it("本文保存とビートだけの保存は番号を返すが、DB の一覧には文字列だけを書く", async () => {
    const projectId = getCurrentProjectId();
    const id = "beat-test-scene";
    await db
      .insert(projects)
      .values({ id: projectId, title: projectId })
      .onConflictDoNothing();
    await db.insert(treeNodes).values({ id, projectId, nodeType: "scene" });
    const unplacedBeatsDoc = JSON.stringify([
      { id: "skip", content: [] },
      { id: "b", content: [{ text: "value" }] },
    ]);
    const expected = {
      unplacedBeatPreview: '["value"]',
      unplacedBeatIds: ["b"],
    };
    const first = await saveSceneContent(id, {
      projectId,
      content: "{}",
      unplacedBeatsDoc,
    });
    const second = await saveSceneBeatsOnly(id, {
      projectId,
      unplacedBeatsDoc,
      baseVersion: first.contentVersion,
    });
    expect(await getNode(id)).toMatchObject({
      unplacedBeatsDoc,
      unplacedBeatPreview: expected.unplacedBeatPreview,
    });
    expect(first).toMatchObject(expected);
    expect(second).toMatchObject(expected);
  });

  it("同じ表示でも番号が変われば一度で通知し、配置済みだけの更新では維持する", () => {
    const { setNodePreview } = useTreeStore.getState();
    const unplaced = '["same","same"]';
    const preview = () => useTreeStore.getState().nodePreviews.s;
    setNodePreview("s", { unplaced });
    const calls = vi.fn(() => preview());
    const stop = useTreeStore.subscribe(calls);
    try {
      for (const unplacedBeatIds of [
        ["A", "B"],
        ["B", "A"],
        ["B", "A"],
      ]) {
        const next = { unplaced, unplacedBeatIds };
        setNodePreview("s", next);
      }
      expect(calls).toHaveBeenCalledTimes(2);
      expect(calls.mock.results.map(({ value }) => value)).toEqual([
        { placed: null, unplaced, unplacedBeatIds: ["A", "B"] },
        { placed: null, unplaced, unplacedBeatIds: ["B", "A"] },
      ]);
      setNodePreview("s", { placed: '["placed"]' });
      expect(preview()).toHaveProperty("unplacedBeatIds", ["B", "A"]);
      setNodePreview("s", { unplaced });
      expect(preview()).not.toHaveProperty(
        "unplacedBeatIds",
        expect.any(Array),
      );
    } finally {
      stop();
    }
  });
});
