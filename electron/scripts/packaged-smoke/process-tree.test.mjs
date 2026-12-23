import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { setTimeout } from "node:timers";

import {
  groupAlive,
  launchOwned,
  processesUnder,
  settlesWithin,
  terminateOwned,
  terminationProven,
} from "./process-tree.mjs";

// POSIX の process group と終了の証拠の試験（Windows の taskkill は hosted でだけ確かめる）
const posixOnly = { skip: process.platform === "win32" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function nodeChild(script, exeDir) {
  return launchOwned({
    command: process.execPath,
    args: ["-e", script],
    env: { ...process.env },
    cwd: os.tmpdir(),
    exeDir,
    label: "test",
  });
}

test(
  "SIGTERM で終わる子: close と process group の消滅を証拠にして ok",
  posixOnly,
  async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "gps-pt-"));
    const owner = nodeChild("setInterval(() => {}, 1000)", empty);
    await sleep(200);
    assert.equal(owner.isAlive(), true);
    const evidence = await terminateOwned(owner, {
      graceMs: 5000,
      forceMs: 5000,
      settleMs: 2000,
    });
    assert.equal(evidence.ok, true, JSON.stringify(evidence));
    assert.equal(evidence.forced, false);
    assert.equal(evidence.groupGone, true);
    assert.deepEqual(evidence.residual, []);
    assert.equal(evidence.closed.signal, "SIGTERM");
  },
);

