import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changeUiLanguage } from "@/lib/i18n";
import { IpcInvokeError } from "@/lib/tauri";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const {
  mockReadExternalFile,
  mockGetExternalFileMtime,
  mockWriteExternalFile,
  mockSaveSceneContent,
  mockUpdateNode,
  mockGetNode,
} = vi.hoisted(() => ({
  mockGetNode: vi.fn().mockResolvedValue(undefined),
  mockReadExternalFile: vi.fn(),
  mockGetExternalFileMtime: vi.fn(),
  mockWriteExternalFile: vi.fn(),
  mockSaveSceneContent: vi.fn().mockResolvedValue({ placedBeatPreview: null }),
  mockUpdateNode: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./api", () => ({
  readExternalFile: mockReadExternalFile,
  getExternalFileMtime: mockGetExternalFileMtime,
  writeExternalFile: mockWriteExternalFile,
}));

vi.mock("@/features/tree/api", () => ({
  saveSceneContent: mockSaveSceneContent,
  updateNode: mockUpdateNode,
  getNode: mockGetNode,
}));

vi.mock("@/features/semantic-search/scheduler", () => ({
  scheduleSceneIndex: vi.fn(),
}));

vi.mock("./markdownBridge", () => {
  // 実際の変換と同じ形：表示用の読みは描画できない本文を空の行にし、書き戻しの読みは投げる。
  const toMarkdown = (json: string) => {
    const doc = JSON.parse(json) as {
      content?: Array<{ content?: Array<{ text?: string }> }>;
    };
    return doc.content?.[0]?.content?.[0]?.text ?? "";
  };
  return {
    pmJsonToMarkdown: (json: string) => {
      try {
        return toMarkdown(json);
      } catch {
        return "\n";
      }
    },
    pmJsonToMarkdownForWrite: (json: string) => toMarkdown(json),
  };
});

import {
  forgetDiskContents,
  isKnownDiskContent,
  rememberDiskContent,
} from "./diskContentBaseline";
import { useExternalRootStore } from "./externalRootStore";
import { discardQuiescenceProviders } from "@/lib/quiescenceProviders";
import {
  _resetWriteBackTimers,
  cancelWriteBack,
  flushAllWriteBacksStrict,
  flushWriteBacksForScenes,
  hasDiscardedWriteBack,
  hasPendingWriteBack,
  scheduleWriteBack,
} from "./writeBack";

