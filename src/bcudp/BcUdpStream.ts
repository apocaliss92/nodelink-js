import dgram from "node:dgram";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { setInterval as setIntervalNode } from "node:timers";
import {
  BCUDP_DATA_HEADER_SIZE,
  BCUDP_DEFAULT_MTU,
  BCUDP_DISCOVERY_PORT_LOCAL_UID,
  BCUDP_DISCOVERY_PORT_LOCAL_ANY,
  BCUDP_DISCOVERY_PORT_P2P_SCAN,
} from "./constants";
import {
  decodeBcUdpPacket,
  encodeAckPacket,
  encodeDataPacket,
  encodeDiscoveryPacket,
} from "./packets";
import {
  buildC2dA,
  buildC2dC,
  buildC2dHb,
  buildC2dT,
  buildC2mQ,
  buildC2rC,
  buildC2rCfm,
  parseD2cCfm,
  parseD2cCr,
  parseD2cDisc,
  parseD2cHb,
  parseD2cT,
  parseM2cQr,
  parseR2cCr,
  type IpPort,
} from "./xml";
import {
  getServerBinding,
  pickP2pHostFromBinding,
} from "../cloud/server-binding";

/**
 * Ask the kernel which local IP it would use to send a UDP packet to
 * `destHost:destPort`. Uses `dgram.Socket.connect()` to bind a fresh
 * socket on a wildcard, then reads back `address()` which now reports
 * the kernel-selected source. Closes the probe socket before returning
 * — never sends a real packet.
 *
 * Throws on EHOSTUNREACH / EAI_FAIL / connect timeout. Caller treats
 * "throws" as "couldn't tell" rather than as a hard error.
 */
export async function probeEgressForHost(
  destHost: string,
  destPort: number,
): Promise<{ localAddress: string; localPort: number }> {
  return await new Promise((resolve, reject) => {
    const probe = dgram.createSocket("udp4");
    let settled = false;
    const finish = (
      err: Error | undefined,
      out?: { localAddress: string; localPort: number },
    ) => {
      if (settled) return;
      settled = true;
      try {
        probe.close();
      } catch {
        // ignore
      }
      if (err || !out) reject(err ?? new Error("egress probe failed"));
      else resolve(out);
    };
    probe.on("error", (e) => finish(e as Error));
    try {
      probe.connect(destPort, destHost, () => {
        try {
          const a = probe.address();
          if (typeof a === "string") return finish(new Error("probe address is string"));
          finish(undefined, {
            localAddress: (a as AddressInfo).address,
            localPort: (a as AddressInfo).port,
          });
        } catch (e) {
          finish(e as Error);
        }
      });
    } catch (e) {
      finish(e as Error);
    }
  });
}

/**
 * Cheap IPv4-only same-subnet check.
 *
 * Returns:
 * - `"same"` — `destHost` falls inside the subnet of the interface
 *   that owns `srcInfo.localAddress`. The kernel picked the matching NIC.
 * - `"mismatch"` — the kernel-picked source IP belongs to an interface
 *   whose subnet does NOT contain `destHost`. Classic multi-NIC
 *   misrouting: the dest is on the LAN but our packets are leaving via
 *   Tailscale / VPN / Docker bridge with a source IP the cam will reject.
 * - `"unknown"` — `destHost` isn't a parseable IPv4 literal (probably
 *   a hostname), or none of our interfaces match the source IP. Don't
 *   guess — say so.
 */
export function isSameSubnetAsAnyLocalIface(
  destHost: string,
  srcInfo: { localAddress: string },
): "same" | "mismatch" | "unknown" {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(destHost)) return "unknown";
  const dest = destHost.split(".").map((s) => Number(s));
  if (dest.some((n) => !Number.isFinite(n) || n < 0 || n > 255))
    return "unknown";
  const ifaces = networkInterfaces();
  let ownerSubnet: { addr: number[]; mask: number[] } | undefined;
  for (const name of Object.keys(ifaces)) {
    const entries = ifaces[name];
    if (!entries) continue;
    for (const e of entries) {
      if (e.family !== "IPv4" || e.internal) continue;
      if (e.address !== srcInfo.localAddress) continue;
      const addr = e.address.split(".").map((s) => Number(s));
      const mask = e.netmask.split(".").map((s) => Number(s));
      if (
        addr.length !== 4 ||
        mask.length !== 4 ||
        addr.some((n) => !Number.isFinite(n)) ||
        mask.some((n) => !Number.isFinite(n))
      )
        continue;
      ownerSubnet = { addr, mask };
      break;
    }
    if (ownerSubnet) break;
  }
  if (!ownerSubnet) return "unknown";
  for (let i = 0; i < 4; i++) {
    if ((ownerSubnet.addr[i]! & ownerSubnet.mask[i]!) !== (dest[i]! & ownerSubnet.mask[i]!))
      return "mismatch";
  }
  return "same";
}

class AckLatency {
  private currentValues: number[] = [];
  private lastReceiveTime: number | null = null;
  private displayValue: number = 0;
  private lastDisplayTime: number | null = null;

  getValue(): number {
    return this.displayValue;
  }

  feed(): void {
    const now = performance.now(); // Use high-res timer if available, or Date.now()
    if (this.lastReceiveTime !== null) {
      const diff = (now - this.lastReceiveTime) * 1000; // ms to micros
      this.currentValues.push(diff);
    }
    this.lastReceiveTime = now;

    if (this.lastDisplayTime !== null) {
      if (now - this.lastDisplayTime > 1000) {
        this.lastDisplayTime = now;
        const count = this.currentValues.length;
        if (count > 0) {
          const sum = this.currentValues.reduce((a, b) => a + b, 0);
          this.displayValue = Math.floor(sum / count);
        } else {
          this.displayValue = 0;
        }
        this.currentValues = [];
      }
    } else {
      this.lastDisplayTime = now;
      this.displayValue = 0;
    }
  }
}

/** Options shared by every BCUDP connection mode. */
export interface BcUdpStreamCommonOptions {
  /**
   * Receive silence (ms) after which a connected session is treated as dead
   * and closed. Default {@link BCUDP_DEAD_PEER_MS}; `0` disables the check.
   */
  deadPeerTimeoutMs?: number;
}

/** How a BCUDP session reaches the camera (discovery by UID, or direct). */
export type BcUdpStreamModeOptions =
  | {
      /** Local discovery via UID (typical for battery cameras). */
      mode: "uid";
      uid: string;

      /**
       * Optional direct discovery target.
       *
       * When provided, discovery will first try sending UID discovery packets directly to this host
       * (unicast) before falling back to LAN broadcast.
       *
       * Useful when the camera IP is already known and you want to avoid relying solely on broadcast.
       */
      directHost?: string;

      /**
       * Discovery method for UID-based connection.
       * - `local-broadcast`: UDP broadcast to LAN (no Reolink servers)
       * - `local`: legacy alias for `local-broadcast`
       * - `local-broadcast`: legacy alias for `local-broadcast`
       * - `remote`: use Reolink servers to learn addresses, then try direct device connection
       * - `map`: device-initiated via public (dmap) address
       * - `relay`: fully relayed via Reolink servers
       */
      discoveryMethod?: BcUdpDiscoveryMethod;
      /**
       * Override the default 15s timeout on local-direct / local-broadcast
       * BCUDP discovery (the time we'll wait for a camera reply after
       * sending C2D_S probes). Battery cams that are awake reply in
       * 1-5s — keeping the default short collapses the user-visible
       * failure path for off-LAN / sleeping cameras. Raise this only
       * for pathologically slow LANs where 15s is genuinely not enough.
       */
      localDiscoveryTimeoutMs?: number;
    }
  | {
      /** Direct connection with already-known parameters. */
      mode: "direct";
      host: string;
      port: number;
      clientId: number;
      cameraId: number;
    };

export type BcUdpStreamOptions = BcUdpStreamCommonOptions &
  BcUdpStreamModeOptions;

export type BcUdpDiscoveryMethod =
  | "local-broadcast"
  | "local-direct"
  | "remote"
  | "map"
  | "relay";

type BcUdpP2pDiscoveryMethod = Exclude<
  BcUdpDiscoveryMethod,
  "local-broadcast" | "local-direct"
>;

type SockAddr = { host: string; port: number };

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * P2P relay hostnames the lookup walks through to find a master server
 * willing to point us at the requested UID.
 *
 * Order matters — entries are tried in declaration order until ONE returns
 * a routable IP. Reverse-engineering the Reolink desktop SDK
 * (`libBCSDKWrapper.dylib` — see analysis in repo docs) revealed that the
 * official client hits these BEFORE the numbered regional relays:
 *
 *  - `p2pm-abr.reolink.com` / `p2pm-ali.reolink.com` — master anycast
 *    routers, multi-region routing. Tend to answer fastest and survive
 *    individual regional outages, so we lead with them.
 *
 * Then the numbered regional pool we already used. China-region
 * (`.com.cn`) variants come last — useful for users behind blocklists that
 * filter `.com` but not `.com.cn`, OR for CN-bound cameras whose UID lives
 * on the China cluster.
 *
 * `*.reolink.review` (staging) is intentionally excluded — it's a Reolink
 * internal test cluster, not production.
 */
const P2P_RELAY_HOSTNAMES = [
  // Master anycast routers — try first.
  "p2pm-abr.reolink.com",
  "p2pm-ali.reolink.com",
  // Numbered regional relays.
  "p2p.reolink.com",
  "p2p1.reolink.com",
  "p2p2.reolink.com",
  "p2p3.reolink.com",
  "p2p4.reolink.com",
  "p2p5.reolink.com",
  "p2p6.reolink.com",
  "p2p7.reolink.com",
  "p2p8.reolink.com",
  "p2p9.reolink.com",
  "p2p10.reolink.com",
  "p2p11.reolink.com",
  // China-region fallbacks (intentionally last).
  "p2p.reolink.com.cn",
  "p2p1.reolink.com.cn",
  "p2p2.reolink.com.cn",
  "p2p3.reolink.com.cn",
  "p2p4.reolink.com.cn",
  "p2p5.reolink.com.cn",
  "p2p6.reolink.com.cn",
  "p2p7.reolink.com.cn",
  "p2p8.reolink.com.cn",
  "p2p9.reolink.com.cn",
];

