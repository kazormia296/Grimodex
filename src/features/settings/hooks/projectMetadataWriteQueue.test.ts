import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectQuiescenceProviderRecovery,
  flushQuiescenceProviderStage,
  QuiescenceProviderStageError,
} from "@/lib/quiescenceProviders";
import { parseAiPolicy, serializeAiPolicy } from "@/features/ai-policy/parse";
import { expandPreset } from "@/features/ai-policy/preset";
import {
  nextProjectVersion,
  noteOwnProjectWrite,
} from "@/features/project/projectVersion";
import {
  _resetProjectMetadataWritesForTests,
  flushProjectMetadataWrites,
  scheduleAiPolicyChange,
  scheduleProjectMetadataWrite,
} from "./projectMetadataWriteQueue";

const h = vi.hoisted(() => ({
  currentProjectId: "project-a",
  updateProject: vi.fn(),
  refreshProjects: vi.fn(),
  reloadList: vi.fn(),
}));

vi.mock("@/features/project/reloadProjectList", () => ({
  reloadProjectListEventually: h.reloadList,
}));

vi.mock("@/features/project/api", () => ({
  updateProject: h.updateProject,
}));

vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectId: () => h.currentProjectId,
  useProjectStore: {
    getState: () => ({
      refreshProjects: h.refreshProjects,
    }),
  },
}));

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function expectProviderFailure(
  rejection: unknown,
  providerId: string,
  message: string,
): void {
  expect(rejection).toBeInstanceOf(QuiescenceProviderStageError);
  const stageError = rejection as QuiescenceProviderStageError;
  const providerFailure = stageError.providerFailures.find(
    (failure) => failure.providerId === providerId,
  );
  expect(providerFailure).toBeDefined();
  expect(providerFailure?.originalError).toMatchObject({ message });
  expect((providerFailure?.originalError as AggregateError).errors).toEqual([
    expect.objectContaining({ message }),
  ]);
}

beforeEach(() => {
  vi.useFakeTimers();
  _resetProjectMetadataWritesForTests();
  h.currentProjectId = "project-a";
  h.updateProject.mockReset();
  h.updateProject.mockResolvedValue({ id: "project-a" });
  h.refreshProjects.mockReset();
  h.refreshProjects.mockResolvedValue(undefined);
  h.reloadList.mockReset();
  h.reloadList.mockResolvedValue(undefined);
});

