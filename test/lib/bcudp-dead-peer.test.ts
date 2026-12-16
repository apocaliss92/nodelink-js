/**
 * A BCUDP session whose camera fell asleep (or vanished) without D2C_DISC must
 * not keep its 10 ms ACK / 1 s heartbeat timers running forever: after
 * BCUDP_DEAD_PEER_MS of receive silence it is closed, like a D2C_DISC.
 */
import { describe, expect, it, vi } from "vitest";
import {
  BcUdpStream,
  BCUDP_DEAD_PEER_MS,
} from "../../src/bcudp/BcUdpStream";

type Internals = {
  sock: { close: (cb: () => void) => void } | undefined;
  connectedAtMs: number | undefined;
  lastRxAtMs: number | undefined;
  checkDeadPeer: (now: number) => void;
};

const make = (deadPeerTimeoutMs?: number) => {
  const s = new BcUdpStream({
    mode: "direct",
    host: "127.0.0.1",
    port: 1,
    clientId: 1,
    cameraId: 2,
    ...(deadPeerTimeoutMs !== undefined ? { deadPeerTimeoutMs } : {}),
  });
  const i = s as unknown as Internals;
  const sockClose = vi.fn((cb: () => void) => cb());
  i.sock = { close: sockClose };
  return { s, i, sockClose };
};

describe("BcUdpStream dead-peer detection", () => {
  it("closes the session once the camera has been silent for BCUDP_DEAD_PEER_MS, and reports it", async () => {
    const { s, i, sockClose } = make();
    const t0 = 5_000_000;
    i.connectedAtMs = t0 - 30 * 60_000;
    i.lastRxAtMs = t0;
    const onError = vi.fn();
    const onDebug = vi.fn();
    s.on("error", onError);
    s.on("debug", onDebug);

    i.checkDeadPeer(t0 + BCUDP_DEAD_PEER_MS - 1);
    expect(sockClose).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    i.checkDeadPeer(t0 + BCUDP_DEAD_PEER_MS);
    await vi.waitFor(() => expect(sockClose).toHaveBeenCalledTimes(1));
    expect(i.sock).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]![0].message)).toContain("dead peer");
    expect(onDebug).toHaveBeenCalledWith(
      "dead_peer_close",
      expect.objectContaining({ silentMs: BCUDP_DEAD_PEER_MS }),
    );

    // Reported and closed once.
    i.checkDeadPeer(t0 + BCUDP_DEAD_PEER_MS + 500);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not close while anything is still received", () => {
    const { i, sockClose } = make();
    const t0 = 6_000_000;
    i.connectedAtMs = t0 - 10 * 60_000;
    for (let t = t0; t < t0 + 3 * BCUDP_DEAD_PEER_MS; t += 2_000) {
      i.lastRxAtMs = t; // camera keepalive every 2 s
      i.checkDeadPeer(t + 500);
    }
    expect(sockClose).not.toHaveBeenCalled();
  });

  it("never throws when nobody listens for errors", async () => {
    const { i, sockClose } = make();
    const t0 = 7_000_000;
    i.connectedAtMs = t0;
    i.lastRxAtMs = t0;
    expect(() => i.checkDeadPeer(t0 + BCUDP_DEAD_PEER_MS)).not.toThrow();
    await vi.waitFor(() => expect(sockClose).toHaveBeenCalledTimes(1));
  });

  it("honours deadPeerTimeoutMs, and 0 disables the check", () => {
    const short = make(5_000);
    short.i.connectedAtMs = 1_000;
    short.i.lastRxAtMs = 1_000;
    short.s.on("error", () => {});
    short.i.checkDeadPeer(6_000);
    expect(short.sockClose).toHaveBeenCalledTimes(1);

    const off = make(0);
    off.i.connectedAtMs = 1_000;
    off.i.lastRxAtMs = 1_000;
    off.i.checkDeadPeer(1_000 + 10 * BCUDP_DEAD_PEER_MS);
    expect(off.sockClose).not.toHaveBeenCalled();
  });
});