/**
 * IPv4 sink-hole detection — `dns.lookup` uses `getaddrinfo` so it consults
 * `/etc/hosts` and the system NSS chain BEFORE pure DNS. When a Pi-hole /
 * AdGuard / NextDNS profile (or an `/etc/hosts` rewrite) blocks Reolink
 * cloud, the answer is typically `127.0.0.1`, `0.0.0.0`, or a RFC1918 sink.
 * We treat those as "not a real P2P server" and surface a clear error
 * instead of silently hammering loopback with 30s of UDP timeouts.
 */
export function isUnroutableForP2P(ip: string): boolean {
  if (!ip) return true;
  if (ip === "0.0.0.0") return true;
  if (ip.startsWith("127.")) return true;
  // RFC1918 — a P2P relay should never resolve into a private network.
  if (ip.startsWith("10.")) return true;
  if (ip.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) return true;
  // CGNAT — same reasoning.
  if (/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./.test(ip)) return true;
  return false;
}

const P2P_LOOKUP_PORT = 9999;
const P2P_MAX_WAIT_MS = 15_000;
const P2P_RESEND_WAIT_MS = 500;

type SendEntry = { packetId: number; buf: Buffer; ts: number };

// ---------------------------------------------------------------------------
// Race-method dedup state for `p2pUidLookup`. See the comment block on the
// method itself for the rationale. These live at module scope (not on the
// instance) because the whole point is to coalesce across multiple
// BcUdpStream instances that share the same UID — autodetect spins up one
// per concurrent UDP race method.
// ---------------------------------------------------------------------------
type P2pLookupResult = { reg: IpPort; relay: IpPort };
const inflightP2pLookups = new Map<string, Promise<P2pLookupResult>>();
const cachedP2pLookups = new Map<
  string,
  { result: P2pLookupResult; expires: number }
>();
const negCachedP2pLookups = new Map<
  string,
  { error: Error; expires: number }
>();
const P2P_LOOKUP_CACHE_TTL_MS = 30_000;
// Negative TTL is intentionally short. Failure cases we want to cache are
// network-shape problems (DNS sinkhole, all relays UDP-blocked, server-
// binding HTTP 4xx) — these don't fix themselves in seconds but they DO
// fix themselves in minutes (user whitelists a hostname, ISP unblocks
// UDP/9999, region rebinding settles). 15s is enough to suppress the
// next within-autodetect retry round (which lands ~1s after the first
// failure) without keeping the user stuck on a stale verdict for longer
// than necessary.
const P2P_LOOKUP_NEG_CACHE_TTL_MS = 15_000;

/** Test-only: wipe the dedup/cache state between specs. */
export function _clearP2pLookupDedupForTests(): void {
  inflightP2pLookups.clear();
  cachedP2pLookups.clear();
  negCachedP2pLookups.clear();
}

/** Oldest unacked packet age that counts as an ack-window stall. */
export const BCUDP_ACK_STALL_MS = 5_000;
/** Receive silence (any datagram) that counts as a stall. */
export const BCUDP_RX_STALL_MS = 5_000;

/**
 * How long the first missing data packet may stay missing, while later packets
 * are already buffered, before it is reported as a head-of-line stall. BCUDP is
 * a reliable in-order byte stream: nothing after a missing packet is delivered
 * until the camera retransmits it, and there is no skip, so the media is
 * withheld for as long as the gap lasts.
 */
export const BCUDP_HOL_STALL_MS = 1_500;

/**
 * Receive silence after which a connected session is treated as dead and
 * closed (see `deadPeerTimeoutMs`). A live session is never this quiet: the
 * camera sends keepalives every few seconds while we are logged in, and it
 * advertises the same 60 s as its own heartbeat timeout (`<hbt>60000</hbt>`
 * in D2C_C_R). When a battery camera falls asleep, or drops off the network,
 * without sending D2C_DISC, nothing arrives any more — yet the ACK (10 ms) and
 * heartbeat (1 s) timers would keep transmitting forever (~125 datagrams/s),
 * which keeps the camera's radio busy and drains its battery.
 */
export const BCUDP_DEAD_PEER_MS = 60_000;

/** Health snapshot of a BCUDP session (see `getSessionDiagnostics`). */
export interface BcUdpSessionDiagnostics {
  sessionAgeMs: number | undefined;
  lastRxAgoMs: number | undefined;
  lastDataRxPacketId: number | undefined;
  lastDataRxAgoMs: number | undefined;
  lastAckRxPacketId: number | undefined;
  lastAckRxAgoMs: number | undefined;
  unackedPackets: number;
  oldestUnackedAgeMs?: number;
  /** True when the camera sent D2C_DISC (it ended the session). */
  discFromCamera: boolean;
  /**
   * How long delivery has been blocked by a missing packet while later packets
   * are buffered (head-of-line); undefined when nothing is blocked.
   */
  holBlockedMs?: number;
  /** Packets received but withheld behind the missing one. */
  holBufferedPackets: number;
  /** The missing packet id (next id the in-order delivery waits for). */
  holMissingPacketId?: number;
}

/**
 * Implements BCUDP as a reliable "byte stream" (ACK + resend).
 */