test(
  "直接の子が終わっても group に孫が残れば、group に SIGKILL を送り、group が消えてから ok（close だけを証拠にしない）",
  posixOnly,
  async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "gps-pt-"));
    // 孫は SIGTERM を無視して同じ group に残る。直接の子は SIGTERM で終わる
    const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
    setInterval(() => {}, 1000);
  `;
    const owner = nodeChild(script, empty);
    await sleep(500);
    const evidence = await terminateOwned(owner, {
      graceMs: 3000,
      forceMs: 5000,
      settleMs: 3000,
    });
    assert.equal(evidence.forced, true, JSON.stringify(evidence));
    assert.ok(evidence.steps.includes("SIGKILL(group)"));
    assert.equal(evidence.groupGone, true);
    assert.equal(evidence.ok, true);
    assert.equal(groupAlive(owner.pgid), false);
  },
);

test(
  "path の走査で見つけた owner でない process は kill せず、残存として ok を false にする（node の copy を一時 dir に置く）",
  { skip: process.platform !== "linux" },
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gps-nodecopy-"));
    const copy = path.join(dir, "node");
    fs.copyFileSync(process.execPath, copy);
    fs.chmodSync(copy, 0o755);
    // owner でない process: 同じ copy から別の process group で起動する（harness が起動していない利用者の process の代役）
    const { spawn } = await import("node:child_process");
    const stranger = spawn(copy, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const owner = launchOwned({
      command: copy,
      args: ["-e", "setInterval(() => {}, 1000)"],
      env: process.env,
      cwd: dir,
      exeDir: dir,
      label: "owned",
    });
    try {
      await sleep(300);
      const found = processesUnder(dir);
      assert.ok(
        found.includes(owner.pid) && found.includes(stranger.pid),
        JSON.stringify(found),
      );
      const evidence = await terminateOwned(owner, {
        graceMs: 5000,
        forceMs: 5000,
        settleMs: 1000,
      });
      assert.equal(evidence.closed != null, true);
      assert.deepEqual(evidence.residual, [stranger.pid]);
      assert.equal(evidence.ok, false);
      // owner でない process は生きている（kill していない）
      assert.doesNotThrow(() => process.kill(stranger.pid, 0));
    } finally {
      try {
        process.kill(stranger.pid, "SIGKILL");
      } catch {
        /* 終わっている */
      }
      try {
        process.kill(-owner.pgid, "SIGKILL");
      } catch {
        /* 終わっている */
      }
      await sleep(200);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Linux の走査: exe を読めない（EACCES。non-dumpable な sandbox の子）process は cmdline の argv[0] で照合する。消えた process は飛ばす", () => {
  const proc = {
    list: () => ["10", "11", "12", "13", "self"],
    exe: (pid) => {
      if (pid === "10" || pid === "13")
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (pid === "12")
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return pid === "11" ? "/usr/bin/ssh-agent" : "";
    },
    cmdline: (pid) => {
      if (pid === "13")
        throw Object.assign(new Error("hidepid"), { code: "EACCES" });
      return "/opt/app/grimodex\0--type=zygote\0";
    },
  };
  assert.deepEqual(processesUnder("/opt/app", "linux", { proc }), [10]);
  // 走査そのものが失敗したら null（観測できない）。[] にしない
  assert.equal(
    processesUnder("/opt/app", "linux", {
      proc: {
        ...proc,
        list: () => {
          throw new Error("no /proc");
        },
      },
    }),
    null,
  );
  assert.equal(
    processesUnder("/opt/app", "darwin", {
      exec: () => {
        throw new Error("ps");
      },
    }),
    null,
  );
  assert.deepEqual(
    processesUnder("/opt/app", "darwin", {
      exec: () =>
        "  10 /opt/app/Contents/MacOS/Grimodex --x\n  11 /opt/application/x\n",
    }),
    [10],
  );
});

/** 終わった子の owner の代役（配線の試験用。process を作らない） */
function closedOwner(platform) {
  const closed = { code: 0, signal: null, at: Date.now() };
  return {
    label: "fake",
    platform,
    pid: 424242,
    pgid: platform === "win32" ? null : 424242,
    exeDir: "/opt/app",
    exited: Promise.resolve(closed),
    isAlive: () => false,
    closed: () => closed,
    spawnError: () => null,
  };
}

function linuxWrapper(groupGoneAt = 0) {
  const calls = [];
  let now = 0;
  let closed = null;
  let killed = false;
  const { promise, resolve } = Promise.withResolvers();
  const wrapper = path.resolve(
    import.meta.dirname,
    "../../../scripts/local-ci-xvfb.mjs",
  );
  const exeDir = fs.realpathSync(import.meta.dirname);
  const app = path.join(exeDir, "run.mjs");
  const owner = {
    ...closedOwner("linux"),
    exeDir,
    child: { spawnargs: [process.execPath, wrapper, app] },
    exited: promise,
    isAlive: () => !closed,
    closed: () => closed,
  };
  const close = () => {
    closed = { code: 0, signal: null, at: now };
    resolve(closed);
  };
  const deps = {
    proc: {
      list: () => [],
      children: (pid) => (pid === owner.pid ? [51] : []),
      exe: () => app,
      cmdline: () => "grimodex\0--log-net-log=test\0",
    },
    now: () => now,
    sleep: async (ms) => {
      calls.push(ms);
      now += ms;
    },
    killPid: (pid, signal) => {
      calls.push([pid, signal]);
      close();
    },
    groupAlive: () => !killed && (!closed || now < groupGoneAt),
    killGroup: (pgid, signal) => {
      calls.push([pgid, signal]);
      killed = true;
      if (!closed) close();
    },
  };
  return { owner, deps, calls, close };
}

test("Linux wrapper: 再探索で見つけた直下の本体だけに SIGTERM を送る", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.children = (pid) =>
    pid === owner.pid && deps.now() >= 50 ? [48, 49, 50, 51] : [];
  deps.proc.exe = (pid) => {
    if (pid === 48) throw new Error("EACCES");
    return pid === 49 ? `${owner.exeDir}-other/x` : owner.child.spawnargs[2];
  };
  deps.proc.cmdline = (pid) =>
    pid === 50 ? "grimodex\0--type=utility\0" : "/opt/app/grimodex\0";
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [50, [51, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["SIGTERM(app)"]);
  assert.equal(result.forced, false);
  assert.equal(result.ok, true);
});

test("Linux wrapper: 同じ dir の補助だけが直下にいれば wrapper に SIGTERM を送る", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.exe = () => path.join(owner.exeDir, "process-tree.mjs");
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls.filter(Array.isArray), [[owner.pid, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["SIGTERM(pid)"]);
});

test("Linux wrapper: 同じ dir の補助と本体が直下にいれば本体だけに SIGTERM を送る", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.children = () => [50, 51];
  deps.proc.exe = (pid) =>
    pid === 50
      ? path.join(owner.exeDir, "process-tree.mjs")
      : owner.child.spawnargs[2];
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [[51, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["SIGTERM(app)"]);
});

test("Linux wrapper: 実行ファイルを解決できなければ理由を記録して wrapper に送る", async (t) => {
  const { owner, deps, calls } = linuxWrapper();
  owner.exeDir = tempAppDir(t);
  owner.child.spawnargs[2] = path.join(owner.exeDir, "missing");
  deps.proc.exe = () => owner.child.spawnargs[2];
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [[owner.pid, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["app-realpath-failed", "SIGTERM(pid)"]);
});

test("Linux wrapper: 本体が応答しなければ graceMs 後に group を強制終了する", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.killPid = (pid, signal) => {
    calls.push([pid, signal]);
    setTimeout(() => calls.push("waiting"), 5);
  };
  const result = await terminateOwned(owner, { graceMs: 20, deps });
  assert.deepEqual(calls, [
    [51, "SIGTERM"],
    "waiting",
    [owner.pgid, "SIGKILL"],
  ]);
  assert.deepEqual(result.steps, ["SIGTERM(app)", "SIGKILL(group)"]);
  assert.equal(result.forced, true);
  assert.equal(result.ok, true);
});

test("Linux wrapper: 本体を確認できなければ有限回で wrapper 宛てにする", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.cmdline = () => {
    throw new Error("ENOENT");
  };
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [...Array(19).fill(50), [owner.pid, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["SIGTERM(pid)"]);
  assert.equal(result.ok, true);
});

test("Linux wrapper: 直下の本体候補が 2 つあれば wrapper に送る", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.children = () => [51, 52];
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls.filter(Array.isArray), [[owner.pid, "SIGTERM"]]);
  assert.deepEqual(result.steps, ["SIGTERM(pid)"]);
});

test("Linux wrapper: cmdline が空の子には送らない", async () => {
  const { owner, deps, calls } = linuxWrapper();
  deps.proc.cmdline = () => "";
  await terminateOwned(owner, { deps });
  assert.deepEqual(calls.filter(Array.isArray), [[owner.pid, "SIGTERM"]]);
});

test("Linux wrapper: 送信直前の再読で消えた子には送らない", async () => {
  const { owner, deps, calls } = linuxWrapper();
  let reads = 0;
  deps.proc.children = () => (++reads === 1 ? [51] : []);
  await terminateOwned(owner, { deps });
  assert.deepEqual(calls.filter(Array.isArray), [[owner.pid, "SIGTERM"]]);
});

test("別の node で起動した同名の local-ci-xvfb.mjs は wrapper とみなさない", async () => {
  const { owner, deps, calls } = linuxWrapper();
  owner.child.spawnargs[0] = path.join(owner.exeDir, "other", "node");
  owner.child.spawnargs[1] = "/other/local-ci-xvfb.mjs";
  await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [[owner.pid, "SIGTERM"]]);
});

function tempAppDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gps-app-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return fs.realpathSync(dir);
}

test("同じ Node で起動した別の path の同名 script は wrapper とみなさない", async (t) => {
  const { owner, deps, calls } = linuxWrapper();
  owner.child.spawnargs[1] = path.join(tempAppDir(t), "local-ci-xvfb.mjs");
  fs.writeFileSync(owner.child.spawnargs[1], "");
  await terminateOwned(owner, { deps });
  assert.deepEqual(calls, [[owner.pid, "SIGTERM"]]);
});

function symlinkApp(t, owner) {
  const dir = tempAppDir(t);
  const real = path.join(dir, "app");
  fs.mkdirSync(real);
  owner.exeDir = path.join(dir, "link");
  fs.symlinkSync(real, owner.exeDir);
  const app = path.join(real, "grimodex");
  fs.writeFileSync(app, "");
  owner.child.spawnargs[2] = path.join(owner.exeDir, "grimodex");
  return app;
}

test(
  "Linux wrapper: exeDir が symlink でも実パスで本体を選び、残存を見落とさない",
  posixOnly,
  async (t) => {
    const { owner, deps, calls } = linuxWrapper();
    const app = symlinkApp(t, owner);
    deps.proc.exe = () => app;
    const other = process.pid + 1;
    deps.proc.list = () => [String(other)];
    const result = await terminateOwned(owner, { deps, settleMs: 0 });
    assert.deepEqual(calls, [[51, "SIGTERM"]]);
    assert.deepEqual(result.residual, [other]);
    assert.equal(result.ok, false);
  },
);

test(
  "Linux wrapper: symlink の切り替え先は残存の走査に使い、SIGTERM の送り先には使わない",
  posixOnly,
  async (t) => {
    const { owner, deps, calls } = linuxWrapper();
    const app = symlinkApp(t, owner);
    owner.xvfb = { app, realDir: path.dirname(app) };
    const nextDir = tempAppDir(t);
    fs.unlinkSync(owner.exeDir);
    fs.symlinkSync(nextDir, owner.exeDir);
    const nextApp = path.join(nextDir, "grimodex");
    fs.writeFileSync(nextApp, "");
    deps.proc.exe = () => nextApp;
    const other = process.pid + 1;
    deps.proc.list = () => [String(other)];
    const result = await terminateOwned(owner, { deps, settleMs: 0 });
    assert.deepEqual(calls.filter(Array.isArray), [[owner.pid, "SIGTERM"]]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.residual, [other]);
  },
);

test(
  "Linux wrapper: exe が EACCES でも argv[0] が起動時の symlink の path なら残存とする",
  posixOnly,
  async (t) => {
    const { owner, deps, calls, close } = linuxWrapper();
    symlinkApp(t, owner);
    close();
    const other = process.pid + 1;
    deps.proc.list = () => [String(other)];
    deps.proc.exe = () => {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    };
    deps.proc.cmdline = () => `${owner.child.spawnargs[2]}\0--type=zygote\0`;
    const result = await terminateOwned(owner, { deps, settleMs: 0 });
    assert.deepEqual(result.residual, [other]);
    assert.equal(result.ok, false);
    assert.deepEqual(calls, []);
  },
);

test("Linux wrapper: exeDir の解決に失敗したら wrapper に送り、元の path で走査する", async (t) => {
  const { owner, deps, calls } = linuxWrapper();
  owner.exeDir = path.join(tempAppDir(t), "missing");
  owner.child.spawnargs[2] = path.join(owner.exeDir, "grimodex");
  deps.proc.exe = () => owner.child.spawnargs[2];
  const other = process.pid + 1;
  deps.proc.list = () => [String(other)];
  const result = await terminateOwned(owner, { deps, settleMs: 0 });
  assert.deepEqual(calls, [[owner.pid, "SIGTERM"]]);
  assert.deepEqual(result.residual, [other]);
});

test("Linux wrapper: 同じ owner の終了処理は進行中だけ共有し、終了未証明なら再試行できる", async () => {
  const { owner, deps, calls, close } = linuxWrapper();
  deps.killPid = (pid, signal) => {
    calls.push([pid, signal]);
    setTimeout(close, 0);
  };
  deps.processesUnder = () => null;
  const first = terminateOwned(owner, { deps });
  const second = terminateOwned(owner, { deps });
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(calls, [[51, "SIGTERM"]]);
  assert.equal(first, second);
  assert.equal(a, b);
  assert.equal(a.ok, false);
  deps.processesUnder = () => [];
  const retry = terminateOwned(owner, { deps });
  assert.notEqual(retry, first);
  assert.equal((await retry).ok, true);
});

test("終了処理が reject しても同じ owner で再試行できる", async () => {
  const { owner, deps } = linuxWrapper();
  deps.processesUnder = () => {
    throw new Error("scan failed");
  };
  await assert.rejects(terminateOwned(owner, { deps }), /scan failed/);
  deps.processesUnder = () => [];
  assert.equal((await terminateOwned(owner, { deps })).ok, true);
});

test("残存確認はシステム時刻が後退しても単調時計の残り時間だけ待つ", async (t) => {
  const { owner, deps, calls, close } = linuxWrapper();
  close();
  let wall = 60_000;
  t.mock.method(Date, "now", () => (wall -= 1000));
  let scans = 0;
  deps.processesUnder = () => (++scans <= 3 ? [77] : []);
  const result = await terminateOwned(owner, { deps, settleMs: 300 });
  assert.deepEqual(calls, [250, 50]);
  assert.deepEqual(result.residual, [77]);
  assert.equal(result.ok, false);
});

test("Linux wrapper: 再探索の待機中に exit したら pid には送らない", async () => {
  const { owner, deps, calls, close } = linuxWrapper();
  deps.proc.children = () => [];
  deps.sleep = async () => {
    owner.hasExited = () => true;
    setTimeout(close, 5);
  };
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, []);
  assert.deepEqual(result.steps, ["already-closed"]);
  assert.equal(result.ok, true);
});

test("Linux wrapper: close 後 drainMs 内に group が消えれば強制終了しない", async () => {
  const { owner, deps, calls } = linuxWrapper(180);
  const result = await terminateOwned(owner, { drainMs: 250, deps });
  assert.deepEqual(calls, [[51, "SIGTERM"], 100, 100]);
  assert.equal(result.forced, false);
  assert.equal(result.groupGone, true);
  assert.equal(result.ok, true);
});

test("Linux wrapper: close 後 drainMs まで残る group は強制終了する", async () => {
  const { owner, deps, calls } = linuxWrapper(1000);
  const result = await terminateOwned(owner, { drainMs: 250, deps });
  assert.deepEqual(calls, [
    [51, "SIGTERM"],
    100,
    100,
    50,
    [owner.pgid, "SIGKILL"],
  ]);
  assert.deepEqual(result.steps, ["SIGTERM(app)", "SIGKILL(group)"]);
  assert.equal(result.forced, true);
  assert.equal(result.groupGone, true);
  assert.equal(result.ok, true);
});

test("Linux wrapper: すでに close していても既定の 3 秒までは group を待つ", async () => {
  const { owner, deps, calls, close } = linuxWrapper(3000);
  close();
  const result = await terminateOwned(owner, { deps });
  assert.deepEqual(calls, Array(30).fill(100));
  assert.equal(result.forced, false);
  assert.equal(result.ok, true);
});

test("wrapper なしの POSIX は従来どおり root に送り、残る group を強制終了する", async () => {
  for (const platform of ["linux", "darwin"]) {
    const { owner, deps, calls } = linuxWrapper(1000);
    deps.processesUnder = () => [];
    owner.platform = platform;
    owner.child.spawnargs = ["/opt/app/grimodex"];
    const result = await terminateOwned(owner, { deps });
    assert.deepEqual(calls, [
      [owner.pid, "SIGTERM"],
      [owner.pgid, "SIGKILL"],
    ]);
    assert.equal(result.ok, true);
  }
});

test("terminateOwned の配線: group が残る・走査できない・残存がある、のどれでも ok にしない。残存の pid に kill を送らない", async () => {
  const calls = [];
  const deps = (over) => ({
    groupAlive: () => false,
    processesUnder: () => [],
    taskkill: (pid, force) => {
      calls.push(["taskkill", pid, force]);
      return "requested";
    },
    killPid: (pid, signal) => calls.push(["killPid", pid, signal]),
    killGroup: (pgid, signal) => calls.push(["killGroup", pgid, signal]),
    ...over,
  });
  const fast = { graceMs: 10, forceMs: 10, settleMs: 50 };
  assert.equal(
    (await terminateOwned(closedOwner("linux"), { ...fast, deps: deps({}) }))
      .ok,
    true,
  );
  assert.equal(
    (
      await terminateOwned(closedOwner("linux"), {
        ...fast,
        deps: deps({ groupAlive: () => true }),
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await terminateOwned(closedOwner("linux"), {
        ...fast,
        deps: deps({ processesUnder: () => null }),
      })
    ).ok,
    false,
  );
  calls.length = 0;
  const residual = await terminateOwned(closedOwner("linux"), {
    ...fast,
    deps: deps({ processesUnder: () => [777] }),
  });
  assert.equal(residual.ok, false);
  assert.deepEqual(residual.residual, [777]);
  assert.ok(!calls.some(([, pid]) => pid === 777), JSON.stringify(calls));
  // Windows: exit を見た後は pid に taskkill を送らない（pid の再利用）
  calls.length = 0;
  const win = await terminateOwned(closedOwner("win32"), {
    ...fast,
    deps: deps({ processesUnder: () => [888] }),
  });
  assert.equal(win.ok, false);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "taskkill"),
    [],
  );
});

test("起動できない command は ok にしない", posixOnly, async () => {
  const owner = launchOwned({
    command: path.join(os.tmpdir(), "gps-no-such-binary"),
    args: [],
    env: process.env,
    cwd: os.tmpdir(),
    exeDir: null,
    label: "x",
  });
  await sleep(200);
  const evidence = await terminateOwned(owner, {
    graceMs: 500,
    forceMs: 500,
    settleMs: 200,
  });
  assert.equal(evidence.ok, false);
});

test("終了の証拠の合成: close・group の消滅・実行体の dir の下の 0 のどれが欠けても証明にならない", () => {
  assert.equal(
    terminationProven({ isClosed: true, groupGone: true, residual: [] }),
    true,
  );
  assert.equal(
    terminationProven({ isClosed: true, groupGone: null, residual: [] }),
    true,
  ); // Windows（group なし）
  assert.equal(
    terminationProven({ isClosed: false, groupGone: true, residual: [] }),
    false,
  );
  assert.equal(
    terminationProven({ isClosed: true, groupGone: false, residual: [] }),
    false,
  );
  assert.equal(
    terminationProven({ isClosed: true, groupGone: true, residual: [42] }),
    false,
  );
  assert.equal(
    terminationProven({ isClosed: true, groupGone: true, residual: null }),
    false,
  ); // 観測できない
});

test("有限の待ちは解決した時点で timer を止める（残った timer で harness の終了が遅れない）", async () => {
  const started = Date.now();
  assert.equal(await settlesWithin(Promise.resolve(), 60_000), true);
  assert.equal(await settlesWithin(new Promise(() => {}), 20), false);
  assert.ok(Date.now() - started < 5_000);
  // 解決後に 60 秒の timer が event loop に残っていない
  assert.equal(
    process.getActiveResourcesInfo().filter((name) => name === "Timeout")
      .length,
    0,
  );
});

test("root が exit した後（close の前でも）は、その pid に taskkill も SIGTERM も送らない。exit 前なら送る（対照）", async () => {
  const calls = [];
  const deps = {
    groupAlive: () => false,
    processesUnder: () => [],
    taskkill: (pid, force) => {
      calls.push(["taskkill", pid, force]);
      return "requested";
    },
    killPid: (pid, signal) => calls.push(["killPid", pid, signal]),
    killGroup: () => {},
  };
  // exit 済みで close がまだ（stdio が開いている）owner。close は少し後に来る
  const exitedNotClosed = (platform) => {
    let closed = null;
    const exited = new Promise((resolve) =>
      setTimeout(() => {
        closed = { code: 0, signal: null, at: Date.now() };
        resolve(closed);
      }, 100),
    );
    return {
      label: "x",
      platform,
      pid: 4242,
      pgid: platform === "win32" ? null : 4242,
      exeDir: "/opt/app",
      exited,
      isAlive: () => closed == null,
      closed: () => closed,
      hasExited: () => true,
      spawnError: () => null,
    };
  };
  await terminateOwned(exitedNotClosed("win32"), {
    graceMs: 10,
    forceMs: 1000,
    settleMs: 20,
    deps,
  });
  await terminateOwned(exitedNotClosed("linux"), {
    graceMs: 10,
    forceMs: 1000,
    settleMs: 20,
    deps,
  });
  assert.deepEqual(calls, []);
  // 対照: exit していない root には送る
  const running = { ...exitedNotClosed("win32"), hasExited: () => false };
  await terminateOwned(running, {
    graceMs: 10,
    forceMs: 1000,
    settleMs: 20,
    deps,
  });
  assert.deepEqual(
    calls.map(([kind, , force]) => `${kind}:${force}`),
    ["taskkill:false", "taskkill:true"],
  );
});

test(
  "launchOwned は exit を close と別に記録する（exit の後・close の前でも hasExited が true）",
  posixOnly,
  async () => {
    // 孫が stdout を持ったまま 1 秒残るので、直接の子の exit の後しばらく close が来ない
    const script = `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 1000)"], { stdio: "inherit" }); process.exit(0);`;
    const owner = nodeChild(
      script,
      fs.mkdtempSync(path.join(os.tmpdir(), "gps-pt-")),
    );
    assert.equal(owner.hasExited(), false);
    await new Promise((resolve) => owner.child.once("exit", resolve));
    await sleep(50);
    assert.equal(owner.closed(), null);
    assert.equal(owner.hasExited(), true);
    await owner.exited;
    try {
      process.kill(-owner.pgid, "SIGKILL");
    } catch {
      /* 終わっている */
    }
  },
);
