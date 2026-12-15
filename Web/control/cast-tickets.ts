import { createHash, randomBytes } from "node:crypto";
import { codedError, type Clock } from "./contracts.ts";

export interface CastTickets {
  /** Issues a one-time launch ticket. Throws `capacity` when full. */
  issue(): string;
  /** Redeems a ticket exactly once; false for unknown, expired or malformed. */
  consume(ticket: unknown): boolean;
}

export interface CastTicketOptions {
  now?: Clock;
  ttl?: number;
  capacity?: number;
}

const TICKET = /^[A-Za-z0-9_-]{43}$/;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

// Launch admission only, not canvas authorization. One replica, bounded memory;
// restarting loses unused tickets. Elixir still owns all canvas credentials.
export function castTickets({
  now = Date.now,
  ttl = 120000,
  capacity = 256,
}: CastTicketOptions = {}): CastTickets {
  // Keyed by ticket hash; value is the absolute expiry.
  const tickets = new Map<string, number>();
  const prune = () => {
    const current = now();
    for (const [key, expires] of tickets)
      if (expires <= current) tickets.delete(key);
  };
  return {
    issue() {
      prune();
      if (tickets.size >= capacity)
        throw codedError("capacity", "Cast launch capacity reached.");
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(hash(ticket), now() + ttl);
      return ticket;
    },
    consume(ticket) {
      prune();
      if (typeof ticket !== "string" || !TICKET.test(ticket)) return false;
      // Synchronous deletion makes simultaneous redemptions single-use.
      return tickets.delete(hash(ticket));
    },
  };
}