describe("writeBack mute", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    forgetDiskContents();
    mockReadExternalFile.mockReset().mockResolvedValue("");
    mockGetExternalFileMtime.mockReset().mockResolvedValue(mtime);
    mockWriteExternalFile.mockReset().mockResolvedValue(writtenAt);
    mockSaveSceneContent.mockReset().mockResolvedValue({
      placedBeatPreview: null,
    });
    mockUpdateNode.mockReset().mockResolvedValue(undefined);
    useExternalRootStore.setState({ mutedWrites: [], conflicts: [] });
    _resetWriteBackTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetWriteBackTimers();
  });

  const sceneId = "scene-1";
  const uri = "external-root://root-1/chapter/01.md";
  const mtime = "2026-05-24T12:00:00.000Z";
  const writtenAt = "2026-05-24T12:00:05.000Z";
  const save = (text: string) =>
    scheduleWriteBack(
      sceneId,
      uri,
      JSON.stringify({ content: [{ content: [{ text }] }] }),
    );
  const conflict = (incomingContent: string) => ({
    sceneId,
    rootId: "root-1",
    relPath: "chapter/01.md",
    incomingContent,
    incomingMtime: mtime,
  });

  it.each(["現在の控え", "走査用の古い控え", "控えなし"])(
    "%s：外の本文と更新日時を競合に残し、下書きを保つ",
    async (state) => {
      const disk = "external\r\n";
      if (state === "走査用の古い控え") rememberDiskContent(sceneId, uri, disk);
      if (state !== "控えなし") rememberDiskContent(sceneId, uri, "old\n");
      mockReadExternalFile.mockResolvedValue(disk);
      save("local");
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().mutedWrites).toEqual([]);
      expect(useExternalRootStore.getState().conflicts).toEqual([
        conflict(disk),
      ]);
      expect(hasPendingWriteBack(sceneId)).toBe(true);
      expect(isKnownDiskContent(sceneId, uri, "local")).toBe(false);
    },
  );

  it("書いた後は、書いた file の時刻を場面に覚える", async () => {
    rememberDiskContent(sceneId, uri, "");
    save("local");
    await flushAllWriteBacksStrict();
    expect(mockUpdateNode).toHaveBeenCalledExactlyOnceWith(sceneId, {
      sourceMtime: writtenAt,
    });
  });

  it("改行を揃えて照合し、次の保存では前の書込みを控えにする", async () => {
    let disk = "old\r\n";
    rememberDiskContent(sceneId, uri, "old\n");
    mockReadExternalFile.mockImplementation(async () => disk);
    mockWriteExternalFile.mockImplementation(async (_root, _path, text) => {
      disk = text;
    });
    for (const text of ["first", "second"]) {
      const expectedContent = disk;
      save(text);
      await flushAllWriteBacksStrict();
      expect(mockWriteExternalFile).toHaveBeenLastCalledWith(
        "root-1",
        "chapter/01.md",
        text,
        expectedContent,
      );
      expect(disk).toBe(text);
    }
    expect(mockReadExternalFile).toHaveBeenCalledTimes(2);
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  it("控えが無くても書く本文と同じなら書き戻す", async () => {
    mockReadExternalFile.mockResolvedValue("local");
    save("local");
    await flushAllWriteBacksStrict();
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(useExternalRootStore.getState().conflicts).toEqual([]);
  });

  describe("書き戻しの失敗通知", () => {
    afterEach(async () => {
      vi.mocked(toast.error).mockClear();
      await changeUiLanguage("ja");
    });

    async function failWrite(code: IpcInvokeError["code"], message: string) {
      mockWriteExternalFile.mockRejectedValueOnce(
        new IpcInvokeError("external_mount_write_file", {
          code,
          message,
          retryable: false,
          outcome: "failed",
        }),
      );
      rememberDiskContent(sceneId, uri, "");
      save("local");
      await vi.advanceTimersByTimeAsync(500);
      expect(mockWriteExternalFile).toHaveBeenCalledOnce();
      expect(hasPendingWriteBack(sceneId)).toBe(true);
    }

    it.each([
      [
        "ja",
        "外で内容が変わったため、書き込みませんでした。もう一度読み直してください。",
      ],
      [
        "en",
        "The file changed outside the app, so nothing was written. Reload it and try again.",
      ],
    ])("競合時に読み直しを案内する（%s）", async (language, message) => {
      await changeUiLanguage(language);
      await failWrite("EXTERNAL_MOUNT_WRITE_CONFLICT", "File changed");
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(message);
    });

    it("競合後の読み直し中に届いた新しい競合を置き換えない", async () => {
      const newer = conflict("newer");
      mockReadExternalFile
        .mockResolvedValueOnce("")
        .mockResolvedValue("external");
      mockGetExternalFileMtime.mockImplementationOnce(async () => {
        useExternalRootStore.getState().enqueueConflict(newer);
        return mtime;
      });
      await failWrite("EXTERNAL_MOUNT_WRITE_CONFLICT", "File changed");
      expect(useExternalRootStore.getState().conflicts).toEqual([newer]);
    });

    it("ファイルが無いときは競合を通知しない", async () => {
      await failWrite("UNKNOWN", "ENOENT: no such file");
      expect(toast.error).not.toHaveBeenCalled();
      expect(mockReadExternalFile).toHaveBeenCalledOnce();
      expect(useExternalRootStore.getState().conflicts).toEqual([]);
    });
  });

  it.each(["読込み", "書込み"])(
    "%sの失敗後に同じ下書きを再試行できる",
    async (step) => {
      rememberDiskContent(sceneId, uri, "old");
      mockReadExternalFile.mockResolvedValue("old");
      const fail =
        step === "読込み" ? mockReadExternalFile : mockWriteExternalFile;
      fail.mockRejectedValueOnce(new Error(step));
      save("local");
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      if (step === "読込み")
        expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(hasPendingWriteBack(sceneId)).toBe(true);
      await flushAllWriteBacksStrict();
      expect(mockWriteExternalFile).toHaveBeenLastCalledWith(
        "root-1",
        "chapter/01.md",
        "local",
        "old",
      );
      expect(hasPendingWriteBack(sceneId)).toBe(false);
    },
  );

  it.each(["本文", "更新日時"])(
    "%sを読む間に届いた競合を保つ",
    async (step) => {
      const newer = conflict("newer");
      mockReadExternalFile.mockResolvedValue("external");
      const read =
        step === "本文" ? mockReadExternalFile : mockGetExternalFileMtime;
      read.mockImplementationOnce(async () => {
        useExternalRootStore.getState().enqueueConflict(newer);
        return step === "本文" ? "local" : mtime;
      });
      save("local");
      await expect(flushAllWriteBacksStrict()).rejects.toThrow();
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(useExternalRootStore.getState().conflicts).toEqual([newer]);
    },
  );

  it("mutes the path after flushing a write-back", async () => {
    rememberDiskContent(sceneId, uri, "");
    const pmJson = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "loop guard" }],
        },
      ],
    });

    scheduleWriteBack(
      "scene-1",
      "external-root://root-1/chapter/01.md",
      pmJson,
    );
    await vi.advanceTimersByTimeAsync(500);

    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/01.md",
      "loop guard",
      "",
    );
    expect(
      useExternalRootStore.getState().isMuted("root-1", "chapter/01.md"),
    ).toBe(true);
  });

  it("書けなかった後は監視の除外を外し、次の外の変更の通知を受け付ける", async () => {
    rememberDiskContent(sceneId, uri, "old\n");
    mockReadExternalFile.mockResolvedValue("old\n");
    mockWriteExternalFile.mockRejectedValueOnce(
      new Error("EACCES: permission denied"),
    );
    save("local");
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(
      useExternalRootStore.getState().isMuted("root-1", "chapter/01.md"),
    ).toBe(false);
  });

  it("直前の書込みの通知を待つ除外は、次の書込みが書けなかった後も期限まで保つ", async () => {
    rememberDiskContent(sceneId, uri, "old");
    mockReadExternalFile
      .mockResolvedValueOnce("old")
      .mockResolvedValueOnce("first");
    save("first");
    await flushAllWriteBacksStrict();
    await vi.advanceTimersByTimeAsync(300);
    mockWriteExternalFile.mockRejectedValueOnce(
      new Error("EACCES: permission denied"),
    );
    save("second");
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(mockWriteExternalFile).toHaveBeenCalledTimes(2);
    expect(
      useExternalRootStore.getState().isMuted("root-1", "chapter/01.md"),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(1300);
    expect(
      useExternalRootStore.getState().isMuted("root-1", "chapter/01.md"),
    ).toBe(false);
  });

  it("保管中の場面は file へ書かずに終え、待ちを残さない", async () => {
    mockGetNode.mockResolvedValueOnce({
      archivedAt: "2026-05-24T12:00:00.000Z",
    });
    scheduleWriteBack("scene-1", "external-root://root-1/chapter/01.md", "{}");
    await flushWriteBacksForScenes(["scene-1"]);
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(hasPendingWriteBack("scene-1")).toBe(false);
  });

  it("場面を読む間に衝突が出た時は file へ書かない", async () => {
    mockGetNode.mockImplementationOnce(async () => {
      useExternalRootStore.getState().enqueueConflict({
        sceneId: "scene-1",
        rootId: "root-1",
        relPath: "chapter/01.md",
        incomingContent: "Hello.\n",
        incomingMtime: "2026-05-24T12:00:00.000Z",
      });
      return undefined;
    });
    scheduleWriteBack("scene-1", "external-root://root-1/chapter/01.md", "{}");
    await expect(flushWriteBacksForScenes(["scene-1"])).rejects.toThrow();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    useExternalRootStore.setState({ conflicts: [] });
  });

  it("strict flush runs a debounced write immediately and propagates failure", async () => {
    mockWriteExternalFile.mockRejectedValueOnce(new Error("read-only mount"));
    scheduleWriteBack(
      "scene-2",
      "external-root://root-1/chapter/02.md",
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [] }],
      }),
    );

    await expect(flushAllWriteBacksStrict()).rejects.toThrow(
      "external write-backs failed",
    );
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();

    mockWriteExternalFile.mockResolvedValue(undefined);
    await expect(flushAllWriteBacksStrict()).resolves.toBeUndefined();
    expect(mockWriteExternalFile).toHaveBeenCalledTimes(2);
  });

  it("strict flush drains a write scheduled while an earlier write is in flight", async () => {
    let releaseFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    mockWriteExternalFile
      .mockImplementationOnce(() => firstWrite)
      .mockResolvedValueOnce(undefined);

    const document = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [] }],
    });
    scheduleWriteBack(
      "scene-first",
      "external-root://root-1/chapter/first.md",
      document,
    );
    const flush = flushAllWriteBacksStrict();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockWriteExternalFile).toHaveBeenCalledTimes(1);

    scheduleWriteBack(
      "scene-late",
      "external-root://root-1/chapter/late.md",
      document,
    );
    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);
    await expect(flush).resolves.toBeUndefined();

    expect(mockWriteExternalFile).toHaveBeenCalledTimes(2);
    expect(mockWriteExternalFile).toHaveBeenLastCalledWith(
      "root-1",
      "chapter/late.md",
      "",
      "",
    );
  });

  it("cancels a scheduled draft before it can overwrite an external reload", async () => {
    scheduleWriteBack(
      "scene-cancel",
      "external-root://root-1/chapter/cancel.md",
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "stale local" }],
          },
        ],
      }),
    );
    expect(hasPendingWriteBack("scene-cancel")).toBe(true);

    await cancelWriteBack("scene-cancel");
    await vi.advanceTimersByTimeAsync(500);

    expect(hasPendingWriteBack("scene-cancel")).toBe(false);
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
  });

  it("waits for an in-flight native write before cancellation resolves", async () => {
    let releaseWrite!: () => void;
    const nativeWrite = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    mockWriteExternalFile.mockReturnValueOnce(nativeWrite);
    scheduleWriteBack(
      "scene-in-flight",
      "external-root://root-1/chapter/in-flight.md",
      JSON.stringify({
        type: "doc",
        content: [{ type: "paragraph", content: [] }],
      }),
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();

    let cancelled = false;
    const cancellation = cancelWriteBack("scene-in-flight").then(() => {
      cancelled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cancelled).toBe(false);

    releaseWrite();
    await cancellation;
    expect(cancelled).toBe(true);
    expect(hasPendingWriteBack("scene-in-flight")).toBe(false);
  });

  it("does not let an older disk write revert a newer DB snapshot", async () => {
    let releaseDisk!: () => void;
    const diskWrite = new Promise<void>((resolve) => {
      releaseDisk = resolve;
    });
    mockWriteExternalFile.mockReturnValueOnce(diskWrite);
    rememberDiskContent(
      "scene-order",
      "external-root://root-1/chapter/order.md",
      "",
    );
    const oldPmJson = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "old local snapshot" }],
        },
      ],
    });
    const newerPmJson = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "newer local snapshot" }],
        },
      ],
    });

    scheduleWriteBack(
      "scene-order",
      "external-root://root-1/chapter/order.md",
      oldPmJson,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(mockWriteExternalFile).toHaveBeenCalledOnce();

    // This represents the next editor save, which already owns DB
    // persistence before its own OUT draft is scheduled.
    await mockSaveSceneContent("scene-order", newerPmJson);
    releaseDisk();
    await expect(flushAllWriteBacksStrict()).resolves.toBeUndefined();

    expect(mockSaveSceneContent).toHaveBeenCalledOnce();
    expect(mockSaveSceneContent).toHaveBeenCalledWith(
      "scene-order",
      newerPmJson,
    );
    expect(mockSaveSceneContent).not.toHaveBeenCalledWith(
      "scene-order",
      oldPmJson,
    );
  });

  it("flushes only selected Scene write-backs", async () => {
    const pmJson = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [] }],
    });
    scheduleWriteBack(
      "scene-target",
      "external-root://root-1/chapter/target.md",
      pmJson,
    );
    scheduleWriteBack(
      "scene-outside",
      "external-root://root-1/chapter/outside.md",
      pmJson,
    );

    await expect(
      flushWriteBacksForScenes(["scene-target"]),
    ).resolves.toBeUndefined();

    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/target.md",
      "",
      "",
    );
    expect(hasPendingWriteBack("scene-target")).toBe(false);
    expect(hasPendingWriteBack("scene-outside")).toBe(true);
  });
});

