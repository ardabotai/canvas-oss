export const CAST_NAMESPACE = "urn:x-cast:ai.ardabot.nova";
export const CAST_SENDER_URL =
  "https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1";
export const CAST_RECEIVER_URL =
  "https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js";

export function desktopChrome(
  nav: Pick<
    Navigator,
    "userAgent" | "vendor" | "platform" | "maxTouchPoints"
  > & {
    userAgentData?: { brands: { brand: string }[]; mobile: boolean };
    brave?: unknown;
  },
) {
  if (
    !/Chrome\//.test(nav.userAgent) ||
    nav.brave ||
    /Android|iPhone|iPad|iPod|Mobile|Edg|OPR|SamsungBrowser|CriOS/.test(
      nav.userAgent,
    )
  )
    return false;
  if (nav.platform === "MacIntel" && nav.maxTouchPoints > 1) return false;
  if (nav.userAgentData)
    return (
      !nav.userAgentData.mobile &&
      nav.userAgentData.brands.some((b) => b.brand === "Google Chrome")
    );
  return nav.vendor === "Google Inc." && /Chrome\//.test(nav.userAgent);
}
export type Pairing = { link: string; expiresAt: number };
export type TVState = { type: "state"; pair: Pairing | null; status: string };
export function readTVState(value: unknown, origin: string): TVState | null {
  if (!value || typeof value !== "object") return null;
  const v = value as TVState;
  if (
    v.type !== "state" ||
    !["Connecting", "Connected", "Disconnected"].includes(v.status)
  )
    return null;
  if (v.pair !== null) {
    if (
      !v.pair ||
      typeof v.pair.link !== "string" ||
      v.pair.link.length > 512 ||
      !Number.isFinite(v.pair.expiresAt)
    )
      return null;
    try {
      const u = new URL(v.pair.link);
      if (
        u.origin !== origin ||
        u.pathname !== "/agent" ||
        u.search ||
        !/^#[A-Za-z0-9_-]{32,64}$/.test(u.hash)
      )
        return null;
    } catch {
      return null;
    }
  }
  return { type: "state", pair: v.pair, status: v.status };
}
export type CastMessage = {
  type?: string;
  requestID?: string;
  ticket?: string;
};
/** CAF JSON namespaces parse objects; STRING namespaces and some Ultra builds deliver text. */
export function decodeCastMessage(data: unknown): CastMessage | null {
  let value = data;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  return value as CastMessage;
}
export type CastSenderRef = { id?: string } | string | undefined;
export function castSenderId(sender: CastSenderRef): string | undefined {
  if (!sender) return undefined;
  if (typeof sender === "string") return sender;
  return typeof sender.id === "string" && sender.id ? sender.id : undefined;
}
export function listedCastSender(
  senders: CastSenderRef[] | undefined,
  id: string | undefined,
): boolean {
  if (!id || !senders) return false;
  return senders.some((sender) => castSenderId(sender) === id);
}
export type OwnerPairSession = {
  claimed?: boolean;
  origin?: string;
  code?: string;
  expiresAt?: number;
};
/** Pairing link is issued by POST/PATCH /control/owner. Claim still needs a live owner socket. */
export function pairingFromOwnerSession(
  connection: OwnerPairSession | null | undefined,
): Pairing | null {
  if (!connection || connection.claimed) return null;
  if (
    typeof connection.origin !== "string" ||
    typeof connection.code !== "string" ||
    !connection.code ||
    !Number.isFinite(connection.expiresAt)
  )
    return null;
  return {
    link: `${connection.origin}/agent#${connection.code}`,
    expiresAt: connection.expiresAt as number,
  };
}
/**
 * Session claim returns error("offline") while the owner WebSocket is down.
 * Construct the pairing from owner HTTP, but publish it only after `ready`.
 */
export function publishedOwnerPairing(
  pairing: Pairing | null,
  ownerSocketReady: boolean,
): Pairing | null {
  return ownerSocketReady ? pairing : null;
}
/**
 * Pairing links and launch tickets must not fan out to listed peers.
 * `{type:"authorize",requestID}` is a request, not a redeemable secret.
 */
export function castMessageHasCredentials(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const value = message as {
    pair?: unknown;
    ticket?: unknown;
  };
  if (typeof value.ticket === "string" && value.ticket) return true;
  if (value.pair && typeof value.pair === "object") {
    const link = (value.pair as { link?: unknown }).link;
    if (typeof link === "string" && link) return true;
  }
  return false;
}
/** CAF sendCustomMessage(undefined) becomes this CAST-v2 destination. */
export const CAST_BROADCAST_SENDER = "*:*";
/**
 * Hello must ask for a ticket before publishing Connecting. Ultra often
 * delivers the in-listener reply and drops later async sends.
 */
