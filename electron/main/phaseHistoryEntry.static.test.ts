import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const native = readFileSync(
  new URL("../native/grimodex-node/src/lib.rs", import.meta.url),
  "utf8",
);

it.each([
  ["codex_mutate", "renderer_codex_mutate_impl"],
  ["agent_codex_mutate", "renderer_agent_codex_mutate_impl"],
])(
  "段階の履歴と agent は N-API の %s から別々の入口に渡る",
  (method, writer) => {
    const body = native.match(
      new RegExp(`pub async fn ${method}\\([^}]+}`),
    )?.[0];
    expect(body).toContain(`grimodex_db::codex_writes::${writer},`);
  },
);
