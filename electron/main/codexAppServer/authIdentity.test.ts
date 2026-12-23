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
      tokens: { account_id, login_owner_id: "fake-owner" },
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
      {
        auth_mode: "chatgpt",
        tokens: { account_id: "", login_owner_id: "fake-owner" },
      },
      {
        auth_mode: "chatgpt",
        tokens: { account_id: 1, login_owner_id: "fake-owner" },
      },
      { auth_mode: "chatgpt", tokens: { account_id: "one" } },
      {
        auth_mode: "chatgpt",
        tokens: { account_id: "one", login_owner_id: "" },
      },
      {
        auth_mode: "chatgpt",
        tokens: { account_id: "one", login_owner_id: 1 },
      },
      {
        auth_mode: "chatgpt",
        tokens: { account_id: "one", login_owner_id: "fake-owner" },
        OPENAI_API_KEY: [],
      },
      {
        auth_mode: "chatgpt",
        tokens: {
          account_id: "one",
          login_owner_id: "fake-owner",
          user_id: false,
        },
      },
    ]) {
      const spaced = Buffer.from(JSON.stringify(value) + " ");
      expect(identify(value) === authIdentity(spaced)).toBe(false);
    }
    const left = Buffer.from([0xff]);
    const right = Buffer.from([0xfe]);
    expect(authIdentity(left) === authIdentity(right)).toBe(false);
    expect(authIdentity(left) === authIdentity(Buffer.from(left))).toBe(true);
  });

  it("ChatGPT 型はログインの識別で利用者を区別し、token の更新では変えない", () => {
    const login = (owner: string, access: string) => ({
      auth_mode: "chatgpt",
      tokens: {
        account_id: "one",
        login_owner_id: owner,
        access_token: access,
        refresh_token: `refresh-${access}`,
      },
    });
    const before = identify(login("owner-A", "access-1"));
    expect(before === identify(login("owner-A", "access-2"))).toBe(true);
    expect(before === identify(login("owner-B", "access-1"))).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["欄なし", {}],
    ["数値", { login_owner_id: 1 }],
    ["空文字", { login_owner_id: "" }],
    ["null", { login_owner_id: null }],
  ])(
    "ChatGPT 型のログインの識別が%s の時は全体の識別で比べる",
    (_kind, owner) => {
      const login = (access: string) => ({
        auth_mode: "chatgpt",
        tokens: { account_id: "one", ...owner, access_token: access },
      });
      expect(identify(login("access-1")) === identify(login("access-2"))).toBe(
        false,
      );
    },
  );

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
