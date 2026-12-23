/**
 * 試験の SQLite 接続を子 process で開く（試験専用。製品の bundle からは import しない）。
 *
 * 形は `DatabaseSync` と同じで、各操作は Promise になる。子は同じ Node の `node:sqlite` で
 * DB を開き、依頼（id 付き）を 1 件ずつ受けて結果を返す。子の終了・失敗・時間切れは、
 * 待ち中と以後の依頼、および close で失敗として返す。
 */
import { spawn, type ChildProcess } from "node:child_process";

export type SqliteValue = null | number | bigint | string | Uint8Array;
export type SqliteRow = Record<string, SqliteValue>;
export type SqliteRunResult = {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
};

/** 名前付きの引数（`:name` など）は、`DatabaseSync` と同じくオブジェクトで渡す。 */
export type SqliteNamedParams = Record<string, SqliteValue>;

export interface SqliteStatement {
  all(...params: SqliteValue[]): Promise<SqliteRow[]>;
  all(named: SqliteNamedParams): Promise<SqliteRow[]>;
  get(...params: SqliteValue[]): Promise<SqliteRow | undefined>;
  get(named: SqliteNamedParams): Promise<SqliteRow | undefined>;
  run(...params: SqliteValue[]): Promise<SqliteRunResult>;
  run(named: SqliteNamedParams): Promise<SqliteRunResult>;
}

export interface SqliteChildDb {
  /** 子 process の PID。自分の子であることを確かめる目的でだけ使う。 */
  readonly pid: number | undefined;
  prepare(sql: string): SqliteStatement;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface OpenSqliteOptions {
  readOnly?: boolean;
  /** 整数を BigInt で返す。既定は `DatabaseSync` と同じ number。 */
  readBigInts?: boolean;
  /** 依頼 1 件の上限。子が応答しなければ失敗にし、その子を止める。 */
  requestTimeoutMs?: number;
}

type Op = "open" | "all" | "get" | "run" | "exec" | "close";

type Reply =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { message: string; code: string | null } };

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type ExitInfo = { code: number | null; signal: NodeJS.Signals | null };

const OPEN_TIMEOUT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_REPLY_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 10_000;
const KILL_EXIT_TIMEOUT_MS = 5_000;
const LABEL_MAX = 160;
const STDERR_TAIL_MAX = 2_000;

// 子は親と同じ Node で動く。値は IPC の advanced 形式（構造化複製）で運ぶので、
// BigInt・Uint8Array・null が変わらない。
const CHILD_SCRIPT = `
const { DatabaseSync } = require("node:sqlite");
let db = null;
let readBigInts = false;
process.on("message", (request) => {
  const id = request.id;
  const op = request.op;
  try {
    if (op === "open") {
      db = new DatabaseSync(request.file, { readOnly: request.readOnly === true });
      db.exec("PRAGMA busy_timeout = 10000");
      readBigInts = request.readBigInts === true;
      process.send({ id: id, ok: true, value: null });
    } else if (op === "close") {
      if (db) db.close();
      db = null;
      process.send({ id: id, ok: true, value: null }, () => process.exit(0));
    } else {
      if (!db) throw new Error("the database is not open");
      if (op === "exec") {
        db.exec(request.sql);
        process.send({ id: id, ok: true, value: null });
      } else if (op === "all" || op === "get" || op === "run") {
        const statement = db.prepare(request.sql);
        statement.setReadBigInts(readBigInts);
        // 位置の引数は配列、名前付きの引数はオブジェクトで届く。
        const call = (method) =>
          Array.isArray(request.params)
            ? statement[method](...request.params)
            : statement[method](request.params);
        let value;
        if (op === "all") value = call("all");
        else if (op === "get") value = call("get") ?? null;
        else value = call("run");
        process.send({ id: id, ok: true, value: value });
      } else {
        throw new Error("unknown operation: " + op);
      }
    }
  } catch (error) {
    process.send({
      id: id,
      ok: false,
      error: {
        message: String(error && error.message),
        code: error && error.code !== undefined ? String(error.code) : null,
      },
    });
  }
});
process.on("disconnect", () => {
  try {
    if (db) db.close();
  } catch (_) {
    // The parent is gone; the process ends below either way.
  }
  process.exit(0);
});
`;

/** 生きている子の台帳。親の終了時に、ここに残る自分の子だけを止める。 */
const liveChildren = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of liveChildren) child.kill("SIGKILL");
});

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function sqliteError(error: { message: string; code: string | null }): Error {
  return Object.assign(new Error(error.message), { code: error.code });
}

class SqliteChildSession {
  readonly child: ChildProcess;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly exitWaiters = new Set<() => void>();
  private failure: Error | undefined;
  private exited: ExitInfo | undefined;
  private closing: Promise<void> | undefined;
  private stderrTail = "";