export function castHelloMessages(
  authorizeRequestID: string | undefined,
  state: TVState,
): unknown[] {
  const messages: unknown[] = [];
  if (authorizeRequestID)
    messages.push({ type: "authorize", requestID: authorizeRequestID });
  messages.push(state);
  return messages;
}
export type CastSendContext = Pick<
  ReceiverContext,
  "getSenders" | "sendCustomMessage"
> & {
  /**
   * CAST-v2 unicast that skips CAF getSenders() validation. Used when
   * sendCustomMessage(id) throws for an unlisted CLI; never a broadcast.
   */
  sendUnicast?(
    namespace: string,
    senderId: string,
    message: unknown,
  ): void;
};
function sendCastTarget(
  context: CastSendContext,
  namespace: string,
  target: string,
  message: unknown,
): boolean {
  try {
    context.sendCustomMessage(namespace, target, message);
    return true;
  } catch {
    if (target !== CAST_BROADCAST_SENDER && context.sendUnicast) {
      try {
        context.sendUnicast(namespace, target, message);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}
/**
 * Deliver a custom-namespace message to the launching sender.
 * CAF sendCustomMessage(undefined) broadcasts as "*:*". Chromecast Ultra's
 * getSenders() often omits a raw CAST-v2 CLI (`sender-0`). Real CAF still
 * unicasts to that destination_id — that is the private pair/ticket path.
 * Some fixtures throw on unlisted IDs; then sendUnicast is the private
 * fallback. Connecting/authorize may also use "*:*" when the sender is
 * unlisted. Pair/tickets never use "*:*", including empty getSenders().
 */
export function deliverCastMessage(
  context: CastSendContext | null,
  namespace: string,
  senderId: string | undefined,
  message: unknown,
): boolean {
  if (!context) return false;
  const senders = context.getSenders?.() ?? [];
  const listed = listedCastSender(senders, senderId);
  const credential = castMessageHasCredentials(message);
  const targets: string[] = [];
  if (senderId && senderId !== CAST_BROADCAST_SENDER) targets.push(senderId);
  if (!listed && !credential) targets.push(CAST_BROADCAST_SENDER);
  let sent = false;
  for (const target of targets) {
    if (sendCastTarget(context, namespace, target, message)) sent = true;
  }
  return sent;
}
const CAST_TICKET = /^[A-Za-z0-9_-]{43}$/;
const CAST_REQUEST_ID = /^[0-9a-f-]{36}$/i;
/**
 * Consume the boot authorize request ID once. Later handshakes mint a
 * fresh UUID and must not write it back onto the shared boot slot —
 * later hellos would otherwise reuse a spent ID.
 */
export function takeCastAuthorizeRequestID(
  store: { authorizeRequestID?: string } | undefined,
  mint: () => string = () => crypto.randomUUID(),
): string {
  const boot = store?.authorizeRequestID;
  if (store && boot && CAST_REQUEST_ID.test(boot)) {
    store.authorizeRequestID = undefined;
    return boot;
  }
  return mint();
}
/**
 * Attach a rejection handler now. The returned promise still rejects
 * for a later await (Canvas starts authorize before nextPaint).
 */
export function watchCastAuthorize<T>(ticket: Promise<T>): Promise<T> {
  void ticket.catch(() => {});
  return ticket;
}
/**
 * Ticket handshake that can start on hello (even before React/Canvas).
 * A fulfilled ticket stays until consume() or an unfulfilled cancel, so
 * pre-hydration `authorized` is reused by authorizeOwner once.
 */
export function createCastAuthorizeSession(options: {
  sendAuthorize: (requestID: string) => void;
  requestID?: () => string;
  timeoutMs?: number;
}) {
  let slot: {
    id: string;
    promise: Promise<string>;
    resolve: (ticket: string) => void;
    reject: (error: Error) => void;
    ticket?: string;
    consumed?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    retry?: ReturnType<typeof setInterval>;
  } | null = null;
  const stopWait = () => {
    if (!slot) return;
    if (slot.timer) clearTimeout(slot.timer);
    if (slot.retry) clearInterval(slot.retry);
    slot.timer = undefined;
    slot.retry = undefined;
  };
  const fail = (message = "Keep Canvas open on your computer to connect this TV.") => {
    if (!slot || slot.ticket) return;
    const current = slot;
    stopWait();
    slot = null;
    current.reject(Error(message));
  };
  const ensure = (): string => {
    if (slot?.consumed) slot = null;
    if (slot) return slot.id;
    const generated = options.requestID?.() || crypto.randomUUID();
    const id = CAST_REQUEST_ID.test(generated) ? generated : crypto.randomUUID();
    let resolve!: (ticket: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void promise.catch(() => {});
    const send = () => options.sendAuthorize(id);
    slot = {
      id,
      promise,
      resolve,
      reject,
      timer: setTimeout(() => fail(), options.timeoutMs ?? 125000),
      retry: setInterval(send, 2000),
    };
    send();
    return id;
  };
  const take = (ticket: string): Promise<string> => {
    if (slot) slot.consumed = true;
    return Promise.resolve(ticket);
  };
  return {
    id: () => slot?.id,
    ticket: () => slot?.ticket,
    ensure,
    request(signal?: AbortSignal): Promise<string> {
      if (slot?.consumed) slot = null;
      if (slot?.ticket) return take(slot.ticket);
      const id = ensure();
      if (signal) {
        signal.throwIfAborted();
        const abort = () => fail();
        signal.addEventListener("abort", abort, { once: true });
        const cleanup = () => signal.removeEventListener("abort", abort);
        void slot!.promise.then(cleanup, cleanup);
      }
      return slot!.promise.then((ticket) => {
        if (slot?.id === id && !slot.consumed) slot.consumed = true;
        return ticket;
      });
    },
    accept(requestID: string, ticket: string): boolean {
      if (!slot || slot.id !== requestID || !CAST_TICKET.test(ticket))
        return false;
      if (slot.ticket) return true;
      slot.ticket = ticket;
      stopWait();
      slot.resolve(ticket);
      return true;
    },
    consume(): string | undefined {
      if (!slot?.ticket) return undefined;
      slot.consumed = true;
      return slot.ticket;
    },
    cancel() {
      fail();
    },
  };
}
export type CastSession = {
  getCastDevice(): { friendlyName: string };
  sendMessage(namespace: string, message: unknown): Promise<void>;
  addMessageListener(
    namespace: string,
    listener: (namespace: string, data: string) => void,
  ): void;
  removeMessageListener(
    namespace: string,
    listener: (namespace: string, data: string) => void,
  ): void;
};
export type CastContext = {
  setOptions(options: Record<string, unknown>): void;
  getCastState(): string;
  getCurrentSession(): CastSession | null;
  requestSession(): Promise<void>;
  endCurrentSession(stop: boolean): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};
export type ReceiverContext = {
  start(options: Record<string, unknown>): void | Promise<void>;
  stop(): void;
  getSenders(): CastSenderRef[];
  addEventListener?(
    type: string,
    listener: (event?: { senderId?: string }) => void,
  ): void;
  sendCustomMessage(
    namespace: string,
    senderID: string | undefined,
    message: unknown,
  ): void;
  sendUnicast?(
    namespace: string,
    senderId: string,
    message: unknown,
  ): void;
  addCustomMessageListener(
    namespace: string,
    listener: (event: { senderId: string; data: unknown }) => void,
  ): void;
  removeCustomMessageListener(
    namespace: string,
    listener: (event: { senderId: string; data: unknown }) => void,
  ): void;
};
declare global {
  interface Window {
    __onGCastApiAvailable?: (available: boolean) => void;
    cast?: {
      framework: {
        CastContext: { getInstance(): CastContext };
        CastReceiverContext: { getInstance(): ReceiverContext };
        CastContextEventType: {
          CAST_STATE_CHANGED: string;
          SESSION_STATE_CHANGED: string;
        };
        system?: {
          EventType?: { READY: string; SENDER_CONNECTED: string };
          MessageType?: { JSON: string; STRING: string };
        };
      };
    };
    chrome?: { cast?: { AutoJoinPolicy: { TAB_AND_ORIGIN_SCOPED: string } } };
    __novaCast?: {
      context: ReceiverContext;
      namespace: string;
      queue: { senderId: string; data: unknown }[];
      handler: ((event: { senderId: string; data: unknown }) => void) | null;
      startError?: string;
      senderId?: string;
      authorizeRequestID?: string;
      seenSenders?: Record<string, boolean>;
      ready?: boolean;
    };
  }
}
