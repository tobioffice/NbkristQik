import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { allowDevIdentity, CORS_ORIGINS } from "../config/environmentals.js";
import { logger } from "../config/logger.js";
import { createArcadeDuel, finishArcadeDuel } from "../db/arcade.model.js";
import { getRegistration } from "../db/registration.model.js";
import { verifyInitData } from "../services/telegramAuth.js";
import {
  createDuel,
  setDuelTarget,
  stepDuel,
  type DuelPlayer,
  type DuelState,
} from "../games/gaalipatam/duel.js";
import {
  CLOSE_IDLE_TIMEOUT,
  CLOSE_TOO_MANY_CONNECTIONS,
  CLOSE_UNAUTHENTICATED,
  CLOSE_UNSUPPORTED,
  DUEL_WORLD,
  MAX_FRAME_BYTES,
  type DuelSideSnapshot,
  type ServerFrame,
} from "../games/gaalipatam/protocol.js";
import {
  connectChallengeOwner,
  deleteChallengeRoom,
  disconnectChallengeOwner,
  getChallengeRoom,
} from "../games/gaalipatam/rooms.js";
import { TUNING } from "../games/gaalipatam/tuning.js";

/**
 * The live duel's socket adapter: who is connected, the matchmaking queue, the
 * challenge rooms and the duel clock.
 *
 * The simulation itself stays in `duel.ts`: this module only aims each kite
 * from the client's input, steps both skies on one 30 Hz clock and ships a
 * 15 Hz snapshot. A client cannot report a cut or a winner, because the
 * protocol has no frame for either and no frame it does send can create one.
 *
 * A browser cannot attach Telegram's identity header to a WebSocket, so a
 * connection is anonymous until its first frame proves who it is. Identity is
 * never read from the URL: the same-origin path is the only thing in it, and it
 * must be `/api/arcade/live`.
 *
 * One account gets one place. The queue and the challenge rooms are keyed by
 * user id, and a per-account claim (`engaged`) keeps a second socket from
 * opening a second duel, taking a queue place while the account hosts a room,
 * or hosting a room while it waits in the queue.
 *
 * The socket is also bounded: an account may hold only a handful of
 * connections, an authenticated socket that never queues, hosts or matches is
 * closed, and every socket is pinged so a half-open connection is detected and
 * reaches the disconnect grace instead of holding a duel open forever.
 */

/** The same-origin path the socket is mounted on. */
const LIVE_PATH = "/api/arcade/live";

/** How long a socket may stay anonymous before it is closed, in milliseconds. */
const AUTH_TIMEOUT_MS = 5_000;

/** The simulation step: 30 Hz, as the duel's physics is tuned. */
const TICK_MS = 1_000 / 30;

/** Every other tick ships a snapshot, so clients read the state at 15 Hz. */
const SNAPSHOT_EVERY_TICKS = 2;

/** The reason sent with the unauthenticated close. */
const UNAUTHENTICATED_REASON = "Authentication required";

/** How often a socket is pinged, in milliseconds. */
const HEARTBEAT_MS = 3_000;

/** How many unanswered pings a socket gets before it is terminated. */
const MISSED_PONGS = 2;

/** How long an authenticated socket may stay idle before it is closed. */
const IDLE_TIMEOUT_MS = 120_000;

/** The most concurrent sockets one account may hold. */
const MAX_CONNECTIONS_PER_ACCOUNT = 4;

/** The reason sent with the connection-cap close. */
const TOO_MANY_REASON = "Too many live connections";

/** The reason sent with the idle close. */
const IDLE_REASON = "Idle timeout";

/**
 * Timing bounds a test (or an operator) may shorten without changing the
 * behaviour under test. Production uses the constants above.
 */
export interface ArcadeLiveOptions {
  /** Milliseconds between heartbeats. */
  heartbeatMs?: number;
  /** Milliseconds an authenticated socket may stay idle. */
  idleTimeoutMs?: number;
}

