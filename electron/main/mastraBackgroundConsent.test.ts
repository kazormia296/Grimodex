import { describe, expect, it, vi } from "vitest";
import { dispatchInvoke, type NapiBackendLike } from "../shared/ipcContract.js";
import {
  authorizeBackgroundMemorySend,
  backgroundMemoryConsentHandlers,
} from "./mastraBackgroundConsent.js";

import type { BackgroundMemoryIdentity } from "../shared/mastraBackgroundConsent.js";

const role = "memory_observer" as const;
const selection = {
  provider: "anthropic",
  model: "fixture",
  endpointId: null,
  apiVariant: null,
};
const identity = {
  policyVersion: "mastra-memory/1",
  route: role,
  provider: "anthropic",
  destination: "https://api.anthropic.com/v1/messages",
};

function setup() {
  let accepted = false;
  const backend = {
    mastraMemoryConsentStatus: vi.fn(async () =>
      JSON.stringify({ identity, accepted }),
    ),
    mastraMemoryConsentAccept: vi.fn(async () => {
      accepted = true;
    }),
    mastraMemoryConsentRevoke: vi.fn(async () => {
      accepted = false;
    }),
    mastraMemoryAuthorizeSend: vi.fn(async () => {
      if (!accepted) throw Error("MASTRA_MEMORY_CONSENT_REQUIRED");
    }),
  };
  let current = true;
  const confirm = vi.fn(async (_identity: BackgroundMemoryIdentity) => true);
  const request = (
    command: string,
    args: Record<string, unknown>,
    presenter = true,
  ) =>
    dispatchInvoke(command, args, {
      backend: backend as unknown as NapiBackendLike,
      shell: backgroundMemoryConsentHandlers(
        backend,
        () => current,
        presenter ? confirm : undefined,
      ),
    });
  return {
    backend,
    confirm,
    request,
    close: () => {
      current = false;
    },
  };
}

describe("background memory consent through the Main command router", () => {
  it("records only the identity explicitly confirmed in Main, and revokes it", async () => {
    const { backend, request, confirm } = setup();
    await expect(
      authorizeBackgroundMemorySend(backend, role, selection),
    ).rejects.toThrow("CONSENT_REQUIRED");
    expect(
      await request("mastra_memory_consent_status", { role, selection }),
    ).toEqual({ ok: true, value: { identity, accepted: false } });
    expect(
      await request("mastra_memory_consent_request", { role, selection }),
    ).toEqual({ ok: true, value: { identity, accepted: true } });
    expect(confirm).toHaveBeenCalledExactlyOnceWith(identity);
    expect(backend.mastraMemoryConsentAccept).toHaveBeenCalledExactlyOnceWith(
      role,
      { ...selection, expectedOllamaEndpoint: null },
      identity,
    );
    await authorizeBackgroundMemorySend(backend, role, selection);
    expect(await request("mastra_memory_consent_revoke", { role })).toEqual({
      ok: true,
      value: null,
    });
    await expect(
      authorizeBackgroundMemorySend(backend, role, selection),
    ).rejects.toThrow("CONSENT_REQUIRED");
  });
  it("keeps the record absent without the presenter, on decline or when the window closes", async () => {
    const { backend, request, confirm, close } = setup();
    expect(
      await request(
        "mastra_memory_consent_request",
        { role, selection },
        false,
      ),
    ).toMatchObject({ ok: false });
    confirm.mockResolvedValueOnce(false);
    expect(
      await request("mastra_memory_consent_request", { role, selection }),
    ).toMatchObject({ ok: true, value: { accepted: false } });
    confirm.mockImplementationOnce(async () => {
      close();
      return true;
    });
    expect(
      await request("mastra_memory_consent_request", { role, selection }),
    ).toMatchObject({ ok: false });
    expect(backend.mastraMemoryConsentAccept).not.toHaveBeenCalled();
  });
  it("rejects a renderer approval claim before looking up a destination", async () => {
    const { backend, request } = setup();
    for (const args of [
      { role, selection, accepted: true },
      { role: "agent", selection },
      { role, selection: { ...selection, destination: identity.destination } },
    ]) {
      expect(
        await request("mastra_memory_consent_request", args),
      ).toMatchObject({ ok: false });
    }
    expect(backend.mastraMemoryConsentStatus).not.toHaveBeenCalled();
    expect(backend.mastraMemoryConsentAccept).not.toHaveBeenCalled();
  });
});
