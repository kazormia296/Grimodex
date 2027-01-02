// @vitest-environment happy-dom
/**
 * 作品の切替の窓（静止の flush の後・commit の前）に始まった作成・取り消し・
 * やり直しの続きは、切替後の作品の一覧と全体の Undo に入らない。DB の行は元の
 * 作品に残る。保存の失敗は、切替後に返っても通知する。
 *
 * 切替は本物の `loadProject` を通す。差し替えるのは transport（BrowserMock の
 * invoke）だけで、store・lifecycle・静止の処理は本物。
 *
 * この窓で始めた断片の作成は Timelapse の門が断り、undo journal を使う再生も
 * 書込みが transport に届かずに終わるため、ここでは再現できない。その守りは各
 * store の試験が模した切替で見る。
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/application/composition/runtimeStoreComposition";
import {
  useProjectStore,
  _resetProjectBackgroundMutationsForTests,
} from "./projectStore";
import { resetProjectLoadGateForTests } from "./projectLoadGate";
import { _resetQuiescenceLeasesForTests } from "@/application/lifecycle/quiescenceLease";
import { resetIpcQueueForTests } from "@/lib/ipcQueue";
import { invoke } from "@/lib/tauri";
import { TagSelector } from "@/features/codex/components/TagSelector";
import { useForeshadowStore } from "@/features/foreshadow/foreshadowStore";
import { EditForeshadowDialog } from "@/features/foreshadow/EditForeshadowDialog";
import { publishAuthoritativeForeshadowRows } from "@/features/foreshadow/authoritativeRows";
import { captureForeshadowDeletion } from "@/features/trash-bin/captureHooks";
import { MapHeader } from "@/features/map/MapHeader";
import { useMapStore } from "@/features/map/mapStore";
import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

const transport = vi.hoisted(() => ({
  hook: null as
    | null
    | ((
        cmd: string,
        args: Record<string, unknown> | undefined,
        run: () => Promise<unknown>,
      ) => Promise<unknown>),
}));
const toastError = vi.hoisted(() => vi.fn());

vi.mock("@/lib/browser-mock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browser-mock")>();
  return {
    ...actual,
    createBrowserMock: async (
      options: Parameters<typeof actual.createBrowserMock>[0],
    ) => {
      const mock = await actual.createBrowserMock(options);
      const real = mock.invoke.bind(mock) as (
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<unknown>;
      mock.invoke = ((cmd: string, args?: Record<string, unknown>) =>
        transport.hook
          ? transport.hook(cmd, args, () => real(cmd, args))
          : real(cmd, args)) as typeof mock.invoke;
      return mock;
    },
  };
});

vi.mock("@/features/foreshadow/authoritativeRows", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/features/foreshadow/authoritativeRows")
    >();
  return {
    ...actual,
    publishAuthoritativeForeshadowRows: vi.fn(
      actual.publishAuthoritativeForeshadowRows,
    ),
  };
});

vi.mock("@/features/trash-bin/captureHooks", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/trash-bin/captureHooks")>();
  return {
    ...actual,
    captureForeshadowDeletion: vi.fn(actual.captureForeshadowDeletion),
  };
});

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    error: toastError,
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    loading: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
    custom: vi.fn(),
    promise: vi.fn(),
  }),
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let flushDone = false;
const realMark = performance.mark.bind(performance);
vi.spyOn(performance, "mark").mockImplementation((name, options) => {
  if (name === "grimodex.quiescence.complete") flushDone = true;
  return realMark(name, options);
});

async function run(sql: string, params: unknown[]): Promise<void> {
  await invoke("db_execute", { sql, params, method: "run" });
}

async function rows(sql: string, params: unknown[]): Promise<unknown[]> {
  const result = await invoke<{ rows: unknown[] }>("db_execute", {
    sql,
    params,
    method: "all",
  });
  return result.rows;
}

async function seedProject(id: string): Promise<void> {
  const now = new Date().toISOString();
  await run(
    "INSERT INTO projects (id, title, language, created_at, updated_at) VALUES (?, ?, 'ja', ?, ?)",
    [id, `作品 ${id}`, now, now],
  );
  await run(
    "INSERT OR IGNORE INTO codex_types (id, project_id, slug, label) VALUES (?, ?, 'character', '人物')",
    [`${id}-type`, id],
  );
  await run(
    "INSERT INTO codex_entries (id, project_id, type, name, summary) VALUES (?, ?, 'character', '人物', '')",
    [`${id}-codex`, id],
  );
  const ms = Date.now();
  await run(
    "INSERT INTO foreshadows (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [`${id}-fs`, id, `${id} の伏線`, ms, ms],
  );
  await run(
    "INSERT INTO map_boards (id, project_id, title, sort_order, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
    [`${id}-board`, id, `${id} の板`, now, now],
  );
}

let serial = 0;

/** 作品 A・B を作り、A を開く。 */
async function openA() {
  serial += 1;
  const a = `proj-a-${serial}`;
  const b = `proj-b-${serial}`;
  await seedProject(a);
  await seedProject(b);
  await useProjectStore.getState().loadProject(a);
  flushDone = false;
  return { a, b };
}

