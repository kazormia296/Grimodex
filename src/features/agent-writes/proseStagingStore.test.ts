import { expect, it } from "vitest";
import { useProseStagingStore } from "./proseStagingStore";

it("maintains one pending proposal and an independent resurface request", () => {
  const store = useProseStagingStore.getState();
  const first = {
    stagingId: "1",
    sceneId: "a",
    text: "",
    mode: "append",
  } as const;
  const second = { ...first, stagingId: "2", sceneId: "b" };
  expect(store.pending).toBeNull();
  store.enqueue(first);
  expect(useProseStagingStore.getState().pending).toBe(first);
  store.enqueue(second);
  expect(useProseStagingStore.getState().pending).toBe(second);
  store.requestResurface(first.sceneId);
  store.clear();
  expect(useProseStagingStore.getState()).toMatchObject({
    pending: null,
    resurfaceNonce: store.resurfaceNonce + 1,
    resurfaceSceneId: first.sceneId,
  });
});
