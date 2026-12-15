// @ts-check
// One disposable computer per screen. The owner token never crosses to the
// computer. Only relay after both browsers approve the handoff.
//
// Protocol (per pair):
//   screen -> {role:"screen", owner}      relay -> screen {type:"invite", key}
//   host   -> {role:"host", key}          relay -> host {type:"verify", pin}
//                                         relay -> screen {type:"confirm"}
//   screen -> {pin}                       relay -> both {type:"approved"}
//   then typed JSON both ways (see *_MESSAGE_TYPES) and binary video host -> screen.
// Any protocol violation, limit breach, revoked owner or congested peer
// terminates both ends of the pair; clients recover by requesting a new link.
import { randomBytes, randomInt } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { ConnectionClient } from "./connection-client.ts";
import { resolveRelayLimits } from "./render-relay-config.mjs";

/** @typedef {import("./render-relay-config.mjs").RelayLimits} RelayLimits */
/** @typedef {"screen" | "host"} Role */
/**
 * @typedef {object} OwnerVerifier
 * @property {(owner: string) => Promise<{ ok: boolean }>} resumeOwner
 */
/**
 * @typedef {object} Pair
 * @property {string} owner
 * @property {string} key
 * @property {WebSocket} screen
 * @property {WebSocket} [host]
 * @property {string} [pin]
 * @property {boolean} [approved]
 * @property {boolean} [ended]
 * @property {ReturnType<typeof setTimeout>} deadline
 */

/** Control messages a rendering host may send to its screen. */
export const HOST_MESSAGE_TYPES = Object.freeze(
  new Set([
    "paint",
    "error",
    "save",
    "result",
    "media",
    "offer",
    "codec",
    "ready",
    "diagnostic",
  ]),
);
/** Control messages a screen may send to its rendering host. */
export const SCREEN_MESSAGE_TYPES = Object.freeze(
  new Set(["render", "script", "saved", "answer", "fallback", "click"]),
);

/**
 * Whether a post-approval message may be forwarded in this direction. Only the
 * host sends binary (video); JSON must carry a type allowed for the sender.
 * @param {Role} role
 * @param {boolean} binary
 * @param {import("ws").RawData} data
 */
export function isPermittedMessage(role, binary, data) {
  if (binary) return role === "host";
  const message = parseJSON(data);
  const allowed = role === "host" ? HOST_MESSAGE_TYPES : SCREEN_MESSAGE_TYPES;
  return typeof message?.type === "string" && allowed.has(message.type);
}

/**
 * Fixed-window byte and message budget for one socket.
 * @param {Pick<RelayLimits, "rateWindowMs" | "rateWindowBytes" | "rateWindowMessages">} limits
 * @param {() => number} [now]
 */
export function createRateWindow(limits, now = Date.now) {
  let start = now(),
    bytes = 0,
    messages = 0;
  return {
    /** @param {number} size @returns {boolean} false once either budget is exceeded */
    admit(size) {
      if (now() - start >= limits.rateWindowMs) {
        start = now();
        bytes = 0;
        messages = 0;
      }
      bytes += size;
      messages += 1;
      return (
        bytes <= limits.rateWindowBytes && messages <= limits.rateWindowMessages
      );
    },
  };
}

/**
 * Terminate a congested pair instead of buffering unbounded video or dropping
 * WebM chunks (a dropped chunk corrupts the stream for the rest of the session).
 * @param {{ readyState: number, bufferedAmount: number } | undefined} target
 * @param {number} maxBufferedBytes
 */
export function canForward(target, maxBufferedBytes) {
  return (
    !!target &&
    target.readyState === WebSocket.OPEN &&
    target.bufferedAmount <= maxBufferedBytes
  );
}

/** Owner exclusivity and single-use invite keys for one relay instance. */
export class PairRegistry {
  /** @type {Map<string, Pair>} */
  #invites = new Map();
  /** @type {Set<string>} */
  #owners = new Set();