const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 200)));

/**
 * 本物の切替を始め、flush の後の最初の IPC で止めた間に `start` を呼ぶ。
 * `isTarget` の書込みは DB まで通して応答だけを保留し、切替が終わってから返す。
 * `fails` の時は DB へ通さず、切替が終わってから失敗（`failure` があればそれ）を
 * 返す。`afterSwitch` は
 * 応答を返す前に、切替先で呼ぶ。
 */
async function switchWhileWriting(options: {
  b: string;
  isTarget: (cmd: string, args: Record<string, unknown> | undefined) => boolean;
  start: () => unknown;
  fails?: boolean;
  failure?: Error;
  afterSwitch?: () => unknown;
}) {
  const windowRead = deferred();
  const windowReached = deferred();
  const written = deferred();
  const response = deferred();
  let held = false;
  let targeted = false;
  transport.hook = async (cmd, args, forward) => {
    if (held && !targeted && options.isTarget(cmd, args)) {
      targeted = true;
      if (options.fails) {
        written.resolve();
        await response.promise;
        throw options.failure ?? new Error("書込みの失敗");
      }
      const result = await forward();
      written.resolve();
      await response.promise;
      return result;
    }
    if (flushDone && !held) {
      held = true;
      windowReached.resolve();
      await windowRead.promise;
    }
    return forward();
  };

  const switching = useProjectStore.getState().loadProject(options.b);
  await windowReached.promise;
  expect(useProjectStore.getState().currentProjectId).not.toBe(options.b);
  let pending: unknown;
  await act(async () => {
    pending = options.start();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      written.promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("対象の書込みが transport に届かない")),
          3_000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  });
  await act(async () => {
    windowRead.resolve();
    await switching;
  });
  expect(useProjectStore.getState().currentProjectId).toBe(options.b);
  await act(async () => {
    await options.afterSwitch?.();
  });
  await act(async () => {
    response.resolve();
    await pending;
  });
  await settle();
  transport.hook = null;
}

const history = () =>
  useGlobalHistoryStore.getState().past.map((command) => command.kind);

const listedForeshadows = () =>
  useForeshadowStore.getState().items.map((item) => item.projectId);

const createForeshadowIn = (projectId: string) =>
  useForeshadowStore.getState().create({
    projectId,
    title: `窓の伏線 ${projectId}`,
    intent: null,
    loadBearing: null,
  });

const foreshadowTitles = async (projectId: string) =>
  rows("SELECT title FROM foreshadows WHERE project_id = ? ORDER BY title", [
    projectId,
  ]);

beforeEach(() => {
  transport.hook = null;
  toastError.mockClear();
  vi.mocked(publishAuthoritativeForeshadowRows).mockClear();
  vi.mocked(captureForeshadowDeletion).mockClear();
  _resetQuiescenceLeasesForTests();
  resetIpcQueueForTests();
  resetProjectLoadGateForTests();
  _resetProjectBackgroundMutationsForTests();
  useProjectStore.setState({ currentProjectId: null });
  useForeshadowStore.getState().resetForProject();
  useGlobalHistoryStore.getState().clear();
  flushDone = false;
});

afterEach(() => {
  cleanup();
  transport.hook = null;
});

