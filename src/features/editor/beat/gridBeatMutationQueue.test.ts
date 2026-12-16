import { afterEach, describe, expect, it } from "vitest";
import {
  _resetGridBeatMutationQueueForTests,
  isBeatWriting,
  withBeatWriting,
} from "./gridBeatMutationQueue";

afterEach(() => {
  _resetGridBeatMutationQueueForTests();
});

/** 完了を外から決める書込み。finish を呼ぶまで終わらない。 */
function startWrite(sceneId: string, beatId: string) {
  let resolveWrite: () => void = () => undefined;
  const done = withBeatWriting(
    sceneId,
    beatId,
    () =>
      new Promise<void>((resolve) => {
        resolveWrite = resolve;
      }),
  );
  return { done, finish: () => resolveWrite() };
}

describe("書込みの印（withBeatWriting・isBeatWriting）", () => {
  it("書き終わるまで印が残り、終われば外れる", async () => {
    const write = startWrite("s1", "b1");
    expect(isBeatWriting("s1", "b1")).toBe(true);
    write.finish();
    await write.done;
    expect(isBeatWriting("s1", "b1")).toBe(false);
  });

  it("同じ番号の書込みが重なれば、両方が終わるまで印は残る", async () => {
    const first = startWrite("s1", "b1");
    const second = startWrite("s1", "b1");
    first.finish();
    await first.done;
    expect(isBeatWriting("s1", "b1")).toBe(true);
    second.finish();
    await second.done;
    expect(isBeatWriting("s1", "b1")).toBe(false);
  });

  it("試験の後始末（reset）は、書込みが終わっていなくても印を消す", () => {
    void startWrite("s1", "b1");
    expect(isBeatWriting("s1", "b1")).toBe(true);
    _resetGridBeatMutationQueueForTests();
    expect(isBeatWriting("s1", "b1")).toBe(false);
  });
});
