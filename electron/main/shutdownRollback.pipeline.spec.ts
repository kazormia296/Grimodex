import { mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openSqliteInChildProcess } from "./sqliteChildProcess.testSupport.js";

it("書込み中の子が終了しても WAL から確定済みの行だけを復元する", async () => {
  const dir = mkdtempSync(join(process.cwd(), ".shutdown-rollback-"));
  const file = join(dir, "grimodex.db");
  try {
    const writer = await openSqliteInChildProcess(file);
    try {
      await writer.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA cache_size = 4;
        PRAGMA cache_spill = ON;
        CREATE TABLE probe(id INTEGER PRIMARY KEY, payload BLOB);
        INSERT INTO probe VALUES (1, zeroblob(1));
      `);
      const committedSize = statSync(`${file}-wal`).size;
      await writer.exec(`
        BEGIN IMMEDIATE;
        WITH RECURSIVE ids(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM ids WHERE i < 128)
        INSERT INTO probe SELECT i, zeroblob(4096) FROM ids;
      `);
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(committedSize);
      const pid = writer.pid;
      if (pid === undefined || pid <= 0) throw new Error("missing child PID");
      process.kill(pid, "SIGKILL");
      await vi.waitFor(
        () => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/),
        {
          timeout: 5_000,
        },
      );
      await expect(writer.close()).rejects.toThrow(/exited unexpectedly/);
    } finally {
      await writer.close().catch(() => undefined);
    }

    const reopened = await openSqliteInChildProcess(file);
    try {
      expect(await reopened.prepare("SELECT id FROM probe").all()).toEqual([
        { id: 1 },
      ]);
      expect(await reopened.prepare("PRAGMA integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