describe("Project metadata write quiescence", () => {
  it("forces a pending debounce immediately and waits for the real write", async () => {
    const write = deferred<unknown>();
    h.updateProject.mockReturnValueOnce(write.promise);
    const onPersist = vi.fn();

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "language",
      value: "en",
      onPersist,
    });

    let settled = false;
    const flush = flushQuiescenceProviderStage("scoped-mutations").then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    expect(h.updateProject).toHaveBeenCalledWith("project-a", {
      language: "en",
    });

    write.resolve({ id: "project-a" });
    await flush;

    expect(h.refreshProjects).toHaveBeenCalledOnce();
    expect(onPersist).toHaveBeenCalledOnce();
  });

  it("coalesces a field to its latest value before strict quiescence", async () => {
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Old title",
    });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Latest title",
    });

    await flushQuiescenceProviderStage("scoped-mutations");

    expect(h.updateProject).toHaveBeenCalledTimes(1);
    expect(h.updateProject).toHaveBeenCalledWith("project-a", {
      title: "Latest title",
    });
  });

  it("coalesces different fields into one Project patch", async () => {
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Novel",
    });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "genre",
      value: "Mystery",
    });

    await flushQuiescenceProviderStage("scoped-mutations");

    expect(h.updateProject).toHaveBeenCalledOnce();
    expect(h.updateProject).toHaveBeenCalledWith("project-a", {
      title: "Novel",
      genre: "Mystery",
    });
  });

  it("persists null when a nullable metadata field is explicitly cleared", async () => {
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "genre",
      value: null,
    });

    await flushQuiescenceProviderStage("scoped-mutations");

    expect(h.updateProject).toHaveBeenCalledOnce();
    expect(h.updateProject).toHaveBeenCalledWith("project-a", {
      genre: null,
    });
    expect(h.refreshProjects).toHaveBeenCalledOnce();
  });

  it("keeps one field single-flight and drains the latest queued value", async () => {
    const first = deferred<unknown>();
    h.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: "project-a" });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "First",
    });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(1));

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Latest",
    });
    const flush = flushQuiescenceProviderStage("scoped-mutations");
    await Promise.resolve();
    expect(h.updateProject).toHaveBeenCalledTimes(1);

    first.resolve({ id: "project-a" });
    await flush;

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(h.updateProject.mock.calls[1]).toEqual([
      "project-a",
      { title: "Latest" },
    ]);
  });

  it("does not recover an in-flight old generation after a newer value succeeds", async () => {
    const first = deferred<unknown>();
    h.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: "project-a" });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "First",
    });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(1));

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Latest",
    });
    const flush = flushQuiescenceProviderStage("scoped-mutations");
    first.reject(new Error("old write failed"));
    await flush;

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(h.updateProject.mock.calls[1]).toEqual([
      "project-a",
      { title: "Latest" },
    ]);
    expect(collectQuiescenceProviderRecovery()).not.toContainEqual(
      expect.objectContaining({
        field: "title",
        value: "First",
      }),
    );

    await flushQuiescenceProviderStage("scoped-mutations");
    expect(h.updateProject).toHaveBeenCalledTimes(2);
  });

  it("does not notify a superseded failure when the value returns in a newer generation", async () => {
    const first = deferred<unknown>();
    const firstFailure = vi.fn();
    const latestPersist = vi.fn();
    h.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: "project-a" });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "B",
      onFailure: firstFailure,
    });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(1));

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "C",
    });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "B",
      onPersist: latestPersist,
    });
    const flush = flushQuiescenceProviderStage("scoped-mutations");
    first.reject(new Error("superseded B failed"));
    await flush;

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(h.updateProject.mock.calls[1]).toEqual([
      "project-a",
      { title: "B" },
    ]);
    expect(firstFailure).not.toHaveBeenCalled();
    expect(latestPersist).toHaveBeenCalledOnce();
    expect(collectQuiescenceProviderRecovery()).not.toContainEqual(
      expect.objectContaining({
        field: "title",
        value: "B",
      }),
    );
  });

  it("retains only unchanged fields from a failed multi-field generation", async () => {
    const first = deferred<unknown>();
    h.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: "project-a" });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "First",
    });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "genre",
      value: "Old",
    });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(1));

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "Latest",
    });
    first.reject(new Error("partially superseded write failed"));
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(2));

    expect(h.updateProject.mock.calls[1]).toEqual([
      "project-a",
      { title: "Latest" },
    ]);
    const recovery = collectQuiescenceProviderRecovery();
    expect(recovery).toContainEqual({
      kind: "project-metadata",
      projectId: "project-a",
      field: "genre",
      value: "Old",
    });
    expect(recovery).not.toContainEqual(
      expect.objectContaining({
        field: "title",
        value: "First",
      }),
    );
  });

  it("serializes a second field behind an in-flight Project patch", async () => {
    const first = deferred<unknown>();
    h.updateProject
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ id: "project-a" });
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "First",
    });
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(h.updateProject).toHaveBeenCalledTimes(1));

    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "language",
      value: "en",
    });
    const flush = flushQuiescenceProviderStage("scoped-mutations");
    await Promise.resolve();
    expect(h.updateProject).toHaveBeenCalledTimes(1);

    first.resolve({ id: "project-a" });
    await flush;

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(h.updateProject.mock.calls[1]).toEqual([
      "project-a",
      { language: "en" },
    ]);
  });

  it("propagates persistence failure to strict quiescence", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("metadata disk full"));
    const onFailure = vi.fn();
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "genre",
      value: "Mystery",
      onFailure,
    });

    const rejection = await flushQuiescenceProviderStage(
      "scoped-mutations",
    ).catch((error: unknown) => error);
    expectProviderFailure(
      rejection,
      "project-metadata-writes",
      "metadata disk full",
    );
    expect(collectQuiescenceProviderRecovery()).toContainEqual({
      kind: "project-metadata",
      projectId: "project-a",
      field: "genre",
      value: "Mystery",
    });
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it("does not write after Project authority changes", async () => {
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "pov",
      value: "first-person",
    });
    h.currentProjectId = "project-b";

    const rejection = await flushQuiescenceProviderStage(
      "scoped-mutations",
    ).catch((error: unknown) => error);
    expectProviderFailure(
      rejection,
      "project-metadata-writes",
      "Project metadata write authority changed",
    );
    expect(h.updateProject).not.toHaveBeenCalled();
  });
});