describe("伏線: 切替の窓で始まった続き", () => {
  it("対照: 切替なしの作成は一覧と全体の Undo に入り、取り消し・やり直しが一覧に反映される", async () => {
    const { a } = await openA();
    await createForeshadowIn(a);
    expect(listedForeshadows()).toEqual([a, a]);
    expect(history()).toEqual(["foreshadow"]);

    await useGlobalHistoryStore.getState().undo();
    expect(listedForeshadows()).toEqual([a]);
    await useGlobalHistoryStore.getState().redo();
    expect(listedForeshadows()).toEqual([a, a]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("作成の行は切替後の一覧と全体の Undo に入らず、元の作品の DB に残る", async () => {
    const { a, b } = await openA();
    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "foreshadow_create",
      start: () => createForeshadowIn(a),
    });

    expect(listedForeshadows()).toEqual([b]);
    expect(history()).toEqual([]);
    expect(await foreshadowTitles(a)).toHaveLength(2);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("更新の取り消しとやり直しの続きは、切替後の一覧を前の作品の一覧に置き換えない", async () => {
    for (const direction of ["undo", "redo"] as const) {
      useGlobalHistoryStore.getState().clear();
      const { a, b } = await openA();
      await useForeshadowStore.getState().load(a);
      await useForeshadowStore
        .getState()
        .update(`${a}-fs`, { title: "改題" }, a);
      if (direction === "redo") await useGlobalHistoryStore.getState().undo();
      const { past, future } = useGlobalHistoryStore.getState();
      const command = direction === "undo" ? past.at(-1)! : future[0]!;
      let failure: unknown;

      await switchWhileWriting({
        b,
        isTarget: (cmd) => cmd === "foreshadow_update",
        start: () =>
          command[direction]().catch((error: unknown) => {
            failure = error;
          }),
      });

      expect(failure).toBeUndefined();
      expect(listedForeshadows()).toEqual([b]);
    }
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("伏線: 切替の窓で始まった更新と削除", () => {
  const updateIn = (projectId: string) =>
    useForeshadowStore
      .getState()
      .update(`${projectId}-fs`, { title: "改題" }, projectId);
  const removeIn = (projectId: string) =>
    useForeshadowStore.getState().remove(`${projectId}-fs`);

  it("対照: 切替なしの更新と削除は一覧と全体の Undo に入る", async () => {
    const { a } = await openA();
    await useForeshadowStore.getState().load(a);
    await updateIn(a);
    expect(useForeshadowStore.getState().items[0]?.title).toBe("改題");
    await removeIn(a);
    expect(listedForeshadows()).toEqual([]);
    expect(history()).toEqual(["foreshadow", "foreshadow"]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("更新は切替後の一覧と全体の Undo に入らず、元の作品の DB に残る", async () => {
    const { a, b } = await openA();
    await useForeshadowStore.getState().load(a);
    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "foreshadow_update",
      start: () => updateIn(a),
    });

    expect(listedForeshadows()).toEqual([b]);
    expect(history()).toEqual([]);
    expect(await foreshadowTitles(a)).toEqual([{ title: "改題" }]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("削除は切替後の全体の Undo に入らず、元の作品の DB に反映される", async () => {
    const { a, b } = await openA();
    await useForeshadowStore.getState().load(a);
    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "foreshadow_delete",
      start: () => removeIn(a),
    });

    expect(listedForeshadows()).toEqual([b]);
    expect(history()).toEqual([]);
    expect(await foreshadowTitles(a)).toEqual([]);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("切替後に返った削除は、元の作品の id でゴミ箱の記録を呼ぶ", async () => {
    const { a, b } = await openA();
    await useForeshadowStore.getState().load(a);
    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "foreshadow_delete",
      start: () => removeIn(a),
    });

    expect(captureForeshadowDeletion).toHaveBeenCalledTimes(1);
    expect(captureForeshadowDeletion).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: a }),
    );
    expect(history()).toEqual([]);
  });

  it.each([
    {
      operation: "更新",
      cmd: "foreshadow_update",
      start: updateIn,
      message: "伏線の更新に失敗しました",
    },
    {
      operation: "削除",
      cmd: "foreshadow_delete",
      start: removeIn,
      message: "伏線の削除に失敗しました",
    },
  ])(
    "$operationの失敗が切替後に返ると通知し、切替先の一覧と全体の Undo は変えない",
    async ({ cmd, start, message }) => {
      const { a, b } = await openA();
      await useForeshadowStore.getState().load(a);
      await switchWhileWriting({
        b,
        isTarget: (name) => name === cmd,
        start: () => start(a),
        fails: true,
      });

      expect(listedForeshadows()).toEqual([b]);
      expect(history()).toEqual([]);
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError).toHaveBeenCalledWith(message);
    },
  );
});

describe("伏線の編集: 切替の窓で始まった保存", () => {
  async function saveTitleAndLink(a: string) {
    await useForeshadowStore.getState().load(a);
    const item = useForeshadowStore
      .getState()
      .items.find((row) => row.id === `${a}-fs`)!;
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(<EditForeshadowDialog open item={item} onClose={() => {}} />);
    await user.click(screen.getByTestId("edit-foreshadow-add-codex"));
    await user.click(
      await screen.findByTestId(
        `edit-foreshadow-codex-option-${a}-codex`,
        {},
        { timeout: 10_000 },
      ),
    );
    const title = screen.getByTestId("edit-foreshadow-title-input");
    await user.clear(title);
    await user.type(title, "改題");
    return () => fireEvent.click(screen.getByTestId("edit-foreshadow-save"));
  }

  const linkedCodex = (projectId: string) =>
    rows(
      "SELECT codex_entry_id FROM foreshadow_codex_links WHERE foreshadow_id = ?",
      [`${projectId}-fs`],
    );

  it("対照: 切替なしの保存は題名と紐づけを一覧へ反映する", async () => {
    const { a } = await openA();
    const save = await saveTitleAndLink(a);
    await act(async () => {
      save();
    });
    // 保存は更新と紐づけの書込みが続くので、混むと固定の待ちでは足りない。最後の
    // 一覧への反映まで待つ。続く settle は、余分な反映や通知が無いかを見る分。
    await act(() =>
      vi.waitFor(
        () => expect(publishAuthoritativeForeshadowRows).toHaveBeenCalled(),
        { timeout: 10_000 },
      ),
    );
    await settle();

    expect(await foreshadowTitles(a)).toEqual([{ title: "改題" }]);
    expect(await linkedCodex(a)).toEqual([{ codex_entry_id: `${a}-codex` }]);
    expect(publishAuthoritativeForeshadowRows).toHaveBeenCalledTimes(1);
    expect(toastError).not.toHaveBeenCalled();
    // 待ちの上限（10 秒）が試験の上限で先に切れないようにする。
  }, 60_000);

  it("切替後も題名と紐づけを元の作品に保存し、切替先の一覧には入れない", async () => {
    const { a, b } = await openA();
    const save = await saveTitleAndLink(a);

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "foreshadow_update",
      start: save,
    });

    expect(await foreshadowTitles(a)).toEqual([{ title: "改題" }]);
    expect(await linkedCodex(a)).toEqual([{ codex_entry_id: `${a}-codex` }]);
    expect(await linkedCodex(b)).toEqual([]);
    expect(listedForeshadows()).toEqual([b]);
    expect(publishAuthoritativeForeshadowRows).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("タグ: 切替の窓で始まった付与", () => {
  async function openTagList(a: string, onTagsChange: () => void) {
    await run(
      "INSERT INTO codex_tags (id, project_id, name) VALUES (?, ?, ?)",
      [`${a}-tag`, a, `${a}-tag`],
    );
    const user = userEvent.setup();
    render(
      <TagSelector
        entityKind="codex"
        entryId={`${a}-codex`}
        entryType="character"
        selectedTags={[]}
        onTagsChange={onTagsChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "+ タグを追加" }));
    await screen.findByText(`${a}-tag`);
    return user;
  }

  const links = (projectId: string) =>
    rows("SELECT tag_id FROM codex_entry_tags WHERE entry_id = ?", [
      `${projectId}-codex`,
    ]);

  it("対照: 切替なしの付与は全体の Undo に入る", async () => {
    const { a } = await openA();
    const user = await openTagList(a, vi.fn());
    await user.click(screen.getByText(`${a}-tag`));
    await settle();

    expect(history()).toEqual(["tags"]);
    expect(await links(a)).toHaveLength(1);
  });

  it("付与の応答が切替の後に返っても、切替先の全体の Undo に段が増えず、元からあった段を取り消せる", async () => {
    const { a, b } = await openA();
    const onTagsChange = vi.fn();
    const user = await openTagList(a, onTagsChange);

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "entity_tags_set",
      start: () => user.click(screen.getByText(`${a}-tag`)),
      afterSwitch: () => createForeshadowIn(b),
    });

    expect(history()).toEqual(["foreshadow"]);
    // 切替の前の先回りの表示の 1 回だけ。
    expect(onTagsChange).toHaveBeenCalledTimes(1);
    expect(await links(a)).toHaveLength(1);
    await act(() => useGlobalHistoryStore.getState().undo());
    expect(await foreshadowTitles(b)).toHaveLength(1);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("付与の失敗が切替後に返ると通知し、画面は戻さない", async () => {
    const { a, b } = await openA();
    const onTagsChange = vi.fn();
    const user = await openTagList(a, onTagsChange);

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "entity_tags_set",
      start: () => user.click(screen.getByText(`${a}-tag`)),
      fails: true,
    });

    expect(history()).toEqual([]);
    expect(onTagsChange).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(
      "タグの保存に失敗しました",
      expect.anything(),
    );
  });
});

describe("タグ: 切替の窓で始まった作成", () => {
  async function openSelector(a: string, onTagsChange: () => void) {
    const user = userEvent.setup();
    render(
      <TagSelector
        entityKind="codex"
        entryId={`${a}-codex`}
        entryType="character"
        selectedTags={[]}
        onTagsChange={onTagsChange}
      />,
    );
    await user.click(screen.getByRole("button", { name: "+ タグを追加" }));
    await user.click(screen.getByRole("button", { name: "+ 新規作成" }));
    return user;
  }

  const definedTags = (projectId: string) =>
    rows("SELECT name FROM codex_tags WHERE project_id = ?", [projectId]);

  it("対照: 切替なしの作成は一覧と全体の Undo に入る", async () => {
    const { a } = await openA();
    const onTagsChange = vi.fn();
    const user = await openSelector(a, onTagsChange);
    await user.type(screen.getByPlaceholderText("タグ名"), "a-tag{Enter}");
    await settle();

    expect(screen.getByText("a-tag")).toBeInTheDocument();
    expect(history()).toEqual(["tags"]);
    expect(onTagsChange).toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("作ったタグは切替後の一覧と全体の Undo に入らず、元の作品の DB に残る", async () => {
    const { a, b } = await openA();
    const onTagsChange = vi.fn();
    const user = await openSelector(a, onTagsChange);
    await user.type(screen.getByPlaceholderText("タグ名"), "a-tag");

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "codex_mutate",
      start: () => user.keyboard("{Enter}"),
    });

    expect(screen.queryByText("a-tag")).not.toBeInTheDocument();
    expect(history()).toEqual([]);
    expect(onTagsChange).not.toHaveBeenCalled();
    expect(await definedTags(a)).toHaveLength(1);
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each([
    {
      operation: "作成",
      cmd: "codex_mutate",
      message: "タグの作成に失敗しました",
      defined: 0,
      calls: 0,
    },
    {
      operation: "作成に続く付与",
      cmd: "entity_tags_set",
      message: "タグの関連付けに失敗しました",
      defined: 1,
      calls: 1,
    },
  ])(
    "$operationの失敗が切替後に返ると通知し、画面と全体の Undo は変えない",
    async ({ cmd, message, defined, calls }) => {
      const { a, b } = await openA();
      const onTagsChange = vi.fn();
      const user = await openSelector(a, onTagsChange);
      await user.type(screen.getByPlaceholderText("タグ名"), "a-tag");

      await switchWhileWriting({
        b,
        isTarget: (name) => name === cmd,
        start: () => user.keyboard("{Enter}"),
        fails: true,
      });

      expect(history()).toEqual([]);
      expect(onTagsChange).toHaveBeenCalledTimes(calls);
      expect(await definedTags(a)).toHaveLength(defined);
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError).toHaveBeenCalledWith(message, expect.anything());
    },
  );

  it("作成の後の読み直しが取り消された時は、切替後に通知しない", async () => {
    const { a, b } = await openA();
    const user = await openSelector(a, vi.fn());
    await user.type(screen.getByPlaceholderText("タグ名"), "a-tag");

    await switchWhileWriting({
      b,
      isTarget: (cmd, args) =>
        cmd === "db_execute" && /from "codex_tags"/i.test(String(args?.sql)),
      start: () => user.keyboard("{Enter}"),
      fails: true,
      failure: Object.assign(new Error("read cancelled"), {
        code: "IPC_READ_CANCELLED",
      }),
    });

    expect(await definedTags(a)).toHaveLength(1);
    expect(toastError).not.toHaveBeenCalled();
  });

  it("作成の取り消し段のやり直しの続きは、切替後の一覧に前の作品のタグを足さない", async () => {
    const { a, b } = await openA();
    const user = await openSelector(a, vi.fn());
    await user.type(screen.getByPlaceholderText("タグ名"), "a-tag{Enter}");
    await settle();
    await act(() => useGlobalHistoryStore.getState().undo());
    expect(screen.queryByText("a-tag")).not.toBeInTheDocument();
    const command = useGlobalHistoryStore.getState().future[0]!;
    let failure: unknown;

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "codex_mutate",
      start: () =>
        command.redo().catch((error: unknown) => {
          failure = error;
        }),
    });

    expect(failure).toBeUndefined();
    expect(screen.queryByText("a-tag")).not.toBeInTheDocument();
    expect(await definedTags(a)).toHaveLength(1);
    expect(toastError).not.toHaveBeenCalled();
  });
});

describe("地図の板: 切替の窓で始まった作成", () => {
  async function openCreateForm(a: string) {
    useMapStore.getState().setActiveBoardId(`${a}-board`);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(<MapHeader />);
    await screen.findByText(`${a} の板`);
    await user.click(screen.getByTitle("ボードを切り替え"));
    await user.click(
      await screen.findByRole("menuitem", { name: /新規ボード/ }),
    );
    await user.type(await screen.findByRole("textbox"), "窓の板");
    return user;
  }

  async function listedBoards(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTitle("ボードを切り替え"));
    return (await screen.findAllByRole("menuitem"))
      .map((row) => row.textContent ?? "")
      .filter((title) => !title.includes("新規ボード"));
  }

  it("対照: 切替なしの作成は板の一覧に入る", async () => {
    const { a } = await openA();
    const user = await openCreateForm(a);
    await user.keyboard("{Enter}");
    await settle();

    expect(await listedBoards(user)).toContain("窓の板");
  });

  it("作った板は切替後の一覧に出ず、元の作品の DB に残る", async () => {
    const { a, b } = await openA();
    const user = await openCreateForm(a);

    await switchWhileWriting({
      b,
      isTarget: (cmd, args) =>
        cmd === "db_execute" &&
        /insert into "map_boards"/i.test(String(args?.sql)),
      start: () => user.keyboard("{Enter}"),
    });

    // ここで板を選び直すと一覧を読み直して混入が消えるので、そのまま開く。
    expect(await listedBoards(user)).toEqual(["Main", `${b} の板`]);
    expect(
      await rows(
        "SELECT title FROM map_boards WHERE project_id = ? AND title = ?",
        [a, "窓の板"],
      ),
    ).toHaveLength(1);
  });

  async function duplicateButton(a: string) {
    useMapStore.getState().setActiveBoardId(`${a}-board`);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    render(<MapHeader />);
    await screen.findByText(`${a} の板`);
    await user.click(screen.getByTitle("ボードを切り替え"));
    const button = await screen.findByRole("button", {
      name: `「${a} の板」を複製`,
    });
    return () => fireEvent.click(button);
  }

  const copiedBoards = (projectId: string) =>
    rows(
      "SELECT id FROM map_boards WHERE project_id = ? AND id NOT IN (?, ?)",
      [projectId, `${projectId}-board`, `${projectId}-main-board`],
    );

  it("対照: 切替なしの複製は複製した板が選択中になる", async () => {
    const { a } = await openA();
    const duplicate = await duplicateButton(a);
    await duplicate();
    await settle();

    const copies = await copiedBoards(a);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toEqual({ id: useMapStore.getState().activeBoardId });
  });

  it("複製した板は切替後の選択中の板にならず、元の作品の DB に残る", async () => {
    const { a, b } = await openA();
    const duplicate = await duplicateButton(a);

    await switchWhileWriting({
      b,
      isTarget: (cmd) => cmd === "map_write_bundle",
      start: duplicate,
    });

    const copies = await copiedBoards(a);
    expect(copies).toHaveLength(1);
    expect(copies[0]).not.toEqual({
      id: useMapStore.getState().activeBoardId,
    });
    expect(toastError).not.toHaveBeenCalled();
  });
});