describe("描画できない本文の書き戻し", () => {
  const sceneId = "scene-broken";
  const uri = "external-root://root-1/chapter/02.md";
  const docJson = (text: string) =>
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });

  beforeEach(() => {
    forgetDiskContents();
    mockReadExternalFile.mockReset().mockResolvedValue("原文");
    mockWriteExternalFile.mockReset().mockResolvedValue(undefined);
    mockUpdateNode.mockReset().mockResolvedValue(undefined);
    useExternalRootStore.setState({ mutedWrites: [], conflicts: [] });
    _resetWriteBackTimers();
  });

  afterEach(() => {
    _resetWriteBackTimers();
  });

  it("描画できない本文の場面は、file に触れず、書き戻しを失敗として残す", async () => {
    // 控えがある（前回の書込みと同じ原文）。直す前は空の行で上書きしてしまう形。
    rememberDiskContent(sceneId, uri, "原文");
    scheduleWriteBack(sceneId, uri, '{"type":"doc",');

    await expect(flushAllWriteBacksStrict()).rejects.toThrow();

    expect(mockReadExternalFile).not.toHaveBeenCalled();
    expect(mockWriteExternalFile).not.toHaveBeenCalled();
    expect(hasPendingWriteBack(sceneId)).toBe(true);
  });

  it("描画できる本文は、書き戻す本文をそのまま書く", async () => {
    mockReadExternalFile.mockResolvedValue("本文");
    scheduleWriteBack(sceneId, uri, docJson("本文"));

    await flushAllWriteBacksStrict();

    expect(mockWriteExternalFile).toHaveBeenCalledWith(
      "root-1",
      "chapter/02.md",
      "本文",
      "本文",
    );
  });
});