describe("AI 使用方針の変更", () => {
  const storedPolicy = (preset: "full" | "off") =>
    serializeAiPolicy({ preset, toggles: expandPreset(preset) });
  /** 画面が見ていた版と、ほかの窓の保存で進んだ版。 */
  const SEEN = "2026-01-01T00:00:00.000Z";
  const OTHER = "2099-01-01T00:00:00.000Z";

  /** n 回目の書込みが、その保存値の上に作るトグル。 */
  function rebased(call: number, preset: "full" | "off") {
    return rebasedOn(call, storedPolicy(preset));
  }
  function rebasedOn(call: number, stored: string, version = SEEN) {
    const [, , options] = h.updateProject.mock.calls[call];
    return parseAiPolicy(options.rebaseAiPolicy(stored, version)).toggles;
  }

  const change = (
    toggles: Parameters<typeof scheduleAiPolicyChange>[0]["change"],
    onFailure?: () => void,
    seen: string = SEEN,
  ) =>
    scheduleAiPolicyChange({
      projectId: "project-a",
      change: toggles,
      seen,
      onFailure,
    });

  /** 保存先を持つ代役。重ねた値を次の保存値にする。 */
  function storeBackedUpdate(stored: { value: string; version?: string }) {
    return async (
      _id: string,
      _data: unknown,
      options: {
        rebaseAiPolicy: (value: string, version: string) => string;
      },
    ) => {
      const before = stored.version ?? SEEN;
      stored.value = options.rebaseAiPolicy(stored.value, before);
      stored.version = nextProjectVersion(before);
      // 本物の `updateProject` は、自分の保存で進んだ版を覚える。
      noteOwnProjectWrite("project-a", before, stored.version);
      return { id: "project-a", aiPolicy: stored.value };
    };
  }

  it("同じ方針に戻っていても、ほかの窓の保存の後はオンを書かない", async () => {
    change({ bodyWrite: true });
    await flushProjectMetadataWrites();

    expect(rebasedOn(0, storedPolicy("off"), OTHER).bodyWrite).toBe(false);
  });

  it("自分の保存の後に別の窓が保存したら、押してあったオンは書かない", async () => {
    const stored: { value: string; version?: string } = {
      value: storedPolicy("off"),
    };
    h.updateProject.mockImplementation(storeBackedUpdate(stored));
    change({ chat: true });
    await flushProjectMetadataWrites();
    // 別の窓の保存は、自分の鎖につながらない版へ進める。
    stored.version = OTHER;
    change({ bodyWrite: true });
    await flushProjectMetadataWrites();

    expect(parseAiPolicy(stored.value).toggles.bodyWrite).toBe(false);
  });

  it("別の項目の保存の後も、残ったオフを書き直す", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("disk full"));
    change({ bodyWrite: false });
    await vi.advanceTimersByTimeAsync(300);
    scheduleProjectMetadataWrite({
      projectId: "project-a",
      field: "title",
      value: "T",
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.updateProject).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.updateProject).toHaveBeenCalledTimes(3);
    expect(rebased(2, "full").bodyWrite).toBe(false);
  });

  it("オンは、押した時に見ていた版のままの時だけ書く", async () => {
    change({ bodyWrite: true, analysis: false });
    await flushProjectMetadataWrites();

    expect(rebased(0, "off").bodyWrite).toBe(true);
    // ほかの窓が変えた値の上には、オフだけを書く。
    const changed = serializeAiPolicy({
      preset: "custom",
      toggles: { ...expandPreset("full"), bodyWrite: false },
    });
    expect(rebasedOn(0, changed, OTHER)).toMatchObject({
      chat: true,
      bodyWrite: false,
      analysis: false,
    });
  });

  it("自分の保存の後は、画面が追いつく前に押したオンも書く", async () => {
    const stored = { value: storedPolicy("off") };
    h.updateProject.mockImplementation(storeBackedUpdate(stored));
    change({ chat: true });
    await flushProjectMetadataWrites();
    change({ analysis: true });
    await flushProjectMetadataWrites();
    change({ bodyWrite: true });
    await flushProjectMetadataWrites();

    expect(parseAiPolicy(stored.value).toggles).toMatchObject({
      chat: true,
      analysis: true,
      bodyWrite: true,
    });
  });

  it("同じ窓の後のオフが待つ間は、古いオンを書かない", async () => {
    const gate = deferred<void>();
    const stored = { value: storedPolicy("off") };
    const written: boolean[] = [];
    h.updateProject.mockImplementation(async (id, data, options) => {
      await gate.promise;
      const updated = await storeBackedUpdate(stored)(id, data, options);
      written.push(parseAiPolicy(stored.value).toggles.bodyWrite);
      return updated;
    });
    change({ bodyWrite: true });
    await vi.advanceTimersByTimeAsync(300);
    change({ bodyWrite: false });
    gate.resolve();
    await flushProjectMetadataWrites();

    expect(written).toEqual([false, false]);
  });

  it("残ったオフは、次の操作を待たずに書き直す", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("IPC_READ_CANCELLED"));
    change({ bodyWrite: false, chat: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.updateProject).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1000);
    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(rebased(1, "off").chat).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.updateProject).toHaveBeenCalledTimes(2);
  });

  it("直らない時の書き直しは 3 回でやめて、切替の時にもう一度試す", async () => {
    h.updateProject.mockRejectedValue(new Error("disk full"));
    change({ bodyWrite: false });
    await vi.advanceTimersByTimeAsync(20_000);

    expect(h.updateProject).toHaveBeenCalledTimes(4);
    await expect(flushProjectMetadataWrites()).rejects.toThrow("disk full");
    expect(h.updateProject).toHaveBeenCalledTimes(5);
  });

  it("方針の保存の後は、一覧を読めるまで読み直す形で読む", async () => {
    change({ bodyWrite: false });
    await flushProjectMetadataWrites();

    expect(h.reloadList).toHaveBeenCalledOnce();
    expect(h.refreshProjects).not.toHaveBeenCalled();
  });

  it("短い間の 2 つの変更は、両方を 1 回で重ねる", async () => {
    change({ bodyWrite: false });
    change({ analysis: false });
    await flushProjectMetadataWrites();

    expect(h.updateProject).toHaveBeenCalledOnce();
    expect(rebased(0, "full")).toMatchObject({
      chat: true,
      bodyWrite: false,
      analysis: false,
    });
  });

  it("ほかの保存が先に入った時は、読み直して重ね直す", async () => {
    h.updateProject.mockRejectedValueOnce(
      new Error("PROJECT_VERSION_MISMATCH: project 'project-a' changed"),
    );
    change({ bodyWrite: false });
    await flushProjectMetadataWrites();

    expect(h.updateProject).toHaveBeenCalledTimes(2);
  });

  it("版の外れが続く時は、3 回で失敗にする", async () => {
    h.updateProject.mockRejectedValue(
      new Error("PROJECT_VERSION_MISMATCH: project 'project-a' changed"),
    );
    change({ bodyWrite: false });

    await expect(flushProjectMetadataWrites()).rejects.toThrow(
      "PROJECT_VERSION_MISMATCH",
    );
    expect(h.updateProject).toHaveBeenCalledTimes(3);
  });

  it("オンにする変更の失敗は、後で操作なしに書き直さない", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("disk full"));
    const onFailure = vi.fn();
    change({ bodyWrite: true }, onFailure);
    await vi.advanceTimersByTimeAsync(300);

    expect(onFailure).toHaveBeenCalledOnce();
    expect(collectQuiescenceProviderRecovery()).toEqual([]);
    await flushProjectMetadataWrites();
    expect(h.updateProject).toHaveBeenCalledOnce();
  });

  it("終了や切替の中で失敗したオンの変更は、1 回だけ伝えて書き直さない", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("disk full"));
    change({ chat: true });

    await expect(flushProjectMetadataWrites()).rejects.toThrow("disk full");
    await flushProjectMetadataWrites();
    expect(h.updateProject).toHaveBeenCalledOnce();
  });

  it("失敗した変更は、オフにする分だけを書き直す", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("disk full"));
    change({ bodyWrite: false, chat: true });
    await vi.advanceTimersByTimeAsync(300);
    await flushProjectMetadataWrites();

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(rebased(1, "off").chat).toBe(false);
    expect(rebased(1, "full").bodyWrite).toBe(false);
  });

  it("次の変更が待つ間に前の保存が失敗しても、オフは一緒に書く", async () => {
    const first = deferred<unknown>();
    h.updateProject.mockReturnValueOnce(first.promise);
    change({ bodyWrite: false });
    await vi.advanceTimersByTimeAsync(300);
    change({ analysis: false });
    first.reject(new Error("disk full"));
    await vi.advanceTimersByTimeAsync(300);
    await flushProjectMetadataWrites();

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(rebased(1, "full")).toMatchObject({
      bodyWrite: false,
      analysis: false,
    });
  });

  it("失敗して残ったオフは、別のトグルの変更で捨てない", async () => {
    h.updateProject.mockRejectedValueOnce(new Error("disk full"));
    change({ bodyWrite: false });
    await vi.advanceTimersByTimeAsync(300);
    change({ analysis: false });
    await flushProjectMetadataWrites();

    expect(h.updateProject).toHaveBeenCalledTimes(2);
    expect(rebased(1, "full")).toMatchObject({
      bodyWrite: false,
      analysis: false,
    });
  });
});