  constructor() {
    this.child = spawn(
      process.execPath,
      ["--no-warnings", "-e", CHILD_SCRIPT],
      {
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        serialization: "advanced",
        windowsHide: true,
      },
    );
    liveChildren.add(this.child);
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(
        -STDERR_TAIL_MAX,
      );
    });
    this.child.on("message", (message: unknown) => this.onMessage(message));
    this.child.on("error", (error: Error) => {
      // A failed spawn emits no exit event, so the child is recorded as gone here.
      if (this.child.pid === undefined) this.markExited(null, null);
      this.fail(new Error(`sqlite child process error: ${error.message}`));
    });
    this.child.on("exit", (code, signal) => this.onExit({ code, signal }));
  }

  /** 閉じ始めた後と、失敗の後は、新しい依頼を送らずに reject する。 */
  request(
    op: Op,
    body: Record<string, unknown>,
    label: string,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.closing) {
      return Promise.reject(
        new Error(`sqlite child process is closed: ${label}`),
      );
    }
    return this.dispatch(op, body, label, timeoutMs);
  }

  close(): Promise<void> {
    this.closing ??= this.runClose();
    return this.closing;
  }

  private dispatch(
    op: Op,
    body: Record<string, unknown>,
    label: string,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.seq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(
          new Error(
            `sqlite child process did not answer within ${timeoutMs} ms: ${label}`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.send({ id, op, ...body }, (error) => {
          if (error) this.fail(toError(error));
        });
      } catch (error) {
        this.take(id)?.reject(toError(error));
        this.fail(toError(error));
      }
    });
  }

  private take(id: number): Pending | undefined {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    return entry;
  }

  private onMessage(raw: unknown): void {
    const reply = raw as Reply;
    const entry = this.take(reply.id);
    if (!entry) return;
    if (reply.ok) entry.resolve(reply.value);
    else entry.reject(sqliteError(reply.error));
  }

  /** 最初の失敗だけを記録し、待ち中の依頼を全部 reject して、自分の子を止める。 */
  private fail(error: Error): void {
    const first = (this.failure ??= error);
    for (const id of [...this.pending.keys()]) this.take(id)?.reject(first);
    if (!this.exited) this.child.kill("SIGKILL");
  }

  private onExit(info: ExitInfo): void {
    this.markExited(info.code, info.signal);
    // close の依頼の後に、終了コード 0 で止まるのだけが予定どおり。
    const expected =
      this.closing !== undefined && info.code === 0 && info.signal === null;
    if (expected) return;
    const tail = this.stderrTail.trim();
    this.fail(
      new Error(
        `sqlite child process exited unexpectedly (code ${info.code}, signal ${info.signal})` +
          (tail ? `: ${tail}` : ""),
      ),
    );
  }

  private markExited(code: number | null, signal: NodeJS.Signals | null): void {
    this.exited ??= { code, signal };
    liveChildren.delete(this.child);
    for (const wake of [...this.exitWaiters]) wake();
    this.exitWaiters.clear();
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.exitWaiters.delete(wake);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.exitWaiters.delete(wake);
        resolve(false);
      }, ms);
      this.exitWaiters.add(wake);
    });
  }

  private async runClose(): Promise<void> {
    if (!this.failure && !this.exited) {
      try {
        await this.dispatch("close", {}, "close", CLOSE_REPLY_TIMEOUT_MS);
      } catch (error) {
        this.fail(toError(error));
      }
    }
    if (!this.exited && !(await this.waitForExit(EXIT_TIMEOUT_MS))) {
      this.fail(
        new Error(
          `sqlite child process did not exit within ${EXIT_TIMEOUT_MS} ms after close`,
        ),
      );
      await this.waitForExit(KILL_EXIT_TIMEOUT_MS);
    }
    if (this.failure) throw this.failure;
    if (!this.exited)
      throw new Error("sqlite child process exit is not confirmed");
  }
}

function labelOf(op: string, sql: string): string {
  return `${op} ${sql.replace(/\s+/g, " ").slice(0, LABEL_MAX)}`;
}

/** 子へ渡す束縛。位置の引数は配列、名前付きの引数はオブジェクト。 */
type SqliteBinding = SqliteValue[] | SqliteNamedParams;

function isNamedParams(value: unknown): value is SqliteNamedParams {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/** 呼び出しの引数を束縛の形にする。名前付きの引数は 1 つのオブジェクトで来る。 */
function bindingOf(args: unknown[]): SqliteBinding {
  const [only] = args;
  if (args.length === 1 && isNamedParams(only)) return only;
  return args as SqliteValue[];
}

function handleOf(
  session: SqliteChildSession,
  timeoutMs: number,
): SqliteChildDb {
  const run = (
    op: "all" | "get" | "run" | "exec",
    sql: string,
    params: SqliteBinding,
  ) => session.request(op, { sql, params }, labelOf(op, sql), timeoutMs);
  return {
    get pid() {
      return session.child.pid;
    },
    prepare(sql: string): SqliteStatement {
      return {
        all: async (...args: unknown[]) =>
          (await run("all", sql, bindingOf(args))) as SqliteRow[],
        get: async (...args: unknown[]) =>
          ((await run("get", sql, bindingOf(args))) ?? undefined) as
            | SqliteRow
            | undefined,
        run: async (...args: unknown[]) =>
          (await run("run", sql, bindingOf(args))) as SqliteRunResult,
      };
    },
    async exec(sql: string): Promise<void> {
      await run("exec", sql, []);
    },
    close: () => session.close(),
  };
}

/**
 * 子 process で DB を開き、`DatabaseSync` と同じ形の接続を返す。
 * 開けなかった場合は、子を止めてから開けなかった理由を投げる。
 */
export async function openSqliteInChildProcess(
  file: string,
  options: OpenSqliteOptions = {},
): Promise<SqliteChildDb> {
  const session = new SqliteChildSession();
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  try {
    await session.request(
      "open",
      {
        file,
        readOnly: options.readOnly === true,
        readBigInts: options.readBigInts === true,
      },
      `open ${file}`,
      OPEN_TIMEOUT_MS,
    );
  } catch (error) {
    const cause = toError(error);
    const closeError = await session.close().then(
      () => undefined,
      (closing: unknown) => toError(closing),
    );
    if (closeError) {
      throw new Error(`${cause.message}; ${closeError.message}`, {
        cause: error,
      });
    }
    throw cause;
  }
  return handleOf(session, timeoutMs);
}