/** The resolved timing bounds one attached server uses. */
interface LiveTiming {
  heartbeatMs: number;
  idleTimeoutMs: number;
}

/** The name shown for a player who has not saved a display name or a roll. */
const FALLBACK_NAME = "Opponent";

/** A timer this module schedules; every one is unref'd so it cannot hold the process. */
type Timer = ReturnType<typeof setTimeout>;

/** A player as the duel needs them: the account id, the stored roll and the shown name. */
interface Duelist {
  id: number;
  roll: string;
  name: string;
}

/** What a connection is doing right now. */
type ConnectionMode =
  "new" | "idle" | "queued" | "hosting" | "matching" | "duel";

/** One waiting player: their socket, and the timer that will offer them solo. */
interface QueueEntry {
  conn: LiveConnection;
  timer: Timer;
}

/** One challenge room owner waiting in their room. */
interface HostEntry {
  conn: LiveConnection;
  code: string;
  timer: Timer;
}

/** One live duel: the state, the clock and the two player connections. */
interface DuelMatch {
  /** The stored row, or 0 when the row could not be stored. */
  duelId: number;
  state: DuelState;
  startedAt: number;
  conns: readonly [LiveConnection, LiveConnection];
  tickTimer: Timer | null;
  forfeitTimer: Timer | null;
  lastTickAt: number;
  ticks: number;
  settled: boolean;
}

/** The waiting players, oldest first: a Map keeps its insertion order. */
const queue = new Map<number, QueueEntry>();

/** The owners waiting in a challenge room, one room per player. */
const hosted = new Map<number, HostEntry>();

/** The live matches, so a shutdown can stop their clocks. */
const liveMatches = new Set<DuelMatch>();

/** The open sockets per account, for the concurrent-connection cap. */
const connections = new Map<number, Set<LiveConnection>>();

/**
 * The accounts that are in a duel, or on their way into one.
 *
 * The queue and the challenge rooms are already one entry per account, but a
 * player may hold several sockets (two tabs). This registry is the account's
 * claim on a duel: while it holds anything, every other socket for the same
 * account is refused a queue place, a room and a join, so one account can
 * never end up in two matches with two stored rows.
 */
const engaged = new Map<number, DuelMatch | "matching">();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A timer must never keep the process alive on its own. */
const unref = <T extends Timer>(timer: T): T => {
  timer.unref();
  return timer;
};

const clearQueueEntry = (userId: number, conn: LiveConnection): void => {
  const entry = queue.get(userId);
  if (!entry || entry.conn !== conn) return;
  clearTimeout(entry.timer);
  queue.delete(userId);
};

/**
 * The player behind an id, read from their registration.
 *
 * A duel is scored by account, so a missing registration costs only the stored
 * roll and the shown name: the match still opens, and the row is stored with an
 * empty roll rather than refusing to record the game.
 */
const resolveDuelist = async (userId: number): Promise<Duelist> => {
  try {
    const registration = await getRegistration(String(userId));
    const roll = registration?.roll_no?.trim() ?? "";
    const name = registration?.display_name?.trim() || roll;
    return { id: userId, roll, name };
  } catch (e) {
    logger.debug("[arcade] duel identity lookup failed:", e);
    return { id: userId, roll: "", name: "" };
  }
};

/**
 * Store a duel, answering its id, or 0 when the store is unavailable.
 *
 * The match is in memory and must not be lost to a database hiccup: the duel
 * still runs and ends, it just carries no record.
 */
const storeDuel = async (input: {
  mode: "queue" | "link";
  code: string | null;
  first: Duelist;
  second: Duelist;
  startedAt: number;
}): Promise<number> => {
  try {
    return await createArcadeDuel({
      mode: input.mode,
      code: input.code,
      p1Id: input.first.id,
      p1Roll: input.first.roll,
      p2Id: input.second.id,
      p2Roll: input.second.roll,
      startedAt: new Date(input.startedAt).toISOString(),
    });
  } catch (e) {
    logger.warn(
      "[arcade] duel row not stored:",
      e instanceof Error ? e.message : e,
    );
    return 0;
  }
};

