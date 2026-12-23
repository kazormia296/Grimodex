import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { authIdentity, readAuthIdentity } from "./authIdentity.js";

const identify = (value: unknown) =>
  authIdentity(Buffer.from(JSON.stringify(value)));

describe("認証の識別", () => {
  it("組の長さと任意の欄を区別する", () => {
    // ChatGPT 型は仮の形。
    const chat = (
      account_id: string,
      key: string | null,
      user_id?: string,
    ) => ({
      auth_mode: "chatgpt",
      tokens: { account_id },
      OPENAI_API_KEY: key,
      user_id,
    });
    const value = chat("one", "two");
    const same = { ...value, last_refresh: 2, agent_identity: "updated" };
    expect(identify(value) === identify(same)).toBe(true);
    expect(identify(value) === identify(chat("onet", "wo"))).toBe(false);
    expect(identify(value) === identify(chat("one", null, "two"))).toBe(false);
    expect(identify(value) === identify({ ...value, user_id: "user" })).toBe(
      false,
    );
    const api = { auth_mode: "apikey", OPENAI_API_KEY: "sk-fake-A" };
    expect(identify(api) === identify({ ...api, last_refresh: 2 })).toBe(true);
  });

  it("組の条件外と JSON 以外はバイトごとに比べる", () => {
    for (const value of [
      null,
      [],
      {},
      { auth_mode: "other" },
      { auth_mode: "apikey", OPENAI_API_KEY: "" },
      { auth_mode: "apikey", OPENAI_API_KEY: 1 },
      { auth_mode: "chatgpt", tokens: { account_id: "" } },
      { auth_mode: "chatgpt", tokens: { account_id: 1 } },
      {
        auth_mode: "chatgpt",
        tokens: { account_id: "one" },
        OPENAI_API_KEY: [],
      },
      { auth_mode: "chatgpt", tokens: { account_id: "one", user_id: false } },
    ]) {
      const spaced = Buffer.from(JSON.stringify(value) + " ");
      expect(identify(value) === authIdentity(spaced)).toBe(false);
    }
    const left = Buffer.from([0xff]);
    const right = Buffer.from([0xfe]);
    expect(authIdentity(left) === authIdentity(right)).toBe(false);
    expect(authIdentity(left) === authIdentity(Buffer.from(left))).toBe(true);
  });

  it("利用者側の有無、通常ファイルと上限を確かめる", async () => {
    const source = await mkdtemp(path.join(tmpdir(), "codex-identity-"));
    const file = path.join(source, "auth.json");
    try {
      expect((await readAuthIdentity(source)) === null).toBe(true);
      const bytes = Buffer.alloc(1024 * 1024);
      await writeFile(file, bytes);
      expect((await readAuthIdentity(source)) === authIdentity(bytes)).toBe(
        true,
      );
      await writeFile(file, Buffer.alloc(bytes.length + 1));
      await expect(readAuthIdentity(source)).rejects.toThrow(
        "Codex App Server cannot start this turn right now.",
      );
      await rm(file);
      await mkdir(file);
      const error = await readAuthIdentity(source).catch(
        (cause: unknown) => cause,
      );
      expect(error instanceof Error && !error.cause).toBe(true);
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });
});