export class BcUdpStream extends EventEmitter<{
  data: [Buffer];
  close: [];
  error: [Error];
  debug: [string, unknown?];
}> {
  private readonly opts: BcUdpStreamOptions;
  /**
   * Optional info-level logger for diagnostic milestones — set via
   * {@link BcUdpStream.setLogger} by `BaichuanClient` so the lib's
   * standard logger sink sees BCUDP / P2P progress (DNS resolutions,
   * outgoing UDP probes, timeouts with elapsed times) without the user
   * having to opt into the per-packet `debug` event firehose. Kept
   * separate from `emit('debug', ...)` because that channel is intended
   * for the per-packet debug trace and is gated by debugOptions.
   */
  private discoveryLogger: import("../debug/DebugConfig").Logger | undefined;
  private sock: dgram.Socket | undefined;
  private remote?: { host: string; port: number };
  private mtu: number;

  private clientId: number | undefined;
  private cameraId: number | undefined;
  private sid: number | undefined;

  private sendPacketId = 0;
  private packetsWant = 0;
  private received = new Map<number, Buffer>();
  private sent = new Map<number, SendEntry>();

  private ackTimer: NodeJS.Timeout | undefined;
  /** When delivery first became blocked by a missing packet (head-of-line). */
  private holSinceMs: number | undefined;
  private holStallLogged = false;
  private resendTimer: NodeJS.Timeout | undefined;
  private hbTimer: NodeJS.Timeout | undefined;
  private discoveryTid: number | undefined;

  // Track discovery-phase timers so close() can cancel them even if
  // discovery is still in progress (prevents ERR_SOCKET_DGRAM_NOT_RUNNING).
  private discoveryTimers: NodeJS.Timeout[] = [];

  private acceptSent = false;
  private lastAcceptAtMs: number | undefined;

  private ackScheduled = false;
  private ackLatency = new AckLatency();

  // --- Session diagnostics (why does a session die after ~30 min?) ---
  /** When the data phase started (timers armed); the session's age base. */
  private connectedAtMs: number | undefined;
  /** Last datagram of any kind received from the camera. */
  private lastRxAtMs: number | undefined;
  /** Last DATA packet received from the camera, and its packet id. */
  private lastDataRxAtMs: number | undefined;
  private lastDataRxPacketId: number | undefined;
  /** Last ACK from the camera (acknowledging OUR packets), and its id. */
  private lastAckRxAtMs: number | undefined;
  private lastAckRxPacketId: number | undefined;
  /** Set when the camera sent D2C_DISC (it, not us, ended the session). */
  private discFromCameraAtMs: number | undefined;
  /** Set once the session was closed because the camera went silent. */
  private deadPeerClosed = false;
  /** One log per stall; re-armed when the stalled condition clears. */
  private ackWindowStallLogged = false;
  private rxSilenceStallLogged = false;

  // Pattern: compute the ACK payload when state changes (on data receive),
  // but send the latest ACK on a tight interval. This keeps the send path cheap,
  // which is important in Node under heavy load.
  private lastAckPacket: Buffer = Buffer.alloc(0);
  private ackSentCount = 0;

  // Decouple UDP receive path (ACK timing) from consumer parsing.
  // Emitting data synchronously from the UDP socket callback can block the event loop
  // (especially with verbose logging / heavy frame parsing), which delays ACKs and can
  // cause the camera to abort the stream.
  private pendingData: Buffer[] = [];
  private pendingDataOffset = 0;
  private drainScheduled = false;

  private getKeepAliveTid(): number {
    // Keep a stable TID for device keepalive.
    // Many cameras appear to associate the session with that TID.
    if (this.discoveryTid != null) return this.discoveryTid;
    return (Math.floor(Math.random() * 255) | 0) >>> 0;
  }

  constructor(options: BcUdpStreamOptions) {
    super();
    this.opts = options;
    this.mtu = BCUDP_DEFAULT_MTU;
  }

  /** True if the underlying UDP socket is open and the remote peer is known. */
  /**
   * Attach an info-level logger for high-signal diagnostic milestones
   * (DNS resolution, outgoing UDP probe sends, P2P UID lookup wins/losses,
   * BCUDP local discovery timeouts). The lib's `BaichuanClient` calls
   * this immediately after constructing the stream so consumers get
   * actionable progress logs without enabling the per-packet debug trace.
   * Safe to call repeatedly; only the most recent logger is used.
   */
  setLogger(logger: import("../debug/DebugConfig").Logger | undefined): void {
    this.discoveryLogger = logger;
  }

  isConnected(): boolean {
    return !!this.sock && !!this.remote && this.cameraId != null;
  }

  async connect(): Promise<void> {
    if (this.sock) return;
    const sock = dgram.createSocket("udp4");
    this.sock = sock;

    try {
      sock.setRecvBufferSize(4 * 1024 * 1024);
      sock.setSendBufferSize(4 * 1024 * 1024);
    } catch (e) {
      // Ignore if not supported
    }

    sock.on("message", (msg, rinfo) => {
      try {
        const p = decodeBcUdpPacket(msg);
        this.handlePacket(p, rinfo.address, rinfo.port);
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      }
    });
    sock.on("error", (e) => this.emit("error", e));
    sock.on("close", () => this.emit("close"));

    // Let the kernel pick a free ephemeral source port.
    //
    // Earlier versions tried to randomly bind in the 53500-53999 range
    // (matching neolink's heuristic). That range collides surprisingly
    // often when 5 UDP discovery methods race in parallel — even with a
    // shuffled retry the user-visible log showed `bind EADDRINUSE` in
    // ~1% of cycles. There's no protocol reason BCUDP needs a specific
    // local port — the camera always replies to the source port of our
    // packet, not a hardcoded value. So we just ask the kernel.
    await new Promise<void>((resolve, reject) => {
      const onErr = (e: Error) => reject(e);
      sock.once("error", onErr);
      sock.bind(0, "0.0.0.0", () => {
        sock.removeListener("error", onErr);
        resolve();
      });
    });

    if (this.opts.mode === "direct") {
      this.remote = { host: this.opts.host, port: this.opts.port };
      this.clientId = this.opts.clientId;
      this.cameraId = this.opts.cameraId;
    } else {
      await this.discoveryUid(sock);
    }

    this.startTimers();
  }

  private async discoveryUid(sock: dgram.Socket): Promise<void> {
    if (this.opts.mode !== "uid")
      throw new Error("Internal: discoveryUid called for non-uid mode");

    const method: BcUdpDiscoveryMethod =
      this.opts.discoveryMethod ?? "local-direct";

    if (method === "local-broadcast" || method === "local-direct") {
      await this.discoveryUidLocal(sock, { localMode: method });
      return;
    }

    if (method !== "remote" && method !== "map" && method !== "relay") {
      throw new Error(`Unsupported BCUDP discovery method: ${String(method)}`);
    }

    await this.discoveryUidP2p(sock, method);
  }

  private getLocalIPv4(): string {
    const ifaces = networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      const entries = ifaces[name];
      if (!entries) continue;
      for (const addr of entries) {
        if (addr.family === "IPv4" && !addr.internal) {
          return addr.address;
        }
      }
    }
    throw new Error(
      "No non-loopback IPv4 address found (required for P2P discovery)",
    );
  }

  private async discoveryUidP2p(
    sock: dgram.Socket,
    method: BcUdpP2pDiscoveryMethod,
  ): Promise<void> {
    if (this.opts.mode !== "uid")
      throw new Error("Internal: discoveryUidP2p called for non-uid mode");

    const addr = sock.address();
    const localPort = typeof addr === "string" ? 0 : (addr as AddressInfo).port;
    const cid = Math.floor(Math.random() * 0x7fffffff) | 0 || 82000;

    const lookup = await this.p2pUidLookup(sock, this.opts.uid);
    const reg = await this.p2pRegister(sock, {
      uid: this.opts.uid,
      cid,
      localPort,
      relay: lookup.relay,
      reg: lookup.reg,
    });

    const conn: "local" | "map" | "relay" =
      method === "remote" ? "local" : method;
    const connected = await this.p2pConnect(
      sock,
      { ...reg, uid: this.opts.uid, cid },
      method,
    );

    await this.p2pConfirm(sock, reg.reg, {
      sid: reg.sid,
      conn,
      cid,
      did: connected.did,
    });

    this.clientId = cid;
    this.cameraId = connected.did;
    this.sid = reg.sid;
    this.discoveryTid = connected.tid;
    this.remote = { host: connected.rhost, port: connected.rport };
  }

  private async p2pUidLookup(
    sock: dgram.Socket,
    uid: string,
  ): Promise<{ reg: IpPort; relay: IpPort }> {
    const log = (msg: string) =>
      this.discoveryLogger?.log?.(`[P2P] ${msg}`);
    const shortUid = uid.length > 7 ? `${uid.slice(0, 5)}…${uid.slice(-2)}` : uid;

    // Race-method dedup. autoDetect fires 3 P2P-based discovery methods
    // (remote / relay / map) in parallel against the same UID. Without
    // this guard each one runs the FULL lookup pipeline independently:
    //   - cloud server-binding HTTP call → 3× duplicate traffic to Reolink
    //   - DNS sweep of 24 relay hostnames → 3× duplicate DNS lookups (and
    //     3× the user-visible sinkhole noise in logs)
    //   - C2M_Q UDP probes against the resolved relay IPs → 3× wasted
    //     packets, 3× the 15s budget burn
    // The lookup result `{reg, relay}` is server-side data — it doesn't
    // depend on which socket asked. So the first caller does the work
    // for all of them. Short positive cache after the first success
    // (30s, mirroring the server-binding negative TTL) lets retries that
    // start AFTER the in-flight one resolves also skip the work.
    const cached = cachedP2pLookups.get(uid);
    if (cached && cached.expires > Date.now()) {
      log(
        `UID=${shortUid} cached lookup hit (relay=${cached.result.relay.ip}:${cached.result.relay.port})`,
      );
      return cached.result;
    }
    const negCached = negCachedP2pLookups.get(uid);
    if (negCached && negCached.expires > Date.now()) {
      // Quick-exit. The previous round already established that P2P is
      // unreachable on this network shape (DNS sinkhole, every relay
      // dropped UDP/9999, etc.) — repeating the 15s lookup tells us the
      // same thing 15s later. Re-throw the original error so the caller
      // sees the same actionable message it would have without dedup.
      const remaining = negCached.expires - Date.now();
      log(
        `UID=${shortUid} negative-cache hit (fail-fast, retry in ${Math.ceil(remaining / 1000)}s)`,
      );
      throw negCached.error;
    }
    const inflight = inflightP2pLookups.get(uid);
    if (inflight) {
      log(`UID=${shortUid} sharing in-flight lookup with concurrent race lane`);
      return await inflight;
    }
    const work = this._doP2pUidLookupWork(sock, uid);
    inflightP2pLookups.set(uid, work);
    try {
      const result = await work;
      cachedP2pLookups.set(uid, {
        result,
        expires: Date.now() + P2P_LOOKUP_CACHE_TTL_MS,
      });
      return result;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      negCachedP2pLookups.set(uid, {
        error: err,
        expires: Date.now() + P2P_LOOKUP_NEG_CACHE_TTL_MS,
      });
      throw err;
    } finally {
      inflightP2pLookups.delete(uid);
    }
  }

  private async _doP2pUidLookupWork(
    sock: dgram.Socket,
    uid: string,
  ): Promise<{ reg: IpPort; relay: IpPort }> {
    const log = (msg: string) =>
      this.discoveryLogger?.log?.(`[P2P] ${msg}`);
    const shortUid = uid.length > 7 ? `${uid.slice(0, 5)}…${uid.slice(-2)}` : uid;
    const t0 = Date.now();

    // Cloud-directory shortcut: ask Reolink's unauthenticated server-binding
    // endpoint which P2P relay this UID is bound to. On success, we collapse
    // the 22-hostname sweep down to ONE — drops DNS lookups, drops UDP
    // round-trips, and dramatically shrinks the DNS-filter blast radius
    // (users behind Pi-hole / AdGuard usually block *.reolink.com but only
    // need to allow `apis.reolink.com` for this call to succeed).
    //
    // ANY failure here (network, sinkhole on apis.reolink.com itself, schema
    // change, server-binding returning a zone we can't route to) is silently
    // demoted to the legacy full sweep — never a hard error.
    const hostnamesToTry: string[] = [];
    const binding = await getServerBinding(uid, {
      ...(this.discoveryLogger ? { logger: this.discoveryLogger } : {}),
    }).catch(() => undefined);
    const hintedHost = pickP2pHostFromBinding(binding);
    if (hintedHost) {
      hostnamesToTry.push(hintedHost);
      log(
        `UID=${shortUid} cloud server-binding → hint=${hintedHost} (will try first)`,
      );
    } else {
      log(
        `UID=${shortUid} cloud server-binding → no hint (apis.reolink.com unreachable / no zone match) → sweeping ${P2P_RELAY_HOSTNAMES.length} fallback hostnames`,
      );
    }
    for (const host of P2P_RELAY_HOSTNAMES) {
      if (!hostnamesToTry.includes(host)) hostnamesToTry.push(host);
    }

    const resolved: string[] = [];
    const sinkholed: Array<{ host: string; ip: string }> = [];
    for (const host of hostnamesToTry) {
      try {
        const answers = await dns.lookup(host, { family: 4, all: true });
        let publicCount = 0;
        let sinkCount = 0;
        for (const a of answers) {
          if (!a.address) continue;
          if (isUnroutableForP2P(a.address)) {
            sinkholed.push({ host, ip: a.address });
            sinkCount++;
            continue;
          }
          if (!resolved.includes(a.address)) {
            resolved.push(a.address);
            publicCount++;
          }
        }
        if (sinkCount > 0 && publicCount === 0) {
          log(
            `DNS ${host} → sinkhole (${sinkholed[sinkholed.length - 1]?.ip}) — DNS filter / /etc/hosts override`,
          );
        } else if (publicCount > 0) {
          // Only chatter about the cloud-hinted host (the one we care about)
          // and host names that produced a fresh IP — keep the noise down on
          // the fallback sweep.
          if (host === hintedHost) {
            log(`DNS ${host} → ${answers.find((a) => !isUnroutableForP2P(a.address))?.address} ✓`);
          }
        }
      } catch (e) {
        log(`DNS ${host} → ENOTFOUND/timeout (${(e as { code?: string })?.code ?? "?"})`);
      }
      // Short-circuit once we have the cloud-hinted host's IPs in hand AND
      // it's the first thing in the list — saves ~20 wasted DNS resolutions
      // on the next-22 fallback list. If the cloud-hinted resolution
      // sinkholes, we keep walking the fallback list as before.
      if (
        hintedHost &&
        host === hintedHost &&
        resolved.length > 0 &&
        sinkholed.length === 0
      ) {
        break;
      }
    }
    if (resolved.length === 0) {
      if (sinkholed.length > 0) {
        // dns.lookup hit a sinkhole — most often /etc/hosts or a DNS filter.
        // Show up to 3 representative samples so the user can grep for the
        // offending entry without us dumping the full P2P_RELAY_HOSTNAMES
        // table into the log. Note: `nslookup`/`dig` will NOT reproduce
        // this because they bypass NSS/`/etc/hosts`; `getent hosts <name>`
        // (or `dscacheutil -q host -a name <name>` on macOS) WILL.
        const samples = sinkholed
          .slice(0, 3)
          .map((s) => `${s.host} → ${s.ip}`)
          .join(", ");
        throw new Error(
          `P2P UID lookup failed: DNS resolves Reolink P2P hostnames to non-routable IPs (${samples}). ` +
            `This is almost certainly an /etc/hosts rewrite or a DNS filter (Pi-hole, AdGuard, NextDNS) ` +
            `blocking *.reolink.com. Battery cameras cannot connect without P2P — whitelist *.reolink.com ` +
            `(at least p2p*.reolink.com on UDP/9999) or remove the override. Verify with ` +
            `\`getent hosts p2p.reolink.com\` inside your container — if it differs from \`nslookup p2p.reolink.com\`, ` +
            `the offender is /etc/hosts.`,
        );
      }
      throw new Error(
        "P2P UID lookup failed: no p2p.reolink.com addresses resolved (DNS failure)",
      );
    }

    log(
      `Resolved ${resolved.length} P2P relay IP(s) (${resolved.slice(0, 3).join(", ")}${resolved.length > 3 ? "…" : ""}). Sending C2M_Q probes (3s budget each, ${P2P_MAX_WAIT_MS}ms total)`,
    );
    const start = Date.now();
    let lastErr: Error | undefined;
    let attemptsMade = 0;
    for (const ip of resolved) {
      const remaining = P2P_MAX_WAIT_MS - (Date.now() - start);
      if (remaining <= 0) {
        log(
          `Aborting after ${attemptsMade} attempt(s) — total budget ${P2P_MAX_WAIT_MS}ms exhausted`,
        );
        break;
      }
      attemptsMade++;
      const probeStart = Date.now();
      try {
        const res = await this.p2pUidLookupOne(
          sock,
          uid,
          { host: ip, port: P2P_LOOKUP_PORT },
          Math.min(remaining, 3_000),
        );
        log(
          `${ip}:${P2P_LOOKUP_PORT} replied in ${Date.now() - probeStart}ms ✓ (total ${Date.now() - t0}ms)`,
        );
        return res;
      } catch (e) {
        const ms = Date.now() - probeStart;
        const msg = (e as { message?: string })?.message ?? String(e);
        log(`${ip}:${P2P_LOOKUP_PORT} no reply after ${ms}ms (${msg})`);
        lastErr = e instanceof Error ? e : new Error(String(e));
      }
    }
    log(
      `Exhausted all ${attemptsMade} relay candidate(s) after ${Date.now() - t0}ms — UID lookup failed`,
    );
    throw lastErr ?? new Error("P2P UID lookup failed");
  }

  private async p2pUidLookupOne(
    sock: dgram.Socket,
    uid: string,
    dest: SockAddr,
    timeoutMs: number,
  ): Promise<{ reg: IpPort; relay: IpPort; sentBytes: number; rxBytes: number }> {
    const tid = (Math.floor(Math.random() * 0x7fffffff) | 0) >>> 0;
    const xml = buildC2mQ({ uid });
    const pkt = encodeDiscoveryPacket(tid, xml);
    // Track outbound bytes (sum across the initial send + retries) and
    // inbound bytes (anything that lands while we're waiting, even if it
    // doesn't parse as a valid M2C_Q_R reply). Both surface in the
    // timeout error message — without this it's impossible to tell
    // "kernel send failed" from "send succeeded but nothing comes back"
    // from "junk arrived but didn't parse".
    const counters = { sentBytes: 0, rxBytes: 0 };

    return await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        cleanup();
        const err = new Error(
          `P2P UID lookup timeout (${dest.host}:${dest.port}) — sent=${counters.sentBytes}B rx=${counters.rxBytes}B`,
        );
        (err as { sentBytes?: number; rxBytes?: number }).sentBytes =
          counters.sentBytes;
        (err as { sentBytes?: number; rxBytes?: number }).rxBytes =
          counters.rxBytes;
        reject(err);
      }, timeoutMs);

      const onMsg = (msg: Buffer) => {
        counters.rxBytes += msg.length;
        try {
          const p = decodeBcUdpPacket(msg);
          if (p.kind !== "discovery") return;
          if (p.tid >>> 0 !== tid >>> 0) return;
          const qr = parseM2cQr(p.xml);
          if (!qr?.reg || !qr?.relay) return;
          cleanup();
          resolve({
            reg: qr.reg,
            relay: qr.relay,
            sentBytes: counters.sentBytes,
            rxBytes: counters.rxBytes,
          });
        } catch {
          // ignore
        }
      };

      const send = () => {
        try {
          sock.send(pkt, dest.port, dest.host);
          counters.sentBytes += pkt.length;
        } catch {
          // ignore
        }
      };

      const retryTimer = setIntervalNode(send, P2P_RESEND_WAIT_MS);
      const cleanup = () => {
        clearTimeout(deadline);
        clearInterval(retryTimer);
        sock.off("message", onMsg);
      };

      sock.on("message", onMsg);
      send();
    });
  }

  private async p2pRegister(
    sock: dgram.Socket,
    params: {
      uid: string;
      cid: number;
      localPort: number;
      reg: IpPort;
      relay: IpPort;
    },
  ): Promise<{
    reg: SockAddr;
    dev?: SockAddr;
    dmap?: SockAddr;
    relay?: SockAddr;
    sid: number;
  }> {
    const localIp = this.getLocalIPv4();
    const tid = (Math.floor(Math.random() * 0x7fffffff) | 0) >>> 0;
    const xml = buildC2rC({
      uid: params.uid,
      cli: { ip: localIp, port: params.localPort },
      relay: params.relay,
      cid: params.cid,
      family: 4,
      revision: 3,
    });
    const pkt = encodeDiscoveryPacket(tid, xml);
    const regDest: SockAddr = { host: params.reg.ip, port: params.reg.port };

    const parsed = await new Promise<{
      sid: number;
      dev?: SockAddr;
      dmap?: SockAddr;
      relay?: SockAddr;
    }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`P2P register timeout after ${P2P_MAX_WAIT_MS}ms`));
      }, P2P_MAX_WAIT_MS);

      const onMsg = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        try {
          const p = decodeBcUdpPacket(msg);
          if (p.kind !== "discovery") return;
          if (p.tid >>> 0 !== tid >>> 0) return;

          const r = parseR2cCr(p.xml);
          if (!r) return;
          if (r.rsp === -1 || r.rsp === -3) {
            cleanup();
            reject(new Error(`P2P register rejected (rsp=${r.rsp})`));
            return;
          }
          if (r.sid == null) return;

          const normalize = (ipPort?: IpPort): SockAddr | undefined => {
            if (!ipPort?.ip) return undefined;
            const port = ipPort.port === 0 ? rinfo.port : ipPort.port;
            if (!port) return undefined;
            return { host: ipPort.ip, port };
          };

          const dev = normalize(r.dev);
          const dmap = normalize(r.dmap);
          const relay = normalize(r.relay);
          if (!dev && !dmap && !relay) return;

          cleanup();
          resolve({
            sid: r.sid,
            ...(dev ? { dev } : {}),
            ...(dmap ? { dmap } : {}),
            ...(relay ? { relay } : {}),
          });
        } catch {
          // ignore
        }
      };

      const send = () => {
        try {
          sock.send(pkt, regDest.port, regDest.host);
        } catch {
          // ignore
        }
      };

      const retryTimer = setIntervalNode(send, P2P_RESEND_WAIT_MS);
      const cleanup = () => {
        clearTimeout(timeout);
        clearInterval(retryTimer);
        sock.off("message", onMsg);
      };

      sock.on("message", onMsg);
      send();
    });

    return {
      reg: regDest,
      sid: parsed.sid,
      ...(parsed.dev ? { dev: parsed.dev } : {}),
      ...(parsed.dmap ? { dmap: parsed.dmap } : {}),
      ...(parsed.relay ? { relay: parsed.relay } : {}),
    };
  }

  private async p2pConnect(
    sock: dgram.Socket,
    reg: {
      reg: SockAddr;
      dev?: SockAddr;
      dmap?: SockAddr;
      relay?: SockAddr;
      sid: number;
      uid: string;
      cid: number;
    },
    method: BcUdpP2pDiscoveryMethod,
  ): Promise<{ did: number; rhost: string; rport: number; tid: number }> {
    if (method === "remote") {
      const tasks: Array<
        Promise<{ did: number; rhost: string; rport: number; tid: number }>
      > = [];
      if (reg.dev)
        tasks.push(
          this.p2pClientInitiated(sock, {
            sid: reg.sid,
            cid: reg.cid,
            conn: "local",
            dest: reg.dev,
          }),
        );
      if (reg.dmap)
        tasks.push(
          this.p2pDeviceInitiated(sock, {
            sid: reg.sid,
            cid: reg.cid,
            conn: "local",
            expectFrom: reg.dmap,
          }),
        );
      if (tasks.length === 0)
        throw new Error("P2P remote discovery: missing dev/dmap addresses");
      return await Promise.race(tasks);
    }

    if (method === "map") {
      if (!reg.dmap) throw new Error("P2P map discovery: missing dmap address");
      return await this.p2pDeviceInitiated(sock, {
        sid: reg.sid,
        cid: reg.cid,
        conn: "map",
        expectFrom: reg.dmap,
      });
    }

    // relay
    if (!reg.relay)
      throw new Error("P2P relay discovery: missing relay address");
    return await this.p2pClientInitiated(sock, {
      sid: reg.sid,
      cid: reg.cid,
      conn: "relay",
      dest: reg.relay,
      requireConnMatch: true,
    });
  }

  private async p2pClientInitiated(
    sock: dgram.Socket,
    params: {
      sid: number;
      cid: number;
      conn: "local" | "relay";
      dest: SockAddr;
      requireConnMatch?: boolean;
    },
  ): Promise<{ did: number; rhost: string; rport: number; tid: number }> {
    const tid = (Math.floor(Math.random() * 0x7fffffff) | 0) >>> 0;
    const xml = buildC2dT({
      sid: params.sid,
      conn: params.conn,
      cid: params.cid,
      mtu: this.mtu,
    });
    const pkt = encodeDiscoveryPacket(tid, xml);

    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `P2P client-initiated (${params.conn}) timeout after ${P2P_MAX_WAIT_MS}ms`,
          ),
        );
      }, P2P_MAX_WAIT_MS);

      const onMsg = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        try {
          const p = decodeBcUdpPacket(msg);
          if (p.kind !== "discovery") return;
          const cfm = parseD2cCfm(p.xml);
          if (!cfm) return;
          if (cfm.cid !== params.cid) return;
          if (cfm.sid !== params.sid) return;
          if (params.requireConnMatch && (cfm.conn ?? "") !== params.conn)
            return;
          if (cfm.did == null) return;
          cleanup();
          resolve({
            did: cfm.did,
            rhost: rinfo.address,
            rport: rinfo.port,
            tid,
          });
        } catch {
          // ignore
        }
      };

      const send = () => {
        try {
          sock.send(pkt, params.dest.port, params.dest.host);
        } catch {
          // ignore
        }
      };

      const retryTimer = setIntervalNode(send, P2P_RESEND_WAIT_MS);
      const cleanup = () => {
        clearTimeout(timeout);
        clearInterval(retryTimer);
        sock.off("message", onMsg);
      };

      sock.on("message", onMsg);
      send();
    });
  }

  private async p2pDeviceInitiated(
    sock: dgram.Socket,
    params: {
      sid: number;
      cid: number;
      conn: "local" | "map";
      expectFrom: SockAddr;
    },
  ): Promise<{ did: number; rhost: string; rport: number; tid: number }> {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `P2P device-initiated (${params.conn}) timeout after ${P2P_MAX_WAIT_MS}ms`,
          ),
        );
      }, P2P_MAX_WAIT_MS);

      let state: "wait_t" | "wait_cfm" = "wait_t";
      let did: number | undefined;
      let tid: number | undefined;
      let rhost: string | undefined;
      let rport: number | undefined;
      let resendA: NodeJS.Timeout | undefined;

      const sendA = () => {
        if (
          state !== "wait_cfm" ||
          did == null ||
          tid == null ||
          rhost == null ||
          rport == null
        )
          return;
        try {
          const aXml = buildC2dA({
            sid: params.sid,
            conn: params.conn,
            cid: params.cid,
            did,
            mtu: this.mtu,
          });
          const aPkt = encodeDiscoveryPacket(tid, aXml);
          sock.send(aPkt, rport, rhost);
        } catch {
          // ignore
        }
      };

      const onMsg = (msg: Buffer, info: dgram.RemoteInfo) => {
        try {
          const p = decodeBcUdpPacket(msg);
          if (p.kind !== "discovery") return;

          if (state === "wait_t") {
            const dt = parseD2cT(p.xml);
            if (!dt) return;
            if (dt.cid !== params.cid) return;
            if (dt.sid !== params.sid) return;
            if ((dt.conn ?? "") !== params.conn) return;
            if (info.address !== params.expectFrom.host) return;
            if (
              params.expectFrom.port &&
              info.port !== params.expectFrom.port
            ) {
              // Some environments can re-map ports; be permissive if we know only host.
            }

            did = dt.did;
            tid = p.tid;
            rhost = info.address;
            rport = info.port;
            state = "wait_cfm";

            sendA();
            resendA = setIntervalNode(sendA, P2P_RESEND_WAIT_MS);
            return;
          }

          const cfm = parseD2cCfm(p.xml);
          if (!cfm) return;
          if (cfm.cid !== params.cid) return;
          if (cfm.sid !== params.sid) return;
          if (cfm.did == null || did == null) return;
          if (cfm.did !== did) return;
          if ((cfm.conn ?? "") !== params.conn) return;

          cleanup();
          resolve({
            did,
            rhost: info.address,
            rport: info.port,
            tid: tid ?? 0,
          });
        } catch {
          // ignore
        }
      };

      const cleanup = () => {
        clearTimeout(timeout);
        if (resendA) clearInterval(resendA);
        sock.off("message", onMsg);
      };

      sock.on("message", onMsg);
    });
  }

  private async p2pConfirm(
    sock: dgram.Socket,
    reg: SockAddr,
    params: { sid: number; conn: string; cid: number; did: number },
  ): Promise<void> {
    const xml = buildC2rCfm({
      sid: params.sid,
      conn: params.conn,
      rsp: 0,
      cid: params.cid,
      did: params.did,
    });
    for (let i = 0; i < 5; i++) {
      const tid = (Math.floor(Math.random() * 0x7fffffff) | 0) >>> 0;
      const pkt = encodeDiscoveryPacket(tid, xml);
      try {
        sock.send(pkt, reg.port, reg.host);
      } catch {
        // ignore
      }
      await sleep(P2P_RESEND_WAIT_MS);
    }
  }

  private async discoveryUidLocal(
    sock: dgram.Socket,
    opts?: { localMode?: "local-broadcast" | "local-direct" },
  ): Promise<void> {
    if (this.opts.mode !== "uid")
      throw new Error("Internal: discoveryUidLocal called for non-uid mode");
    // Internal defaults (do not expose knobs):
    // - Battery cameras may be sleeping -> keep a longer timeout.
    // - Send to discovery ports 2015 / 2018 / 9999. The 9999 port is
    //   the P2P scan listener — battery cameras (Argus / B-series) bind
    //   here in addition to / instead of 2015/2018. Costs one extra
    //   datagram per discovery cycle and substantially improves
    //   local-direct discovery success for battery cams (see the
    //   BCUDP_DISCOVERY_PORT_P2P_SCAN constant for the full rationale).
    // - Use broadcast to discover by UID.
    const ports = [
      BCUDP_DISCOVERY_PORT_LOCAL_ANY,
      BCUDP_DISCOVERY_PORT_LOCAL_UID,
      BCUDP_DISCOVERY_PORT_P2P_SCAN,
    ];
    // Collect per-interface broadcast addresses (like neolink) + global broadcast.
    const broadcastHosts: string[] = ["255.255.255.255"];
    const ifaces = networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      const entries = ifaces[name];
      if (!entries) continue;
      for (const addr of entries) {
        if (addr.family === "IPv4" && !addr.internal && addr.cidr) {
          // Compute broadcast from address + netmask
          const ipParts = addr.address.split(".").map(Number);
          const maskParts = addr.netmask.split(".").map(Number);
          if (ipParts.length === 4 && maskParts.length === 4) {
            const bcast = ipParts
              .map((octet, i) => (octet! | (~maskParts[i]! & 0xff)))
              .join(".");
            if (!broadcastHosts.includes(bcast)) {
              broadcastHosts.push(bcast);
            }
          }
        }
      }
    }
    const directHost = (this.opts.directHost ?? "").trim();
    const localMode = opts?.localMode ?? "local-broadcast";
    const directFirstWindowMs =
      localMode === "local-direct" && directHost ? 3_000 : 0;
    // 15s default — battery cameras that are awake answer in 1-5s, and
    // anything not responding by 15s is overwhelmingly "asleep" or
    // "off-LAN", at which point a longer wait just delays the
    // user-visible failure without changing the outcome. The previous
    // 30s default pushed total autodetect failure time to ~100s for
    // offline cameras (5 parallel methods × 30s) — drops to ~50s with
    // 15s. Configurable so a pathologically slow LAN can opt back into
    // the longer window.
    const discoveryTimeout =
      typeof this.opts.localDiscoveryTimeoutMs === "number" &&
      this.opts.localDiscoveryTimeoutMs > 0
        ? this.opts.localDiscoveryTimeoutMs
        : 15_000;
    const retryInterval = 500;

    const startMs = Date.now();

    sock.setBroadcast(true);

    const addr = sock.address();
    const localPort = typeof addr === "string" ? 0 : (addr as AddressInfo).port;
    const cid = Math.floor(Math.random() * 0x7fffffff) | 0 || 82000;

    // Diagnostic milestone: tell the user what we're about to do. For
    // battery cams that don't answer, this is often the only signal
    // distinguishing "we never sent anything" from "we sent and got
    // nothing back" — invaluable when diagnosing firewalls / VLANs.
    const log = (msg: string) =>
      this.discoveryLogger?.log?.(`[BCUDP] ${msg}`);
    const shortUid =
      this.opts.uid.length > 7
        ? `${this.opts.uid.slice(0, 5)}…${this.opts.uid.slice(-2)}`
        : this.opts.uid;
    log(
      `local discovery: mode=${localMode} uid=${shortUid} ports=[${ports.join(", ")}] ` +
        `broadcasts=[${broadcastHosts.join(", ")}]${directHost ? ` direct=${directHost}` : ""} ` +
        `localBindPort=${localPort} timeout=${discoveryTimeout}ms`,
    );

    // Source-IP / multi-NIC diagnostic. When the host running this
    // library has more than one local IPv4 interface (Tailscale,
    // VPN, Docker bridge, Parallels, secondary VLAN), the kernel
    // picks the egress NIC based on the routing table, which can
    // surprise users behind setups where the "wrong" NIC has a
    // lower-metric default route. Some Reolink battery cams
    // (Argus B-series in particular) silently drop discovery
    // packets whose source IP isn't in their own subnet — so if
    // the kernel picks a NIC on a foreign subnet, our packets
    // arrive at the cam and get filtered out at the application
    // layer with no reply. The user sees "sent=N replies=0" and
    // assumes the cam is sleeping when it isn't. This block
    // turns that silent failure into one clear log line.
    if (directHost && localMode === "local-direct") {
      try {
        const egress = await probeEgressForHost(directHost, ports[0] ?? 2015);
        const sameSubnet = isSameSubnetAsAnyLocalIface(directHost, egress);
        if (sameSubnet === "mismatch") {
          log(
            `WARN: kernel-chosen source IP ${egress.localAddress} is NOT in the same subnet as ${directHost}. ` +
              `Some Reolink battery cams silently drop discovery packets with off-subnet source IPs. ` +
              `If discovery fails, check your routing table — likely a Tailscale / VPN / secondary NIC stealing the default route.`,
          );
        } else {
          log(
            `egress for ${directHost} → src=${egress.localAddress}` +
              (sameSubnet === "same"
                ? ` (same subnet ✓)`
                : ` (subnet relationship unknown)`),
          );
        }
      } catch (e) {
        // Probe is best-effort. A connect() against a battery cam
        // that's truly asleep will EHOSTDOWN here, which is itself a
        // useful diagnostic but not worth a noisy log line at this
        // layer (the timeout path below already says it).
        this.emit("debug", "egress_probe_failed", e);
      }
    }
    let bytesSent = 0;
    let pktsRecv = 0;
    sock.on("message", () => {
      pktsRecv++;
    });

    // Build discovery packet (will be reused for retries)
    // Default OS is "MAC" for discovery
    const xml = buildC2dC({
      uid: this.opts.uid,
      clientPort: localPort,
      cid,
      mtu: this.mtu,
    });

    const reply = await new Promise<{
      cid: number;
      did: number;
      rhost: string;
      rport: number;
      sid?: number;
      tid?: number;
    }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (retryTimer) clearInterval(retryTimer);
        sock.off("message", onMsg);
        // Diagnostic: tell the user EXACTLY what happened — how many
        // bytes left the box vs how many came back. If bytesSent > 0
        // and pktsRecv === 0, packets are leaving but nothing's coming
        // back (camera asleep, off the LAN, or firewall is dropping
        // replies). If bytesSent === 0, our outgoing path is broken
        // (kernel send failed, no broadcast permission, etc.). The
        // distinction is critical for unblocking the user.
        log(
          `local discovery timeout after ${discoveryTimeout}ms — sent=${bytesSent}B replies=${pktsRecv} ` +
            `(camera likely sleeping / off-LAN / firewall dropping replies)`,
        );
        reject(
          new Error(
            `BCUDP discovery timeout after ${discoveryTimeout}ms (camera may be sleeping or unreachable)`,
          ),
        );
      }, discoveryTimeout);
      // Track the timeout so close() can cancel it.
      this.discoveryTimers.push(timeout);

      let retryTimer: NodeJS.Timeout | undefined;
      let retryCount = 0;
      let discoveredSid: number | undefined;
      let discoveredTid: number | undefined;
      let discovered:
        | { cid: number; did: number; rhost: string; rport: number }
        | undefined;
      let sentT = false;
      let gotT = false;
      let sentA = false;
      let finalizeTimer: NodeJS.Timeout | undefined;

      const maybeFinalize = (reason: string) => {
        if (!discovered) return;
        // Once we have cid/did, we can proceed. SID helps stability but some cams omit it.
        // If we managed to complete T/A, great; otherwise continue with best-effort.
        if (finalizeTimer) return;
        // Small delay to allow an immediate CFM to arrive after A.
        finalizeTimer = setTimeout(() => {
          const d = discovered;
          const sid = discoveredSid;
          const tid = discoveredTid;
          if (!d) return;
          sock.off("message", onMsg);
          clearTimeout(timeout);
          if (retryTimer) clearInterval(retryTimer);
          this.emit("debug", "discovery_finalize", {
            reason,
            ...(sid != null ? { sid } : {}),
            ...d,
          });
          resolve({
            ...d,
            ...(sid != null ? { sid } : {}),
            ...(tid != null ? { tid } : {}),
          });
        }, 250);
      };

      const sendT = (rhost: string, rport: number) => {
        if (sentT) return;
        if (!discovered) return;
        // Do NOT send C2D_T when SID is unknown.
        // Some cameras appear to treat unsolicited C2D_T as an error and later disconnect (D2C_DISC).
        if (discoveredSid == null) return;
        try {
          const tid = (Math.floor(Math.random() * 0x7fffffff) | 0) >>> 0;
          const tXml = buildC2dT({
            ...(discoveredSid != null ? { sid: discoveredSid } : {}),
            cid: discovered.cid,
            mtu: this.mtu,
            conn: "local",
          });
          const tPkt = encodeDiscoveryPacket(tid, tXml);
          sock.send(tPkt, rport, rhost);
          sentT = true;
          this.emit("debug", "discovery_t_send", {
            sid: discoveredSid,
            cid: discovered.cid,
            did: discovered.did,
            rhost,
            rport,
          });
        } catch (e) {
          this.emit("debug", "discovery_t_send_error", e);
        }
      };

      const sendA = (
        tid: number,
        rhost: string,
        rport: number,
        dt: { sid: number; cid: number; did: number; conn?: string },
      ) => {
        if (sentA) return;
        try {
          const aXml = buildC2dA({
            sid: dt.sid,
            conn: dt.conn ?? "local",
            cid: dt.cid,
            did: dt.did,
            mtu: this.mtu,
          });
          const aPkt = encodeDiscoveryPacket(tid, aXml);
          sock.send(aPkt, rport, rhost);
          sentA = true;
          this.emit("debug", "discovery_a_send", {
            sid: dt.sid,
            cid: dt.cid,
            did: dt.did,
            rhost,
            rport,
          });
        } catch (e) {
          this.emit("debug", "discovery_a_send_error", e);
        }
      };

      const onMsg = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
        try {
          const p = decodeBcUdpPacket(msg);
          if (p.kind !== "discovery") return;

          // Helpful for debugging odd camera behavior.
          this.emit("debug", "discovery_rx", {
            tid: p.tid,
            rhost: rinfo.address,
            rport: rinfo.port,
            xmlPreview: p.xml.slice(0, 120),
          });

          // Some models send a D2C_CFM before/around discovery completion.
          // Treat it as a strong signal that the session is established.
          const cfm = parseD2cCfm(p.xml);
          if (cfm) {
            discoveredSid = cfm.sid;
            if (!discovered && cfm.cid != null && cfm.did != null) {
              discovered = {
                cid: cfm.cid,
                did: cfm.did,
                rhost: rinfo.address,
                rport: rinfo.port,
              };
            }
            // If we have enough to proceed, finalize (but still attempt T/A if possible).
            if (discovered) {
              sendT(rinfo.address, rinfo.port);
              maybeFinalize("cfm");
            }
          }

          // Camera->Client T step. Reply with C2D_A using the same tid.
          const dt = parseD2cT(p.xml);
          if (dt) {
            gotT = true;
            discoveredSid = dt.sid;
            if (!discovered) {
              discovered = {
                cid: dt.cid,
                did: dt.did,
                rhost: rinfo.address,
                rport: rinfo.port,
              };
            }
            this.emit("debug", "discovery_t_rx", {
              sid: dt.sid,
              cid: dt.cid,
              did: dt.did,
              rhost: rinfo.address,
              rport: rinfo.port,
            });
            sendA(p.tid, rinfo.address, rinfo.port, dt);
            // After receiving T and sending A, we should be good to proceed.
            maybeFinalize("t_a");
            return;
          }

          const parsed = parseD2cCr(p.xml);
          if (!parsed) return;
          if (parsed.rsp !== 0) return;
          // Success! Camera responded
          this.emit("debug", "discovery_success", {
            retryCount,
            rhost: rinfo.address,
            rport: rinfo.port,
            sid: parsed.sid ?? discoveredSid,
            timer: parsed.timer,
          });

          discoveredTid = p.tid;
          discovered = {
            cid: parsed.cid,
            did: parsed.did,
            rhost: rinfo.address,
            rport: rinfo.port,
          };
          if (parsed.sid != null) discoveredSid = parsed.sid;

          // Attempt T handshake if SID is available.
          sendT(rinfo.address, rinfo.port);

          // Don't resolve immediately: give the camera a chance to complete T/A/CFM.
          // If it doesn't, we'll finalize shortly anyway.
          if (gotT || sentA) {
            maybeFinalize("cr_t");
          } else {
            // If SID is missing, we might still proceed without T.
            // If SID is present, allow a brief window for D2C_T.
            if (discoveredSid != null) {
              if (finalizeTimer) clearTimeout(finalizeTimer);
              finalizeTimer = setTimeout(() => {
                maybeFinalize("cr_timeout");
              }, 1500);
            } else {
              maybeFinalize("cr_no_sid");
            }
          }
          return;
        } catch {
          // ignore
        }
      };
      sock.on("message", onMsg);

      // Send initial discovery packet to all ports
      const sendDiscovery = () => {
        const tid = (Math.floor(Math.random() * 255) | 0) >>> 0;
        const packet = encodeDiscoveryPacket(tid, xml);

        const elapsedMs = Date.now() - startMs;
        const hosts = (() => {
          if (localMode === "local-direct") {
            if (directHost) {
              // Prefer direct unicast first, then add broadcast as fallback.
              if (directFirstWindowMs > 0 && elapsedMs < directFirstWindowMs)
                return [directHost];
              return [directHost, ...broadcastHosts];
            }
            // No direct host -> degrade gracefully to broadcast.
            return broadcastHosts;
          }
          // local-broadcast: broadcast only.
          return broadcastHosts;
        })();

        for (const host of Array.from(new Set(hosts))) {
          for (const port of ports) {
            try {
              sock.send(packet, port, host);
              bytesSent += packet.length;
              retryCount++;
              this.emit("debug", "discovery_send", { retryCount, host, port });
            } catch {
              // Socket may have been closed; silently ignore send errors during discovery.
              // Previously this emitted "error" which became an uncaughtException.
            }
          }
        }
      };

      // Send initial packet immediately
      sendDiscovery();

      // Retry sending discovery packets at regular intervals to wake up sleeping cameras
      retryTimer = setIntervalNode(() => {
        sendDiscovery();
      }, retryInterval);

      // Track this timer so close() can cancel it even if discovery is still pending.
      this.discoveryTimers.push(retryTimer);
    });

    this.clientId = reply.cid;
    this.cameraId = reply.did;
    this.sid = reply.sid;
    this.discoveryTid = reply.tid;
    // After discovery, the peer is the responder address (port may vary by model).
    this.remote = { host: reply.rhost, port: reply.rport };
  }

  private startTimers(): void {
    if (
      !this.sock ||
      !this.remote ||
      this.clientId == null ||
      this.cameraId == null
    ) {
      throw new Error("BCUDP not ready");
    }

    this.connectedAtMs = Date.now();
    this.ackWindowStallLogged = false;
    this.rxSilenceStallLogged = false;

    // Initialize ACK packet (empty)
    this.updateAckPacket();

    // Send initial heartbeat immediately
    this.sendHeartbeat();

    // ACK every 10ms (official client behavior)
    this.ackTimer = setIntervalNode(() => {
      try {
        this.sendAckFast();
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      }
    }, 10);

    // resend every 500ms
    this.resendTimer = setIntervalNode(() => {
      try {
        this.resendOutstanding();
        const now = Date.now();
        this.checkStalls(now);
        this.checkDeadPeer(now);
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      }
    }, 500);

    // Heartbeat: send every 1s with stable TID. Some cameras disconnect if the heartbeat
    // isn't sent frequently enough.
    this.hbTimer = setIntervalNode(() => {
      try {
        this.sendHeartbeat();
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      }
    }, 1000);
  }

  private sendHeartbeat(): void {
    if (
      !this.sock ||
      !this.remote ||
      this.clientId == null ||
      this.cameraId == null
    )
      return;
    // Keep a stable TID for keepalive.
    const tid = this.getKeepAliveTid();

    let xml: string;
    // Send C2D_HB as soon as it has CID and DID, even if SID is not yet assigned (or is 0).
    // This keeps the session alive and seems to be what the camera expects after the initial handshake.
    xml = buildC2dHb({ cid: this.clientId, did: this.cameraId });

    const pkt = encodeDiscoveryPacket(tid, xml);

    this.emit("debug", "udp_hb_send", {
      tid,
      xml,
      host: this.remote.host,
      port: this.remote.port,
    });

    // Send to current remote (data port)
    this.sock.send(pkt, this.remote.port, this.remote.host);

    // Do NOT send heartbeats to discovery ports (2015/2018) in the main loop.
    // Only send to the connected address.
    // Sending to discovery ports can confuse some cameras and may cause the stream to drop.
  }

  private buildAckPayload(): { packetId: number; payload: Buffer } {
    // Some cameras will disconnect if the ACK truth-table grows to ~205 bytes.
    // Keep it comfortably below that.
    const MAX_ACK_PAYLOAD_BYTES = 200;

    // Match official client behavior: until we've received and consumed at least
    // one packet (packetsWant>0), send the special "empty" ACK.
    // This uses group_id=0xffffffff + packet_id=0xffffffff + empty payload.
    // Avoid sending packet_id=0xffffffff with a non-empty truth-table.
    if (this.packetsWant === 0) {
      return { packetId: 0xffffffff, payload: Buffer.alloc(0) };
    }
    let firstMissing = this.packetsWant;
    while (this.received.has(firstMissing)) firstMissing++;

    let max = firstMissing - 1;
    // Avoid spread/Math.max over iterators (can be very costly when many packets are buffered).
    for (const k of this.received.keys()) {
      if (k > max) max = k;
    }

    // Cap the ACK bitmap window to avoid disconnects.
    const maxAllowed = firstMissing + MAX_ACK_PAYLOAD_BYTES - 1;
    if (max > maxAllowed) max = maxAllowed;

    if (max < firstMissing) {
      return { packetId: (firstMissing - 1) >>> 0, payload: Buffer.alloc(0) };
    }

    const len = max - firstMissing + 1;
    const bytes = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = this.received.has(firstMissing + i) ? 1 : 0;
    }
    return { packetId: (firstMissing - 1) >>> 0, payload: bytes };
  }

  private updateAckPacket(): void {
    if (this.cameraId == null) return;
    const { packetId, payload } = this.buildAckPayload();
    this.lastAckPacket = encodeAckPacket({
      connectionId: this.cameraId, // towards camera: did
      // group_id=0xffffffff is only used for the special empty ACK.
      groupId: packetId === 0xffffffff && payload.length === 0 ? 0xffffffff : 0,
      packetId,
      maybeLatency: this.ackLatency.getValue(),
      payload,
    });
  }

  private sendAckFast(): void {
    if (!this.sock || !this.remote || this.lastAckPacket.length === 0) return;
    this.sock.send(this.lastAckPacket, this.remote.port, this.remote.host);
    this.ackSentCount++;
    if (this.ackSentCount % 100 === 0) {
      this.emit("debug", "ack_sent_100", {
        latency: this.ackLatency.getValue(),
      });
    }
  }

  private scheduleAck(reason: "data" | "manual" = "data"): void {
    // With the cached ACK packet + 10ms timer, we avoid sending ACKs on every
    // inbound packet to prevent overwhelming the camera.
    if (reason === "manual") {
      if (this.ackScheduled) return;
      this.ackScheduled = true;
      setImmediate(() => {
        this.ackScheduled = false;
        try {
          this.sendAckFast();
        } catch (e) {
          this.emit("error", e instanceof Error ? e : new Error(String(e)));
        }
      });
      this.emit("debug", "ack_scheduled", { reason });
    }
  }

  /**
   * Snapshot of the session's health, for the disconnect log of the owner.
   * Packet ids are the camera's (rx) and ours acknowledged by the camera (ack).
   */
  getSessionDiagnostics(now = Date.now()): BcUdpSessionDiagnostics {
    let oldestUnackedAgeMs: number | undefined;
    for (const entry of this.sent.values()) {
      const age = now - entry.ts;
      if (oldestUnackedAgeMs === undefined || age > oldestUnackedAgeMs)
        oldestUnackedAgeMs = age;
    }
    return {
      sessionAgeMs:
        this.connectedAtMs !== undefined ? now - this.connectedAtMs : undefined,
      lastRxAgoMs:
        this.lastRxAtMs !== undefined ? now - this.lastRxAtMs : undefined,
      lastDataRxPacketId: this.lastDataRxPacketId,
      lastDataRxAgoMs:
        this.lastDataRxAtMs !== undefined ? now - this.lastDataRxAtMs : undefined,
      lastAckRxPacketId: this.lastAckRxPacketId,
      lastAckRxAgoMs:
        this.lastAckRxAtMs !== undefined ? now - this.lastAckRxAtMs : undefined,
      unackedPackets: this.sent.size,
      ...(oldestUnackedAgeMs !== undefined ? { oldestUnackedAgeMs } : {}),
      discFromCamera: this.discFromCameraAtMs !== undefined,
      ...(this.holSinceMs !== undefined && this.received.size > 0
        ? {
            holBlockedMs: now - this.holSinceMs,
            holMissingPacketId: this.packetsWant,
          }
        : {}),
      holBufferedPackets: this.received.size,
    };
  }

  /**
   * Logs (once per stall) when the camera stops acknowledging our packets or
   * stops sending anything at all, with the session's age. Runs on the 500 ms
   * resend tick; purely diagnostic, it never closes the session.
   */
  private checkStalls(now: number): void {
    const age =
      this.connectedAtMs !== undefined ? now - this.connectedAtMs : undefined;

    const diag = this.getSessionDiagnostics(now);

    // Head-of-line: data keeps arriving but a missing packet withholds all of
    // it. Not an ack stall (our side is fine) and not silence (rx is flowing),
    // so neither check above sees it, yet the consumer gets no media.
    const holStalled =
      diag.holBlockedMs !== undefined && diag.holBlockedMs >= BCUDP_HOL_STALL_MS;
    if (holStalled && !this.holStallLogged) {
      this.holStallLogged = true;
      this.discoveryLogger?.warn?.(
        `[BcUdpStream] head-of-line stall: packet ${diag.holMissingPacketId} missing for ${diag.holBlockedMs}ms, ${diag.holBufferedPackets} later packet(s) withheld, lastDataRxAgoMs=${diag.lastDataRxAgoMs ?? "none"} sessionAgeMs=${age}`,
      );
      this.emit("debug", "hol_stall", { ...diag });
    } else if (!holStalled) {
      this.holStallLogged = false;
    }

    const ackStalled =
      diag.oldestUnackedAgeMs !== undefined &&
      diag.oldestUnackedAgeMs >= BCUDP_ACK_STALL_MS;
    if (ackStalled && !this.ackWindowStallLogged) {
      this.ackWindowStallLogged = true;
      this.discoveryLogger?.warn?.(
        `[BcUdpStream] ack window stalled: ${diag.unackedPackets} packet(s) unacked, oldest ${diag.oldestUnackedAgeMs}ms, lastAckRxPacketId=${diag.lastAckRxPacketId ?? "none"} sessionAgeMs=${age}`,
      );
      this.emit("debug", "ack_window_stall", { ...diag });
    } else if (!ackStalled) {
      this.ackWindowStallLogged = false;
    }

    // Silence alone is not a fault: an idle session legitimately receives
    // nothing. It is a stall only while we are waiting for the camera to
    // answer something (unacked packets), which is what the ack check above
    // already reports; here it adds the receive-side evidence to that line.
    const rxSilent =
      ackStalled &&
      diag.lastRxAgoMs !== undefined &&
      diag.lastRxAgoMs >= BCUDP_RX_STALL_MS;
    if (rxSilent && !this.rxSilenceStallLogged) {
      this.rxSilenceStallLogged = true;
      this.discoveryLogger?.warn?.(
        `[BcUdpStream] camera silent while requests are outstanding: nothing received for ${diag.lastRxAgoMs}ms lastDataRxPacketId=${diag.lastDataRxPacketId ?? "none"} lastAckRxPacketId=${diag.lastAckRxPacketId ?? "none"} sessionAgeMs=${age}`,
      );
      this.emit("debug", "rx_silence_stall", { ...diag });
    } else if (!rxSilent) {
      this.rxSilenceStallLogged = false;
    }
  }

  /**
   * Closes the session when nothing at all has been received for
   * `deadPeerTimeoutMs` (default {@link BCUDP_DEAD_PEER_MS}). Unlike the
   * diagnostics in `checkStalls`, this acts: without it the 10 ms ACK and 1 s
   * heartbeat timers keep sending to a camera that is gone or asleep, forever.
   * Emits `error` (only if someone listens, so it never throws) and closes,
   * like a D2C_DISC from the camera.
   */
  private checkDeadPeer(now: number): void {
    if (this.deadPeerClosed || !this.sock) return;
    const timeoutMs = this.opts.deadPeerTimeoutMs ?? BCUDP_DEAD_PEER_MS;
    if (!(timeoutMs > 0)) return;
    const since = this.lastRxAtMs ?? this.connectedAtMs;
    if (since === undefined || now - since < timeoutMs) return;
    this.deadPeerClosed = true;
    const silentMs = now - since;
    const age =
      this.connectedAtMs !== undefined ? now - this.connectedAtMs : undefined;
    this.discoveryLogger?.warn?.(
      `[BcUdpStream] camera silent for ${silentMs}ms (dead peer), closing session sessionAgeMs=${age}`,
    );
    this.emit("debug", "dead_peer_close", { silentMs, sessionAgeMs: age });
    if (this.listenerCount("error") > 0) {
      this.emit(
        "error",
        new Error(
          `BCUDP peer silent for ${silentMs}ms (dead peer${this.sid != null ? ` sid=${this.sid}` : ""}), session closed`,
        ),
      );
    }
    void this.close();
  }

  private resendOutstanding(): void {
    if (!this.sock || !this.remote) return;
    for (const [, entry] of this.sent) {
      this.sock.send(entry.buf, this.remote.port, this.remote.host);
    }
  }

  private handleAckFromCamera(packetId: number, payload: Buffer): void {
    // Camera ACKs what it received from us.
    // Remove <= packetId and those marked 1 in payload (relative to packetId).
    if (packetId !== 0xffffffff) {
      for (const k of this.sent.keys()) {
        if (k <= packetId) {
          this.sent.delete(k);
        }
      }
      for (let i = 0; i < payload.length; i++) {
        const v = payload[i] ?? 0;
        if (v > 0) {
          const pid = (packetId + 1 + i) >>> 0;
          this.sent.delete(pid);
        }
      }
    }
    this.ackLatency.feed();
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      try {
        for (
          ;
          this.pendingDataOffset < this.pendingData.length;
          this.pendingDataOffset++
        ) {
          this.emit("data", this.pendingData[this.pendingDataOffset]!);
        }
      } catch (e) {
        this.emit("error", e instanceof Error ? e : new Error(String(e)));
      } finally {
        // Reset buffer when fully drained.
        if (this.pendingDataOffset >= this.pendingData.length) {
          this.pendingData = [];
          this.pendingDataOffset = 0;
        }
      }
    });
  }

  private trackHeadOfLine(now: number): void {
    const blocked = this.received.size > 0 && !this.received.has(this.packetsWant);
    if (!blocked) {
      this.holSinceMs = undefined;
    } else if (this.holSinceMs === undefined) {
      this.holSinceMs = now;
    }
  }

  private flushReceived(): void {
    // Move contiguous received payloads to a pending queue (fast) and drain later.
    while (this.received.has(this.packetsWant)) {
      const chunk = this.received.get(this.packetsWant)!;
      this.received.delete(this.packetsWant);
      this.packetsWant++;
      this.pendingData.push(chunk);
    }
    if (this.pendingData.length > this.pendingDataOffset) {
      this.scheduleDrain();
    }
  }

  private handlePacket(
    p: ReturnType<typeof decodeBcUdpPacket>,
    rhost: string,
    rport: number,
  ): void {
    // Bind/update remote to whoever talks to us.
    // Important for some battery cameras: discovery happens on one UDP port,
    // but the data/ack stream can come from another port. If we keep sending
    // ACK/heartbeat to the discovery port, the camera may stop streaming.
    const updateRemote = (reason: string) => {
      if (
        !this.remote ||
        this.remote.host !== rhost ||
        this.remote.port !== rport
      ) {
        this.remote = { host: rhost, port: rport };
        this.emit("debug", "remote_update", {
          reason,
          host: rhost,
          port: rport,
        });
      }
    };

    if (!this.remote) updateRemote("first_packet");
    this.lastRxAtMs = Date.now();

    if (p.kind === "ack") {
      if (this.clientId != null && p.connectionId === this.clientId) {
        updateRemote("ack");
        this.lastAckRxAtMs = Date.now();
        this.lastAckRxPacketId = p.packetId;
        this.handleAckFromCamera(p.packetId, p.payload);
      }
      return;
    }

    if (p.kind === "data") {
      if (this.clientId != null && p.connectionId === this.clientId) {
        updateRemote("data");
        this.lastDataRxAtMs = Date.now();
        this.lastDataRxPacketId = p.packetId;
        // this.ackLatency.feed(); // Removed: latency is calculated from ACKs
        if (p.packetId >= this.packetsWant) {
          this.received.set(p.packetId, p.payload);
          this.flushReceived();
          this.trackHeadOfLine(Date.now());
          this.updateAckPacket();
          if (this.packetsWant % 100 === 0) {
            this.emit("debug", "udp_progress", {
              packetsWant: this.packetsWant,
            });
          }
        }
      }
      return;
    }

    // discovery packets after connect (HB, disconnect, etc.) -> ignored for now.
    if (p.kind === "discovery") {
      this.emit("debug", "discovery_rx_connected", { tid: p.tid, xml: p.xml });

      // Some cameras send heartbeat probes (D2C_HB). Reply with a heartbeat.
      const hb = parseD2cHb(p.xml);
      if (
        hb &&
        this.clientId != null &&
        this.cameraId != null &&
        hb.cid === this.clientId &&
        hb.did === this.cameraId
      ) {
        this.emit("debug", "discovery_hb_rx_connected", {
          ...hb,
          rhost,
          rport,
        });
        try {
          updateRemote("d2c_hb");
          this.sendHeartbeat();
        } catch (e) {
          this.emit("debug", "discovery_hb_reply_error", e);
        }
        return;
      }

      // Some cameras send D2C_T late (after we've already started using the stream).
      // If we don't reply with C2D_A, the camera may terminate the session (D2C_DISC)
      // after a short time (often ~5-10s).
      const dt = parseD2cT(p.xml);
      if (
        dt &&
        this.clientId != null &&
        this.cameraId != null &&
        dt.cid === this.clientId &&
        dt.did === this.cameraId
      ) {
        try {
          updateRemote("d2c_t");
          this.sid = dt.sid;
          this.emit("debug", "discovery_t_rx_connected", {
            sid: dt.sid,
            cid: dt.cid,
            did: dt.did,
            rhost,
            rport,
          });
          const now = Date.now();
          const throttleMs = 750;
          if (
            this.lastAcceptAtMs == null ||
            now - this.lastAcceptAtMs >= throttleMs
          ) {
            const aXml = buildC2dA({
              sid: dt.sid,
              conn: dt.conn ?? "local",
              cid: dt.cid,
              did: dt.did,
              mtu: this.mtu,
            });
            const aPkt = encodeDiscoveryPacket(p.tid, aXml);
            this.sock?.send(aPkt, rport, rhost);
            this.acceptSent = true;
            this.lastAcceptAtMs = now;
            this.emit("debug", "discovery_a_send_connected", {
              sid: dt.sid,
              cid: dt.cid,
              did: dt.did,
              rhost,
              rport,
            });
          } else {
            this.emit("debug", "discovery_a_skip_throttle", {
              sinceMs: now - this.lastAcceptAtMs,
              throttleMs,
              sid: dt.sid,
              cid: dt.cid,
              did: dt.did,
              rhost,
              rport,
            });
          }
        } catch (e) {
          this.emit("debug", "discovery_a_send_connected_error", e);
        }
        return;
      }

      const cfm = parseD2cCfm(p.xml);
      if (cfm && this.clientId != null && this.cameraId != null) {
        // Some firmwares send this without us explicitly expecting it. Keep sid for completeness.
        if (cfm.cid === this.clientId && cfm.did === this.cameraId) {
          this.sid = cfm.sid;
          this.emit("debug", "discovery_cfm_rx_connected", cfm);
          return;
        }
      }

      const disc = parseD2cDisc(p.xml);
      if (
        disc &&
        this.clientId != null &&
        this.cameraId != null &&
        disc.cid === this.clientId &&
        disc.did === this.cameraId
      ) {
        this.emit("debug", "discovery_disc_rx_connected", {
          ...disc,
          rhost,
          rport,
        });
        // Camera terminated the session.
        this.discFromCameraAtMs = Date.now();
        this.emit(
          "error",
          new Error(
            `BCUDP disconnected by camera (D2C_DISC${this.sid != null ? ` sid=${this.sid}` : ""})`,
          ),
        );
        void this.close();
        return;
      }
    }
    return;
  }

  write(buf: Buffer): void {
    if (!this.sock || !this.remote || this.cameraId == null)
      throw new Error("BCUDP stream is not connected");
    const maxPayload = this.mtu - BCUDP_DATA_HEADER_SIZE;
    for (let off = 0; off < buf.length; off += maxPayload) {
      const payload = buf.subarray(off, Math.min(buf.length, off + maxPayload));
      const packetId = this.sendPacketId >>> 0;
      this.sendPacketId = (this.sendPacketId + 1) >>> 0;
      const pkt = encodeDataPacket({
        connectionId: this.cameraId,
        packetId,
        payload: Buffer.from(payload),
      });
      this.sent.set(packetId, { packetId, buf: pkt, ts: Date.now() });
      this.sock.send(pkt, this.remote.port, this.remote.host);
    }
  }

  async close(): Promise<void> {
    if (this.ackTimer) clearInterval(this.ackTimer);
    if (this.resendTimer) clearInterval(this.resendTimer);
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.ackTimer = undefined;
    this.resendTimer = undefined;
    this.hbTimer = undefined;

    // Cancel any discovery-phase timers still running.
    for (const t of this.discoveryTimers) {
      clearInterval(t);
    }
    this.discoveryTimers = [];

    const s = this.sock;
    this.sock = undefined;
    if (!s) return;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
}