  /** @param {string} owner */
  hasOwner(owner) {
    return this.#owners.has(owner);
  }
  /**
   * @param {string} owner
   * @param {WebSocket} screen
   * @param {ReturnType<typeof setTimeout>} deadline
   * @returns {Pair}
   */
  open(owner, screen, deadline) {
    if (this.#owners.has(owner)) throw new Error("Owner already paired.");
    const pair = {
      owner,
      key: randomBytes(32).toString("base64url"),
      screen,
      deadline,
    };
    this.#owners.add(owner);
    this.#invites.set(pair.key, pair);
    return pair;
  }
  /** Redeem an invite once. @param {unknown} key */
  redeem(key) {
    if (typeof key !== "string") return undefined;
    const pair = this.#invites.get(key);
    this.#invites.delete(key);
    return pair;
  }
  /** @param {Pair} pair */
  release(pair) {
    this.#invites.delete(pair.key);
    this.#owners.delete(pair.owner);
  }
  get size() {
    return this.#owners.size;
  }
}

/** @param {import("ws").RawData} data */
function parseJSON(data) {
  try {
    const value = JSON.parse(String(data));
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {string} origin Only upgrades from this exact Origin are accepted.
 * @param {object} [options]
 * @param {OwnerVerifier} [options.service] Verifies (and re-verifies) owner tokens.
 * @param {Partial<RelayLimits>} [options.limits] Overrides for DEFAULT_RELAY_LIMITS.
 * @param {() => number} [options.now] Clock used for rate windows.
 * @returns {(req: import("node:http").IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void}
 */
export function renderRelay(origin, options = {}) {
  const service = options.service ?? new ConnectionClient();
  const limits = resolveRelayLimits(options.limits);
  const now = options.now ?? Date.now;
  const sockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: limits.maxPayloadBytes,
  });
  const registry = new PairRegistry();

  sockets.on("connection", (ws) => {
    /** @type {Pair | undefined} */
    let pair;
    /** @type {Role | undefined} */
    let role;
    let started = false,
      alive = true,
      validating = false;
    const end = () => ws.terminate();
    const rate = createRateWindow(limits, now);
    const helloTimer = setTimeout(end, limits.helloTimeoutMs);
    // Missed pongs end dead sockets; the screen also re-validates its owner so
    // a revoked pairing stops streaming within one heartbeat.
    const heartbeat = setInterval(async () => {
      if (!alive || validating) return end();
      alive = false;
      ws.ping();
      if (role !== "screen" || !pair) return;
      validating = true;
      try {
        if (!(await service.resumeOwner(pair.owner)).ok) end();
      } catch {
        end();
      } finally {
        validating = false;
      }
    }, limits.heartbeatIntervalMs);
    ws.on("pong", () => {
      alive = true;
    });
    ws.on("error", end);
    ws.once("close", () => {
      clearTimeout(helloTimer);
      clearInterval(heartbeat);
      if (!pair || pair.ended) return;
      pair.ended = true;
      clearTimeout(pair.deadline);
      registry.release(pair);
      for (const client of [pair.screen, pair.host])
        if (client && client !== ws) client.terminate();
    });

    /** @param {import("ws").RawData} data @param {boolean} binary */
    async function hello(data, binary) {
      if (binary || byteLength(data) > limits.maxHelloBytes) return end();
      const message = parseJSON(data);
      if (message?.role === "screen" && typeof message.owner === "string") {
        const owner = message.owner;
        if (registry.hasOwner(owner)) return end();
        const verified = await service.resumeOwner(owner);
        // Re-check after the await: the socket may have closed, or another
        // screen may have claimed the same owner meanwhile.
        if (
          !verified.ok ||
          ws.readyState !== WebSocket.OPEN ||
          registry.hasOwner(owner)
        )
          return end();
        role = "screen";
        pair = registry.open(owner, ws, setTimeout(end, limits.inviteTtlMs));
        ws.send(JSON.stringify({ type: "invite", key: pair.key }));
      } else if (message?.role === "host") {
        const invited = registry.redeem(message.key);
        if (!invited || invited.ended) return end();
        role = "host";
        pair = invited;
        pair.host = ws;
        pair.pin = String(randomInt(100000, 1000000));
        ws.send(JSON.stringify({ type: "verify", pin: pair.pin }));
        pair.screen.send(JSON.stringify({ type: "confirm" }));
      } else return end();
      clearTimeout(helloTimer);
    }

    /** @param {Pair} pair @param {import("ws").RawData} data @param {boolean} binary */
    function approve(pair, data, binary) {
      if (
        role !== "screen" ||
        binary ||
        byteLength(data) > limits.maxPinBytes ||
        parseJSON(data)?.pin !== pair.pin
      )
        return end();
      pair.approved = true;
      clearTimeout(pair.deadline);
      pair.host?.send('{"type":"approved"}');
      pair.screen.send('{"type":"approved"}');
    }

    ws.on("message", async (data, binary) => {
      try {
        if (!rate.admit(byteLength(data))) return end();
        if (!started) {
          started = true;
          return await hello(data, binary);
        }
        if (!pair?.host || !role) return end();
        if (!pair.approved) return approve(pair, data, binary);
        if (!isPermittedMessage(role, binary, data)) return end();
        const target = role === "host" ? pair.screen : pair.host;
        if (!canForward(target, limits.maxBufferedBytes)) return end();
        target.send(data, { binary });
      } catch {
        end();
      }
    });
  });

  return (req, socket, head) => {
    if (
      req.headers.origin !== origin ||
      sockets.clients.size >= limits.maxClients
    )
      return socket.destroy();
    sockets.handleUpgrade(req, socket, head, (ws) =>
      sockets.emit("connection", ws),
    );
  };
}

/** @param {import("ws").RawData} data */
function byteLength(data) {
  if (Array.isArray(data))
    return data.reduce((total, part) => total + part.length, 0);
  return data instanceof ArrayBuffer ? data.byteLength : data.length;
}