/** One player's side of a snapshot: their anchor, their kite and their saw's strain. */
const sideSnapshot = (player: DuelPlayer): DuelSideSnapshot => ({
  anchor: { x: player.anchor.x, y: player.anchor.y },
  kite: { x: player.sky.kite.x, y: player.sky.kite.y },
  strain: player.rival.strain,
});

/** Ship the current state to both players; each sees itself as `you`. */
const broadcastSnapshot = (match: DuelMatch): void => {
  match.conns.forEach((conn, index) => {
    conn.send({
      t: "snapshot",
      you: sideSnapshot(match.state.players[index]),
      them: sideSnapshot(match.state.players[1 - index]),
    });
  });
};

/**
 * Settle a duel exactly once: stop the clock, store the verdict, then tell the
 * players.
 *
 * The store write is awaited before the `end` frame, so a client that reads its
 * record the moment the verdict lands sees the duel already settled. A void has
 * nobody left to hear it; its frames go nowhere and change nothing.
 */
const settleMatch = async (
  match: DuelMatch,
  status: "done" | "void",
  winnerId: number | null,
  durationMs: number,
): Promise<void> => {
  if (match.settled) return;
  match.settled = true;

  if (match.tickTimer) {
    clearInterval(match.tickTimer);
    match.tickTimer = null;
  }
  if (match.forfeitTimer) {
    clearTimeout(match.forfeitTimer);
    match.forfeitTimer = null;
  }
  liveMatches.delete(match);
  for (const conn of match.conns) {
    if (conn.match === match) conn.match = null;
    if (conn.mode === "duel") conn.setMode("idle");
    const userId = conn.userId;
    if (userId !== null && engaged.get(userId) === match) {
      engaged.delete(userId);
    }
  }

  const duration = Math.max(0, Math.round(durationMs));
  if (match.duelId > 0) {
    try {
      await finishArcadeDuel({
        id: match.duelId,
        winnerId,
        durationMs: duration,
        status,
      });
    } catch (e) {
      logger.warn(
        "[arcade] duel not settled in the store:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  for (const conn of match.conns) {
    conn.send({ t: "end", winner: winnerId, durationMs: duration });
  }
  // The verdict is the socket's last word: closing here releases the account's
  // connection instead of leaving a finished duel's sockets open.
  for (const conn of match.conns) {
    if (conn.open) conn.socket.close(1_000, "Duel ended");
  }
};

/**
 * The grace after a disconnect has run: the player is still gone, so the
 * opponent wins by forfeit. If both are gone the match is void.
 */
const forfeitIfGone = (match: DuelMatch): void => {
  match.forfeitTimer = null;
  if (match.settled) return;

  const survivor = match.conns.find((conn) => conn.open);
  if (survivor && survivor.userId !== null) {
    void settleMatch(
      match,
      "done",
      survivor.userId,
      Date.now() - match.startedAt,
    );
    return;
  }
  void settleMatch(match, "void", null, Date.now() - match.startedAt);
};

/**
 * Start the 5 s grace for a player who just left. Both leaving voids the match
 * at once: there is no one to forfeit to.
 */
const handleDuelistGone = (match: DuelMatch): void => {
  if (match.settled) return;

  if (match.conns.every((conn) => !conn.open)) {
    void settleMatch(match, "void", null, Date.now() - match.startedAt);
    return;
  }
  if (match.forfeitTimer) return;
  match.forfeitTimer = unref(
    setTimeout(() => forfeitIfGone(match), TUNING.disconnectGraceMs),
  );
};

/** One 30 Hz step: advance both skies and, every other tick, ship a snapshot. */
const tickMatch = (match: DuelMatch): void => {
  if (match.settled) return;

  const now = Date.now();
  const dtMs = Math.max(1, now - match.lastTickAt);
  match.lastTickAt = now;
  stepDuel(match.state, dtMs, now);
  match.ticks += 1;

  if (match.state.status === "done") {
    const endedAt = match.state.cutAt ?? match.state.endsAt;
    void settleMatch(
      match,
      "done",
      match.state.winnerId,
      endedAt - match.startedAt,
    );
    return;
  }

  if (match.ticks % SNAPSHOT_EVERY_TICKS === 0) broadcastSnapshot(match);
};

/**
 * Open the duel both connections were paired for, then run it.
 *
 * The identities are resolved and the row stored before the players hear about
 * the match, so `matched.duelId` is the row the verdict will settle. A
 * connection that dies while the row is being stored is released instead of
 * being dropped into a duel it cannot play.
 */
const startMatch = async (
  first: LiveConnection,
  second: LiveConnection,
  mode: "queue" | "link",
  code: string | null,
): Promise<void> => {
  const firstId = first.userId;
  const secondId = second.userId;
  if (firstId === null || secondId === null) return;

  /** Drop the account's claim and tell any still-open socket it is idle again. */
  const releasePair = (): void => {
    for (const [userId, conn] of [
      [firstId, first],
      [secondId, second],
    ] as const) {
      if (engaged.get(userId) === "matching") engaged.delete(userId);
      if (!conn.open) continue;
      conn.setMode("idle");
      conn.send({ t: "ready" });
    }
  };

  if (engaged.has(firstId) || engaged.has(secondId)) {
    releasePair();
    return;
  }

  first.setMode("matching");
  second.setMode("matching");
  engaged.set(firstId, "matching");
  engaged.set(secondId, "matching");

  const [firstDuelist, secondDuelist] = await Promise.all([
    resolveDuelist(firstId),
    resolveDuelist(secondId),
  ]);
  if (!first.open || !second.open) {
    releasePair();
    return;
  }

  const startedAt = Date.now();
  const state = createDuel({
    p1: firstDuelist.id,
    p2: secondDuelist.id,
    width: DUEL_WORLD.width,
    height: DUEL_WORLD.height,
    seed: randomBytes(4).readUInt32BE(0),
    nowMs: startedAt,
  });
  const duelId = await storeDuel({
    mode,
    code,
    first: firstDuelist,
    second: secondDuelist,
    startedAt,
  });

  if (!first.open || !second.open) {
    if (duelId > 0) {
      try {
        await finishArcadeDuel({
          id: duelId,
          winnerId: null,
          durationMs: Date.now() - startedAt,
          status: "void",
        });
      } catch (e) {
        logger.warn(
          "[arcade] aborted duel not voided:",
          e instanceof Error ? e.message : e,
        );
      }
    }
    releasePair();
    return;
  }

  const match: DuelMatch = {
    duelId,
    state,
    startedAt,
    conns: [first, second],
    tickTimer: null,
    forfeitTimer: null,
    lastTickAt: startedAt,
    ticks: 0,
    settled: false,
  };
  first.match = match;
  second.match = match;
  first.setMode("duel");
  second.setMode("duel");
  liveMatches.add(match);
  engaged.set(firstId, match);
  engaged.set(secondId, match);

  first.send({
    t: "matched",
    duelId,
    opponent: {
      id: secondDuelist.id,
      name: secondDuelist.name || FALLBACK_NAME,
    },
    seed: state.seed,
  });
  second.send({
    t: "matched",
    duelId,
    opponent: {
      id: firstDuelist.id,
      name: firstDuelist.name || FALLBACK_NAME,
    },
    seed: state.seed,
  });

  broadcastSnapshot(match);
  match.tickTimer = unref(setInterval(() => tickMatch(match), TICK_MS));
};

/** The oldest waiting player other than `userId`, or null when none is free. */
const firstWaiting = (userId: number): [number, QueueEntry] | null => {
  for (const [waitingId, entry] of queue) {
    if (waitingId === userId) continue;
    if (!entry.conn.open) continue;
    if (entry.conn.mode !== "queued") continue;
    return [waitingId, entry];
  }
  return null;
};

/** The queue's wait is over: leave it and offer the solo evening. */
const queueTimedOut = (entry: QueueEntry): void => {
  const userId = entry.conn.userId;
  if (userId === null || queue.get(userId) !== entry) return;

  queue.delete(userId);
  if (entry.conn.mode === "queued") entry.conn.setMode("idle");
  entry.conn.send({ t: "no-host", code: null });
};

/** Leave a challenge room the caller is hosting: the room survives, hostless, until its expiry. */
const releaseHosting = (conn: LiveConnection): void => {
  const userId = conn.userId;
  if (userId === null) return;

  const entry = hosted.get(userId);
  if (entry && entry.conn === conn) {
    clearTimeout(entry.timer);
    hosted.delete(userId);
    disconnectChallengeOwner(entry.code, userId);
  }
};

/** Join the matchmaking queue, deduplicated by account. */
const handleQueue = (conn: LiveConnection): void => {
  if (conn.userId === null) return;
  if (conn.mode === "duel" || conn.mode === "matching") return;

  const userId = conn.userId;
  // One account, one place: a duel claim or a hosted room refuses the queue.
  if (engaged.has(userId) || hosted.has(userId)) return;

  const waiting = queue.get(userId);
  if (waiting) {
    if (waiting.conn !== conn) {
      // A newer socket for the same account takes over the wait.
      clearTimeout(waiting.timer);
      queue.delete(userId);
      waiting.conn.setMode("idle");
    } else {
      conn.send({ t: "queued" });
      return;
    }
  }

  const partner = firstWaiting(userId);
  if (partner) {
    const [partnerId, partnerEntry] = partner;
    clearQueueEntry(partnerId, partnerEntry.conn);
    void startMatch(partnerEntry.conn, conn, "queue", null);
    return;
  }

  const entry: QueueEntry = {
    conn,
    timer: unref(setTimeout(() => queueTimedOut(entry), TUNING.queueWaitMs)),
  };
  queue.set(userId, entry);
  conn.setMode("queued");
  conn.send({ t: "queued" });
};

/** Leave the queue or the hosted room. A live duel is not cancellable: closing forfeits it. */
const handleCancel = (conn: LiveConnection): void => {
  if (conn.userId === null || engaged.has(conn.userId)) return;
  if (conn.mode === "duel" || conn.mode === "matching") return;

  clearQueueEntry(conn.userId, conn);
  if (conn.mode === "hosting") {
    const entry = hosted.get(conn.userId);
    if (entry && entry.conn === conn) deleteChallengeRoom(entry.code);
    releaseHosting(conn);
  }
  conn.setMode("idle");
  conn.send({ t: "ready" });
};

/** Wait in the room `POST /arcade/duel/rooms` minted for this account. */
const handleHost = (conn: LiveConnection, code: string): void => {
  if (conn.userId === null) return;
  if (conn.mode === "duel" || conn.mode === "matching") return;

  const userId = conn.userId;
  // One account, one place: a queue place, a duel claim or a room on another
  // socket refuses this one.
  if (engaged.has(userId) || queue.has(userId)) return;

  const current = hosted.get(userId);
  if (current && current.conn !== conn) return;
  if (current && current.code === code) {
    // A repeated host of the same room is the same wait, not a new one.
    const room = getChallengeRoom(code, Date.now());
    if (room) {
      conn.send({ t: "waiting", code: room.code, expiresAt: room.expiresAt });
      return;
    }
    // The room expired under its owner: drop the stale wait instead of
    // leaving a timer for a room that no longer exists.
    releaseHosting(conn);
    conn.setMode("idle");
    conn.send({ t: "no-host", code });
    return;
  }

  const next = getChallengeRoom(code, Date.now());
  if (!next || next.ownerId !== userId) {
    // Only a room minted for this account can be hosted; a bad switch leaves
    // the room it already hosts untouched.
    conn.send({ t: "no-host", code });
    return;
  }
  if (current) {
    // The owner is moving rooms: retire the old one, so no unreachable room
    // (whose expiry timer can no longer find it) outlives this switch.
    deleteChallengeRoom(current.code);
    releaseHosting(conn);
  }

  const room = connectChallengeOwner(code, userId, Date.now());
  if (!room) {
    conn.setMode("idle");
    conn.send({ t: "no-host", code });
    return;
  }

  const entry: HostEntry = {
    conn,
    code: room.code,
    timer: unref(
      setTimeout(
        () => hostExpired(entry),
        Math.max(0, room.expiresAt - Date.now()),
      ),
    ),
  };
  hosted.set(conn.userId, entry);
  conn.setMode("hosting");
  conn.send({ t: "waiting", code: room.code, expiresAt: room.expiresAt });
};

/** The room's ten minutes are over: tell the owner and offer the solo evening. */
const hostExpired = (entry: HostEntry): void => {
  const userId = entry.conn.userId;
  if (userId === null || hosted.get(userId) !== entry) return;

  hosted.delete(userId);
  deleteChallengeRoom(entry.code);
  if (entry.conn.mode === "hosting") entry.conn.setMode("idle");
  entry.conn.send({ t: "no-host", code: entry.code });
};

/**
 * Join a friend's room. A room that is unknown, expired, already matched, or
 * whose owner is not connected answers `no-host`, so the friend is always
 * offered the solo evening rather than left in a dead room.
 */
const handleJoin = (conn: LiveConnection, code: string): void => {
  if (conn.userId === null) return;
  if (conn.mode === "duel" || conn.mode === "matching") return;

  const userId = conn.userId;
  // One account, one place: a queue place, a hosted room or a duel claim
  // refuses the join.
  if (engaged.has(userId) || queue.has(userId) || hosted.has(userId)) return;

  const room = getChallengeRoom(code, Date.now());
  const owner = room ? hosted.get(room.ownerId) : undefined;
  if (
    !room ||
    room.ownerId === userId ||
    !room.ownerConnected ||
    !owner ||
    owner.code !== code ||
    !owner.conn.open
  ) {
    conn.setMode("idle");
    conn.send({ t: "no-host", code });
    return;
  }

  clearTimeout(owner.timer);
  hosted.delete(room.ownerId);
  deleteChallengeRoom(code);

  void startMatch(owner.conn, conn, "link", code);
};

/** Aim this player's kite; a point that is not a finite number is ignored. */
const handleInput = (
  conn: LiveConnection,
  frame: Record<string, unknown>,
): void => {
  const { x, y } = frame;
  if (typeof x !== "number" || !Number.isFinite(x)) return;
  if (typeof y !== "number" || !Number.isFinite(y)) return;

  const match = conn.match;
  if (!match || conn.userId === null) return;
  setDuelTarget(match.state, conn.userId, { x, y });
};

/**
 * One socket: its identity, what it is doing, and the frames it receives.
 *
 * The class owns only per-connection state; the queue, the rooms and the
 * matches are the module's, because they outlive any one socket.
 */
class LiveConnection {
  readonly socket: WebSocket;
  userId: number | null = null;
  mode: ConnectionMode = "new";
  match: DuelMatch | null = null;

  private readonly timing: LiveTiming;
  private authTimer: Timer | null;
  private heartbeatTimer: Timer | null;
  private idleTimer: Timer | null = null;
  private missedPongs = 0;

  constructor(socket: WebSocket, timing: LiveTiming) {
    this.socket = socket;
    this.timing = timing;
    this.authTimer = unref(
      setTimeout(() => {
        this.socket.close(CLOSE_UNAUTHENTICATED, UNAUTHENTICATED_REASON);
      }, AUTH_TIMEOUT_MS),
    );
    this.heartbeatTimer = unref(
      setInterval(() => this.beat(), timing.heartbeatMs),
    );

    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        socket.close(CLOSE_UNSUPPORTED, "JSON frames only");
        return;
      }
      this.onMessage(data.toString());
    });
    socket.on("pong", () => {
      this.missedPongs = 0;
    });
    socket.on("close", () => this.onClose());
    socket.on("error", (error) => {
      logger.debug("[arcade] live socket error:", error);
    });
  }

  /** Whether the socket can still receive a frame. */
  get open(): boolean {
    return this.socket.readyState === WebSocket.OPEN;
  }

  send(frame: ServerFrame): void {
    if (this.open) this.socket.send(JSON.stringify(frame));
  }

  /**
   * Move the connection to another mode and keep the idle timer in step.
   *
   * Only an idle authenticated socket is on the clock: a queue place, a hosted
   * room or a match is activity, so the timer is cleared for them and armed
   * again when the connection comes back to idle.
   */
  setMode(mode: ConnectionMode): void {
    this.mode = mode;
    if (mode === "idle") this.armIdle();
    else this.clearIdle();
  }

  /**
   * One heartbeat: a socket that missed two pings is half-open, so terminate it
   * and let the close path reach the duel's disconnect grace.
   */
  private beat(): void {
    if (!this.open) return;
    if (this.missedPongs >= MISSED_PONGS) {
      logger.debug("[arcade] terminating a half-open live socket");
      this.socket.terminate();
      return;
    }
    this.missedPongs += 1;
    this.socket.ping();
  }

  private armIdle(): void {
    this.clearIdle();
    if (this.userId === null || this.mode !== "idle") return;
    this.idleTimer = unref(
      setTimeout(() => {
        this.idleTimer = null;
        this.socket.close(CLOSE_IDLE_TIMEOUT, IDLE_REASON);
      }, this.timing.idleTimeoutMs),
    );
  }

  private clearIdle(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private onMessage(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      this.refuse();
      return;
    }
    if (!isRecord(frame) || typeof frame.t !== "string") {
      this.refuse();
      return;
    }

    if (this.userId === null) {
      if (frame.t === "hello") {
        this.acceptHello(frame);
        return;
      }
      this.refuse();
      return;
    }

    switch (frame.t) {
      case "queue":
        handleQueue(this);
        return;
      case "cancel":
        handleCancel(this);
        return;
      case "host":
        if (typeof frame.code === "string") handleHost(this, frame.code);
        return;
      case "join":
        if (typeof frame.code === "string") handleJoin(this, frame.code);
        return;
      case "input":
        handleInput(this, frame);
        return;
      default:
        // A newer client may send frames this build does not know; ignore them.
        return;
    }
  }

  /** Prove the caller: signed initData in production, the dev id under its gate. */
  private acceptHello(frame: Record<string, unknown>): void {
    if (this.userId !== null) return;

    const { initData, userId } = frame;
    if (typeof initData === "string" && initData.trim()) {
      const user = verifyInitData(initData.trim());
      if (!user) {
        this.refuse();
        return;
      }
      this.authenticate(user.id);
      return;
    }

    if (
      allowDevIdentity() &&
      typeof userId === "number" &&
      Number.isSafeInteger(userId) &&
      userId > 0
    ) {
      this.authenticate(userId);
      return;
    }

    this.refuse();
  }

  private authenticate(userId: number): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }

    // One account gets a handful of sockets, not an unbounded supply: a fifth
    // tab is closed with a code the client can explain, and never counts.
    const held = connections.get(userId);
    if (held && held.size >= MAX_CONNECTIONS_PER_ACCOUNT) {
      this.socket.close(CLOSE_TOO_MANY_CONNECTIONS, TOO_MANY_REASON);
      return;
    }
    this.userId = userId;
    if (held) held.add(this);
    else connections.set(userId, new Set([this]));

    this.setMode("idle");
    this.send({ t: "ready" });
  }

  private refuse(): void {
    if (this.userId !== null) return;
    this.socket.close(CLOSE_UNAUTHENTICATED, UNAUTHENTICATED_REASON);
  }

  private onClose(): void {
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearIdle();

    if (this.userId !== null) {
      const held = connections.get(this.userId);
      if (held) {
        held.delete(this);
        if (held.size === 0) connections.delete(this.userId);
      }
      clearQueueEntry(this.userId, this);
      releaseHosting(this);
    }

    if (this.match) handleDuelistGone(this.match);
  }
}

