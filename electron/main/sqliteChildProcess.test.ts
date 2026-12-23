import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  openSqliteInChildProcess,
  type OpenSqliteOptions,
  type SqliteChildDb,
} from "./sqliteChildProcess.testSupport.js";

let dir = "";
let opened: SqliteChildDb[] = [];

async function open(file: string, options?: OpenSqliteOptions) {
  const db = await openSqliteInChildProcess(file, options);
  opened.push(db);
  return db;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilGone(pid: number): Promise<void> {
  for (let i = 0; i < 500 && alive(pid); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(alive(pid)).toBe(false);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "grimodex-sqlite-child-"));
  opened = [];
});

afterEach(async () => {
  for (const db of opened) await db.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

describe("openSqliteInChildProcess", () => {
  it("BigInt・Uint8Array・null・文字列・整数が、子を経由しても型と値が変わらない", async () => {
    const file = path.join(dir, "round.db");
    const db = await open(file, { readBigInts: true });
    await db.exec(
      "CREATE TABLE t(big INTEGER, bytes BLOB, absent TEXT, text TEXT, small INTEGER)",
    );
    const bytes = Uint8Array.of(0, 1, 254, 255);
    await db
      .prepare("INSERT INTO t VALUES (?, ?, ?, ?, ?)")
      .run(9007199254740993n, bytes, null, "テキスト", 42);

    const row = await db
      .prepare("SELECT big, bytes, absent, text, small FROM t")
      .get();
    expect(row).toEqual({
      big: 9007199254740993n,
      bytes,
      absent: null,
      text: "テキスト",
      small: 42n,
    });
    expect(row?.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(row?.bytes)).toBe(false);
    expect(await db.prepare("SELECT ? AS echo").all(1n << 62n)).toEqual([
      { echo: 1n << 62n },
    ]);

    const plain = await open(file);
    expect(await plain.prepare("SELECT small, absent FROM t").all()).toEqual([
      { small: 42, absent: null },
    ]);
    expect(
      await plain.prepare("SELECT 1 FROM t WHERE 0").get(),
    ).toBeUndefined();
  });

  it("SQL の失敗は、その依頼だけを失敗にし、子は続けて応答する", async () => {
    const db = await open(path.join(dir, "sql.db"));
    await expect(db.prepare("SELEC nope").all()).rejects.toThrow(
      /syntax error/,
    );
    await expect(db.prepare("SELECT 1 AS one").get()).resolves.toEqual({
      one: 1,
    });
  });

  it("readOnly で開いた接続は書込みを拒む", async () => {
    const file = path.join(dir, "readonly.db");
    const writer = await open(file);
    await writer.exec("CREATE TABLE t(v INTEGER)");
    await writer.close();

    const reader = await open(file, { readOnly: true });
    await expect(
      reader.prepare("INSERT INTO t VALUES (1)").run(),
    ).rejects.toThrow(/readonly/);
  });

  it("名前付きの引数はオブジェクトで渡り、DatabaseSync と同じ行と件数を返す", async () => {
    const db = await open(path.join(dir, "named.db"));
    await db.exec("CREATE TABLE t(id TEXT, n INTEGER)");
    await db.exec("INSERT INTO t VALUES ('a', 1), ('b', 2), ('c', 3)");

    expect(
      await db.prepare("SELECT n FROM t WHERE id = :id").get({ id: "b" }),
    ).toEqual({ n: 2 });
    expect(
      await db
        .prepare("SELECT id FROM t WHERE n >= $min ORDER BY id")
        .all({ min: 2 }),
    ).toEqual([{ id: "b" }, { id: "c" }]);
    expect(
      await db
        .prepare("UPDATE t SET n = :n WHERE id = :id")
        .run({ id: "a", n: 9 }),
    ).toMatchObject({ changes: 1 });
    expect(
      await db.prepare("SELECT n FROM t WHERE id = :id").get({ id: "a" }),
    ).toEqual({ n: 9 });
    expect(
      await db.prepare("SELECT n FROM t WHERE id = :id").get({ id: "none" }),
    ).toBeUndefined();
  });

  it("子が予定外に止まると、以後の依頼と close が失敗を返し、子は残らない", async () => {
    const db = await open(path.join(dir, "dead.db"));
    const pid = db.pid;
    if (pid === undefined) throw new Error("the child has no pid");
    process.kill(pid, "SIGKILL");
    await waitUntilGone(pid);

    await expect(db.prepare("SELECT 1").get()).rejects.toThrow(
      /exited unexpectedly/,
    );
    await expect(db.prepare("SELECT 1").get()).rejects.toThrow(
      /exited unexpectedly/,
    );
    await expect(db.close()).rejects.toThrow(/exited unexpectedly/);
  });

  it("依頼が時間内に返らなければ、その依頼を失敗にし、子を止める", async () => {
    const file = path.join(dir, "lock.db");
    const holder = await open(file);
    await holder.exec("CREATE TABLE t(v INTEGER)");
    await holder.exec("BEGIN IMMEDIATE");

    const waiter = await open(file, { requestTimeoutMs: 300 });
    const pid = waiter.pid;
    if (pid === undefined) throw new Error("the child has no pid");
    await expect(
      waiter.prepare("INSERT INTO t VALUES (1)").run(),
    ).rejects.toThrow(/did not answer within 300 ms/);
    await expect(waiter.close()).rejects.toThrow(
      /did not answer within 300 ms/,
    );
    await waitUntilGone(pid);

    await holder.exec("ROLLBACK");
    await holder.close();
  });

  it("close の後は子が残らず、以後の依頼は closed で失敗し、close は何度呼んでも同じ結果になる", async () => {
    const db = await open(path.join(dir, "close.db"));
    const pid = db.pid;
    if (pid === undefined) throw new Error("the child has no pid");
    await db.close();
    expect(alive(pid)).toBe(false);

    await expect(db.prepare("SELECT 1").get()).rejects.toThrow(/closed/);
    await expect(db.close()).resolves.toBeUndefined();
  });

  it("開けない file では、子を止めてから開けなかった理由を投げる", async () => {
    await expect(
      openSqliteInChildProcess(path.join(dir, "missing", "none.db"), {
        readOnly: true,
      }),
    ).rejects.toThrow(/unable to open/);
  });
});
