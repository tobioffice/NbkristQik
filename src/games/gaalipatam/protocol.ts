import type { Point } from "./geometry.js";

/**
 * The duel's wire language.
 *
 * One JSON frame per message. A client says `hello` first and only then may
 * queue, host or join; once matched it sends nothing but `input`, and the cut
 * and the winner are the server's alone. The sky is a fixed world in CSS
 * pixels, so a client scales its canvas to it and both players see the same
 * geometry.
 */

/**
 * The world the wire speaks in, in CSS pixels.
 *
 * The server simulates the duel in this sky and snapshots positions in it; a
 * client scales it to whatever canvas it has, so two phones of different sizes
 * still play the same duel.
 */
export const DUEL_WORLD = Object.freeze({ width: 480, height: 800 });

/** The largest frame a socket accepts, in bytes. */
export const MAX_FRAME_BYTES = 4_096;

/** Close code for a socket that never proves who it is, or sends a bad hello. */
export const CLOSE_UNAUTHENTICATED = 4_001;

/** Close code for a frame that is not JSON text. */
export const CLOSE_UNSUPPORTED = 1_003;

/**
 * Close code for a connection past the account's concurrent-socket cap.
 *
 * The client shows a plain "open in another tab" note rather than retrying: the
 * account already has its allowed sockets open.
 */
export const CLOSE_TOO_MANY_CONNECTIONS = 4_002;

/**
 * Close code for an authenticated socket that sat idle (no queue, room or
 * match) for the server's idle window. It frees the account's connection slot
 * without ever having played.
 */
export const CLOSE_IDLE_TIMEOUT = 4_003;

/** One player's side of a snapshot: where their string runs, and its strain. */
export interface DuelSideSnapshot {
  /** The player's anchor on the terrace. */
  anchor: Point;
  /** The player's kite. */
  kite: Point;
  /** The strain this player's saw has built on the other line, 0 to 1. */
  strain: number;
}

/** The other player in a match. */
export interface DuelOpponent {
  id: number;
  /** Their saved display name, or their roll when no display name is saved. */
  name: string;
}

/** Open a socket: prove the caller, then the server answers `ready`. */
export interface HelloFrame {
  t: "hello";
  /** Signed Telegram initData, the production identity. */
  initData?: string;
  /** The unsigned dev identity, accepted only when `allowDevIdentity()`. */
  userId?: number;
}

/** Ask to be matched with the next waiting player. */
export interface QueueFrame {
  t: "queue";
}

/** Leave the queue, or close the challenge room being hosted. */
export interface CancelFrame {
  t: "cancel";
}

/** Wait in a room a friend can join by code. */
export interface HostFrame {
  t: "host";
  code: string;
}

/** Join a friend's room by code. */
export interface JoinFrame {
  t: "join";
  code: string;
}

/** Aim this player's kite; the server clamps the point to the sky. */
export interface InputFrame {
  t: "input";
  x: number;
  y: number;
}

/** Everything a client may send. */
export type ClientFrame =
  HelloFrame | QueueFrame | CancelFrame | HostFrame | JoinFrame | InputFrame;

/** The socket is authenticated and idle. */
export interface ReadyFrame {
  t: "ready";
}

/** The caller is in the queue; a match or the wait's fallback follows. */
export interface QueuedFrame {
  t: "queued";
}

/** The duel opened; both players receive the same id, seed and opponent. */
export interface MatchedFrame {
  t: "matched";
  /** The stored duel row, or 0 when the row could not be stored. */
  duelId: number;
  opponent: DuelOpponent;
  /** The weather seed, so both clients can draw the same sky. */
  seed: number;
}

/** The caller hosts a room and the friend has not joined yet. */
export interface WaitingFrame {
  t: "waiting";
  code: string;
  expiresAt: number;
}

/**
 * There is nobody to play with: the queue's wait ran out, or the room's code
 * is unknown, expired or has no connected owner. The client offers the solo
 * evening instead of a dead screen.
 */
export interface NoHostFrame {
  t: "no-host";
  code: string | null;
}

/** One 15 Hz view of the duel, as this player sees it. */
export interface SnapshotFrame {
  t: "snapshot";
  you: DuelSideSnapshot;
  them: DuelSideSnapshot;
}

/** The verdict. `winner` is null when the clock ran out with both lines whole. */
export interface EndFrame {
  t: "end";
  winner: number | null;
  durationMs: number;
}

/** Everything the server may send. */
export type ServerFrame =
  | ReadyFrame
  | QueuedFrame
  | MatchedFrame
  | WaitingFrame
  | NoHostFrame
  | SnapshotFrame
  | EndFrame;