/** Start every per-connection adapter over a fresh socket. */
const acceptSocket = (socket: WebSocket, timing: LiveTiming): void => {
  new LiveConnection(socket, timing);
};

/** Stop every clock and drop the in-memory state; sockets are terminated by the caller. */
const clearLiveState = (): void => {
  for (const entry of queue.values()) clearTimeout(entry.timer);
  queue.clear();

  for (const entry of hosted.values()) clearTimeout(entry.timer);
  hosted.clear();

  for (const match of liveMatches) {
    match.settled = true;
    if (match.tickTimer) clearInterval(match.tickTimer);
    if (match.forfeitTimer) clearTimeout(match.forfeitTimer);
  }
  liveMatches.clear();
  engaged.clear();
  connections.clear();
};

/** Answer a rejected handshake with a plain HTTP response and close the socket. */
const refuseUpgrade = (socket: Duplex, status: string): void => {
  socket.write(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
};

/**
 * The pathname of an upgrade request target, or null when it cannot be parsed.
 *
 * Node's HTTP parser hands the raw target to the `upgrade` listener, and a
 * hostile target (`//[::1`) makes `new URL` throw. A throw out of an
 * EventEmitter listener is uncaught, so the parse is guarded here: an
 * unparseable target is a bad client, never a reason to end the process.
 */
const upgradePathname = (target: string | undefined): string | null => {
  try {
    return new URL(target ?? "/", "http://localhost").pathname;
  } catch {
    return null;
  }
};

/**
 * Attach the duel socket to the HTTP server the app listens on.
 *
 * The socket rides the server's `upgrade` event rather than its own port: it is
 * same-origin, behind the same nginx proxy as the API, and must not open a
 * parallel public listener. Only `/api/arcade/live` upgrades; a browser origin
 * outside the configured allowlist is refused, and an absent `Origin` is left
 * to the identity check (a non-browser client cannot forge one anyway).
 */
export const attachArcadeLive = (
  server: Server,
  options: ArcadeLiveOptions = {},
): void => {
  const timing: LiveTiming = {
    heartbeatMs: options.heartbeatMs ?? HEARTBEAT_MS,
    idleTimeoutMs: options.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
  };
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
  });

  const onUpgrade = (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    const pathname = upgradePathname(request.url);
    if (pathname === null) {
      refuseUpgrade(socket, "400 Bad Request");
      return;
    }
    if (pathname !== LIVE_PATH) {
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    if (origin && !CORS_ORIGINS.includes(origin)) {
      refuseUpgrade(socket, "403 Forbidden");
      return;
    }

    try {
      sockets.handleUpgrade(request, socket, head, (webSocket) => {
        acceptSocket(webSocket, timing);
      });
    } catch (e) {
      // Nothing an unauthenticated client sends may throw out of this listener:
      // an uncaught exception from an EventEmitter listener ends the process.
      logger.warn(
        "[arcade] socket upgrade failed:",
        e instanceof Error ? e.message : e,
      );
      socket.destroy();
    }
  };

  server.on("upgrade", onUpgrade);
  server.on("close", () => {
    server.off("upgrade", onUpgrade);
    clearLiveState();
    for (const client of sockets.clients) client.terminate();
    sockets.close();
  });
};
