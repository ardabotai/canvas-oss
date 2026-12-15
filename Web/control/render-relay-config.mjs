// @ts-check
// Limits for the /render-socket relay. Every value is injectable so tests and
// deployments can tune them without editing the relay itself.

/**
 * @typedef {object} RelayLimits
 * @property {number} maxClients          Concurrent sockets accepted by one relay instance.
 * @property {number} maxPayloadBytes     Largest single WebSocket frame accepted.
 * @property {number} maxHelloBytes       Largest first (role) message accepted.
 * @property {number} maxPinBytes         Largest approval (PIN) message accepted.
 * @property {number} helloTimeoutMs      Time a socket has to identify its role.
 * @property {number} inviteTtlMs         Time an invite may wait for host + approval.
 * @property {number} heartbeatIntervalMs Ping interval; a missed pong terminates the socket.
 * @property {number} rateWindowMs        Length of the per-socket rate window.
 * @property {number} rateWindowBytes     Bytes a socket may send per rate window.
 * @property {number} rateWindowMessages  Messages a socket may send per rate window.
 * @property {number} maxBufferedBytes    Peer backlog above which the pair is terminated.
 */

const MiB = 1024 * 1024;

/** @type {Readonly<RelayLimits>} */
export const DEFAULT_RELAY_LIMITS = Object.freeze({
  maxClients: 64,
  maxPayloadBytes: 3 * MiB,
  maxHelloBytes: 512,
  maxPinBytes: 128,
  helloTimeoutMs: 8000,
  inviteTtlMs: 120000,
  heartbeatIntervalMs: 12000,
  rateWindowMs: 1000,
  rateWindowBytes: 6 * MiB,
  rateWindowMessages: 180,
  maxBufferedBytes: 3 * MiB,
});

/**
 * Merge overrides onto the defaults and reject anything that is not a positive
 * safe integer, so a typo fails at startup instead of silently disabling a limit.
 * @param {Partial<RelayLimits>} [overrides]
 * @returns {Readonly<RelayLimits>}
 */
export function resolveRelayLimits(overrides = {}) {
  /** @type {Record<string, unknown>} */
  const merged = { ...DEFAULT_RELAY_LIMITS };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in DEFAULT_RELAY_LIMITS))
      throw new TypeError(`Unknown render relay limit: ${key}`);
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || /** @type {number} */ (value) <= 0)
      throw new RangeError(
        `Render relay limit ${key} must be a positive integer.`,
      );
    merged[key] = value;
  }
  const limits = /** @type {RelayLimits} */ (merged);
  if (limits.maxHelloBytes > limits.maxPayloadBytes)
    throw new RangeError("maxHelloBytes must not exceed maxPayloadBytes.");
  return Object.freeze(limits);
}
