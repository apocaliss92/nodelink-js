/**
 * `setIdleDisconnect(true)` is how a consumer turns on idle disconnect for a
 * battery camera after the API exists (battery status is only known later).
 * It must survive `reconnectGeneralSocket()`, which builds a NEW general
 * client from `clientOptions` — on a battery camera that happens on every
 * wake. Losing it left the camera connected (and awake) after each wake until
 * the camera ended the session itself.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { BaichuanClient } from "../../src/client/BaichuanClient.js";
import { ReolinkBaichuanApi } from "../../src/reolink/baichuan/ReolinkBaichuanApi.js";

type ApiInternals = {
  client: BaichuanClient;
  reconnectGeneralSocket: () => Promise<void>;
};
type ClientInternals = { isIdleDisconnectEnabled: () => boolean };

const idleEnabled = (c: BaichuanClient) =>
  (c as unknown as ClientInternals).isIdleDisconnectEnabled();

describe("ReolinkBaichuanApi.setIdleDisconnect", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps idle disconnect enabled on the general client re-created by reconnectGeneralSocket()", async () => {
    vi.spyOn(BaichuanClient.prototype, "login").mockResolvedValue(undefined);
    const api = new ReolinkBaichuanApi({
      host: "127.0.0.1",
      username: "admin",
      password: "",
      transport: "udp",
      uid: "TESTUID000000000",
    });
    const internals = api as unknown as ApiInternals;

    api.setIdleDisconnect(true);
    const before = internals.client;
    expect(idleEnabled(before)).toBe(true);

    await internals.reconnectGeneralSocket();

    expect(internals.client).not.toBe(before);
    expect(idleEnabled(internals.client)).toBe(true);
  });

  it("disabling it also sticks across a reconnect", async () => {
    vi.spyOn(BaichuanClient.prototype, "login").mockResolvedValue(undefined);
    const api = new ReolinkBaichuanApi({
      host: "127.0.0.1",
      username: "admin",
      password: "",
      transport: "udp",
      uid: "TESTUID000000000",
      idleDisconnect: true,
    });
    const internals = api as unknown as ApiInternals;

    api.setIdleDisconnect(false);
    await internals.reconnectGeneralSocket();

    expect(idleEnabled(internals.client)).toBe(false);
  });
});