describe("「破棄」で捨てた書き戻しの印", () => {
  const sceneId = "scene-discard";
  const uri = "external-root://root-1/chapter/03.md";
  const otherId = "scene-other";
  const otherUri = "external-root://root-1/chapter/04.md";
  const docJson = (text: string) =>
    JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });

  beforeEach(() => {
    forgetDiskContents();
    mockReadExternalFile.mockReset().mockResolvedValue("原文");
    mockWriteExternalFile.mockReset().mockResolvedValue(undefined);
    mockUpdateNode.mockReset().mockResolvedValue(undefined);
    useExternalRootStore.setState({ mutedWrites: [], conflicts: [] });
    _resetWriteBackTimers();
    rememberDiskContent(sceneId, uri, "原文");
  });

  afterEach(() => {
    _resetWriteBackTimers();
  });

  /** 書けなかった保存を作る。予約の印は残さず、失敗の印だけになる。 */
  async function failWrite(message: string) {
    mockWriteExternalFile.mockRejectedValueOnce(new Error(message));
    scheduleWriteBack(sceneId, uri, docJson("新しい"));
    await expect(flushAllWriteBacksStrict()).rejects.toThrow();
    expect(hasPendingWriteBack(sceneId)).toBe(true);
    mockWriteExternalFile.mockClear();
    mockUpdateNode.mockClear();
  }

  it.each(["EACCES: permission denied", "ENOSPC: no space left on device"])(
    "失敗の印だけを捨て、file・DB・ほかの予約には触れない（%s）",
    async (message) => {
      await failWrite(message);
      scheduleWriteBack(otherId, otherUri, docJson("ほかの場面"));

      discardQuiescenceProviders();

      expect(hasPendingWriteBack(sceneId)).toBe(false);
      expect(hasDiscardedWriteBack(sceneId)).toBe(true);
      expect(hasPendingWriteBack(otherId)).toBe(true);
      expect(hasDiscardedWriteBack(otherId)).toBe(false);
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
      expect(mockUpdateNode).not.toHaveBeenCalled();
      // 捨てた場面は、もう他の場面の待ちを止めない。
      await expect(
        flushWriteBacksForScenes([sceneId]),
      ).resolves.toBeUndefined();
      expect(mockWriteExternalFile).not.toHaveBeenCalled();
    },
  );

  it("捨てていない失敗の印は、今までどおり残り、捨てた扱いにならない", async () => {
    await failWrite("EACCES: permission denied");
    expect(hasDiscardedWriteBack(sceneId)).toBe(false);
    // 次の照合でも書けないままなら、印が残って待ちを止める。
    mockWriteExternalFile.mockRejectedValue(
      new Error("EACCES: permission denied"),
    );
    await expect(flushWriteBacksForScenes([sceneId])).rejects.toThrow();
  });

  it("捨てた場面の次の保存が書けたら、捨てた印を消す", async () => {
    await failWrite("EACCES: permission denied");
    discardQuiescenceProviders();
    expect(hasDiscardedWriteBack(sceneId)).toBe(true);

    scheduleWriteBack(sceneId, uri, docJson("次の本文"));
    await flushAllWriteBacksStrict();

    expect(mockWriteExternalFile).toHaveBeenCalledOnce();
    expect(hasDiscardedWriteBack(sceneId)).toBe(false);
  });
});
