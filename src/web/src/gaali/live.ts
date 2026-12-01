import {
  API_BASE,
  authHeaders,
  devIdentityParams,
  type ApiIdentity,
} from "../api";
import { fetchWithTimeout, readJson } from "../http";
import {
  CLOSE_IDLE_TIMEOUT,
  CLOSE_TOO_MANY_CONNECTIONS,
  CLOSE_UNAUTHENTICATED,
  type ClientFrame,
  type DuelSideSnapshot,
  type EndFrame,
  type ServerFrame,
  type SnapshotFrame,
} from "../../../games/gaalipatam/protocol.js";
import { TUNING } from "../../../games/gaalipatam/tuning.js";

/**
 * The duel's socket client and its renderer's clock.
 *
 * The wire language is `protocol.ts` and nothing more: this module speaks
 * `hello`, `queue`/`cancel`, `host`/`join` and `input`, and reads `ready`,
 * `queued`, `matched`, `waiting`, `no-host`, `snapshot` and `end`. There is no
 * frame a client can send that would name a cut or a winner, so the verdict
 * here is only ever the server's `end` (R14).
 *
 * The connection is same-origin: identity travels in the socket's first frame,
 * never in the URL, and a client that cannot prove itself is closed with 4001
 * and shown the "open inside Telegram" state. A challenge room has no separate
 * identity either: the owner hosts the code the server minted for them, and a
 * friend's `host` falls through to one `join`.
 */

/** The same-origin path the socket is mounted on. */
const LIVE_PATH = "/api/arcade/live";

/** The room endpoint that mints a challenge code and its link. */
const ROOMS_PATH = "/api/arcade/duel/rooms";

/** The most target points a client sends per second. */
const INPUT_HZ = 15;

/** The interval between target frames, in milliseconds. */
const INPUT_INTERVAL_MS = 1_000 / INPUT_HZ;

/**
 * How long the host frame may go unanswered before it is sent again.
 *
 * A previous socket for the same account may still be leaving the queue when
 * the room opens, in which case the server ignores a `host` silently. Hosting
 * the same room twice is idempotent, so a retry recovers the wait instead of
 * stranding the owner on a screen that never fills in.
 */
const HOST_RETRY_MS = 1_500;

/** How many times the host frame is retried before the room is called closed. */
const HOST_RETRIES = 3;

/**
 * How long a friend waits before retrying a join that found no host yet.
 *
 * The owner mints the room, then navigates and hosts it. A friend tapping the
 * shared link inside that window reaches a room whose owner has not connected
 * yet and is told there is no host; one retry after a moment usually finds the
 * waiting room instead of sending the friend to the solo evening.
 */
const JOIN_RETRY_MS = 1_500;

/** How many times a hostless join is retried before the room is called closed. */
const JOIN_RETRIES = 1;

/**
 * How long the queue may go unanswered before the screen says so.
 *
 * Entering the queue is answered at once. A socket whose account is already in
 * a duel elsewhere is refused silently, and the screen must not wait on a
 * frame that is never coming.
 */
const QUEUE_REPLY_MS = 4_000;

/** The room code, expiry and share link the challenge endpoint answers. */
export interface MintedDuelRoom {
  code: string;
  expiresAt: number;
  /** The direct link to share: `https://t.me/<bot>?startapp=duel_<code>`. */
  link: string;
}

/** What the socket is doing, as the screen sees it besides snapshots and the verdict. */
export type DuelSession =
  | { kind: "queue" }
  | { kind: "waiting"; code: string; expiresAt: number }
  | {
      kind: "live";
      opponent: string;
      /** The weather seed both players' skies share, from `matched`. */
      seed: number;
    }
  | { kind: "no-host"; code: string | null; note: string | null }
  /** The socket dropped mid-duel: the player forfeited the match. */
  | { kind: "lost" }
  | { kind: "needs-telegram" };

/** One side of the sky, as the renderer interpolates it. */
export interface DuelPair {
  you: DuelSideSnapshot;
  them: DuelSideSnapshot;
}

/**
 * The snapshots' small buffer, interpolated for the canvas.
 *
 * The server ships 15 views a second; a screen paints 60. The buffer keeps the
 * last two snapshots and draws between them over the interval they arrived
 * apart, so a frame never jumps and a late snapshot costs smoothness, never
 * fairness. `sample` runs one snapshot behind: the picture is smooth, the
 * verdict is still the server's.
 */
export interface DuelMotion {
  push(snapshot: SnapshotFrame, nowMs: number): void;
  sample(nowMs: number): DuelPair | null;
}

/** The connection a screen holds: aim, and hang up. */
export interface DuelConnection {
  sendInput(x: number, y: number): void;
  close(): void;
}

/** Everything a duel screen hands the client. */
export interface ConnectDuelInput {
  identity: ApiIdentity;
  /** A challenge room to open; null asks the matchmaking queue. */
  code: string | null;
  onSnapshot: (snapshot: SnapshotFrame) => void;
  onEnd: (end: EndFrame) => void;
  onState: (session: DuelSession) => void;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

const lerp = (from: number, to: number, alpha: number): number =>
  from + (to - from) * alpha;

const lerpSide = (
  from: DuelSideSnapshot,
  to: DuelSideSnapshot,
  alpha: number,
): DuelSideSnapshot => ({
  anchor: {
    x: lerp(from.anchor.x, to.anchor.x, alpha),
    y: lerp(from.anchor.y, to.anchor.y, alpha),
  },
  kite: {
    x: lerp(from.kite.x, to.kite.x, alpha),
    y: lerp(from.kite.y, to.kite.y, alpha),
  },
  strain: lerp(from.strain, to.strain, alpha),
});

/** Build the buffer the sky's paint loop samples. */
export const createDuelMotion = (): DuelMotion => {
  let from: { at: number; snapshot: SnapshotFrame } | null = null;
  let to: { at: number; snapshot: SnapshotFrame } | null = null;

  return {
    push(snapshot, nowMs) {
      from = to;
      to = { at: nowMs, snapshot };
    },
    sample(nowMs) {
      if (!to) return null;
      if (!from) return { you: to.snapshot.you, them: to.snapshot.them };

      // One arrival interval behind: at `to.at` the older snapshot is drawn,
      // and by `to.at + interval` the newer one is reached. A new snapshot
      // resets the pair, so the picture never jumps.
      const interval = Math.max(1, to.at - from.at);
      const alpha = clamp01((nowMs - to.at) / interval);
      return {
        you: lerpSide(from.snapshot.you, to.snapshot.you, alpha),
        them: lerpSide(from.snapshot.them, to.snapshot.them, alpha),
      };
    },
  };
};

/**
 * The sway phase both strings are painted at, in TUNING's unit.
 *
 * The server judges a crossing at `elapsedMs / TUNING.playerSwayMs`; the sky
 * paints at the same rate from its own clock, and `gaali/draw.ts` samples the
 * string into `TUNING.stringSamples` segments, so the line on screen is the
 * line the server scored (R23).
 */
export const duelPhase = (nowMs: number, startedAtMs: number): number =>
  (nowMs - startedAtMs) / TUNING.playerSwayMs;

/**
 * The socket's URL for an API origin: `wss` under https, `ws` in dev.
 *
 * The app and the API share an origin in every documented deployment, so an
 * empty `API_BASE` means "where this page came from". A split deployment that
 * sets `VITE_API_URL` gets that host's own scheme.
 */
export const socketUrl = (base: string = API_BASE): string => {
  const fallback =
    typeof window === "undefined" ? "http://localhost" : window.location.origin;
  const url = new URL(LIVE_PATH, base || fallback);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

/** The first frame: signed initData in production, the dev id behind its gate. */
const helloFrame = (identity: ApiIdentity): ClientFrame => {
  if (identity.initData) return { t: "hello", initData: identity.initData };
  const userId = Number(identity.userId);
  return Number.isSafeInteger(userId) && userId > 0
    ? { t: "hello", userId }
    : { t: "hello" };
};

/**
 * Mint a private challenge room.
 *
 * The link is the server's to build: the bot's username is server-side only,
 * and the client is never told it (R24). The response's own link is handed on
 * verbatim, so what the player shares opens this room.
 */
export const createChallengeRoom = async (
  identity: ApiIdentity,
): Promise<MintedDuelRoom> => {
  const query = devIdentityParams(identity).toString();
  const res = await fetchWithTimeout(
    `${API_BASE}${ROOMS_PATH}${query ? `?${query}` : ""}`,
    {
      method: "POST",
      headers: authHeaders(identity.initData),
    },
  );
  const body = await readJson<MintedDuelRoom>(res);
  return { code: body.code, expiresAt: body.expiresAt, link: body.link };
};

/** A frame parsed from the socket, or null when it is not a JSON object. */
const parseServerFrame = (data: unknown): ServerFrame | null => {
  if (typeof data !== "string") return null;
  try {
    const value = JSON.parse(data) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const t = (value as { t?: unknown }).t;
    return typeof t === "string" ? (value as ServerFrame) : null;
  } catch {
    return null;
  }
};

/**
 * Open the duel socket and drive the screen.
 *
 * With no code the caller asks the queue for the next player. With a code it
 * claims the room as its owner first; a room minted for another account
 * answers `no-host`, and the client falls through to exactly one `join`, where
 * a stranger is refused and the room's friend is let in. A second `no-host` is
 * the terminal answer: the room is gone (or the wait ran out) and the screen
 * offers the solo evening.
 *
 * Aims are throttled to `INPUT_HZ`: the newest target within an interval is
 * sent at the interval's edge, so a dragged kite is never burst-sent and the
 * last position always reaches the server.
 */
export const connectDuel = (input: ConnectDuelInput): DuelConnection => {
  const socket = new WebSocket(socketUrl());
  const roomCode = input.code;

  let disposed = false;
  /** The server settled the duel: the socket has nothing left to say. */
  let settled = false;
  /** The host probe already fell through to the friend's join. */
  let joined = false;
  let joinTries = 0;
  let hostTries = 0;
  let session: DuelSession | null = null;
  let hostTimer: ReturnType<typeof setTimeout> | null = null;
  let joinTimer: ReturnType<typeof setTimeout> | null = null;
  let queueTimer: ReturnType<typeof setTimeout> | null = null;
  let inputTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingTarget: { x: number; y: number } | null = null;
  let lastInputAt = 0;

  const clearHostTimer = (): void => {
    if (hostTimer !== null) {
      clearTimeout(hostTimer);
      hostTimer = null;
    }
  };

  const clearJoinTimer = (): void => {
    if (joinTimer !== null) {
      clearTimeout(joinTimer);
      joinTimer = null;
    }
  };

  const clearInputTimer = (): void => {
    if (inputTimer !== null) {
      clearTimeout(inputTimer);
      inputTimer = null;
    }
  };

  const clearQueueTimer = (): void => {
    if (queueTimer !== null) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
  };

  const send = (frame: ClientFrame): void => {
    if (disposed || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(frame));
  };

  const report = (next: DuelSession): void => {
    session = next;
    if (!disposed) input.onState(next);
  };

  /** Ask the queue for a partner, and say so if the server stays silent. */
  const askQueue = (): void => {
    send({ t: "queue" });
    clearQueueTimer();
    queueTimer = setTimeout(() => {
      queueTimer = null;
      if (disposed || session !== null) return;
      report({
        kind: "no-host",
        code: null,
        note: "The queue didn't answer. Another duel may still be open.",
      });
    }, QUEUE_REPLY_MS);
  };

  /** Claim the challenge room, retrying a silently-ignored host frame. */
  const askHost = (): void => {
    if (roomCode === null) return;
    hostTries += 1;
    send({ t: "host", code: roomCode });
    clearHostTimer();
    hostTimer = setTimeout(() => {
      hostTimer = null;
      if (disposed || session?.kind === "live" || session?.kind === "waiting") {
        return;
      }
      if (hostTries < HOST_RETRIES) {
        askHost();
        return;
      }
      report({
        kind: "no-host",
        code: roomCode,
        note: "The room couldn't open. Another duel may still be running.",
      });
    }, HOST_RETRY_MS);
  };

  // ---------- aiming, at the client's send rate ----------

  const flushTarget = (): void => {
    inputTimer = null;
    if (disposed || session?.kind !== "live") return;
    const target = pendingTarget;
    pendingTarget = null;
    if (!target) return;
    lastInputAt = Date.now();
    send({ t: "input", x: target.x, y: target.y });
  };

  const sendInput = (x: number, y: number): void => {
    if (disposed || session?.kind !== "live") return;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    pendingTarget = { x, y };

    const wait = INPUT_INTERVAL_MS - (Date.now() - lastInputAt);
    if (wait <= 0) {
      clearInputTimer();
      flushTarget();
      return;
    }
    if (inputTimer === null) inputTimer = setTimeout(flushTarget, wait);
  };

  /** Leave the queue or retire the room, then hang up. */
  const close = (): void => {
    if (disposed) return;
    if (session?.kind === "queue" || session?.kind === "waiting") {
      send({ t: "cancel" });
    }
    disposed = true;
    clearHostTimer();
    clearJoinTimer();
    clearQueueTimer();
    clearInputTimer();
    socket.close();
  };

  // ---------- the wire ----------

  socket.onopen = () => {
    send(helloFrame(input.identity));
  };

  socket.onmessage = (event) => {
    if (disposed) return;
    const frame = parseServerFrame(event.data);
    if (!frame) return;

    switch (frame.t) {
      case "ready":
        // The hello landed: the queue asks for a partner, a room claims its
        // code. A later `ready` (after a cancel) needs nothing.
        if (session !== null) return;
        if (roomCode === null) askQueue();
        else askHost();
        return;
      case "queued":
        clearQueueTimer();
        report({ kind: "queue" });
        return;
      case "matched":
        clearHostTimer();
        clearJoinTimer();
        clearQueueTimer();
        report({
          kind: "live",
          opponent: frame.opponent.name,
          seed: frame.seed,
        });
        return;
      case "waiting":
        clearHostTimer();
        clearQueueTimer();
        report({
          kind: "waiting",
          code: frame.code,
          expiresAt: frame.expiresAt,
        });
        return;
      case "no-host": {
        // A room minted for another account refuses the host claim; the
        // friend is let in by the one join that follows.
        if (roomCode !== null && frame.code === roomCode) {
          if (!joined) {
            joined = true;
            clearHostTimer();
            send({ t: "join", code: roomCode });
            return;
          }
          // The owner may still be navigating to their own waiting room: give
          // the room one more moment before calling it closed.
          if (joinTries < JOIN_RETRIES) {
            joinTries += 1;
            clearJoinTimer();
            joinTimer = setTimeout(() => {
              joinTimer = null;
              if (disposed) return;
              send({ t: "join", code: roomCode });
            }, JOIN_RETRY_MS);
            return;
          }
        }
        clearQueueTimer();
        clearJoinTimer();
        report({ kind: "no-host", code: frame.code, note: null });
        return;
      }
      case "snapshot":
        if (session?.kind === "live") input.onSnapshot(frame);
        return;
      case "end":
        settled = true;
        clearHostTimer();
        clearJoinTimer();
        clearQueueTimer();
        clearInputTimer();
        if (!disposed) input.onEnd(frame);
        socket.close();
        return;
      default:
        // A newer server may speak frames this build does not know; ignore
        // them rather than guess (R3).
        return;
    }
  };

  socket.onclose = (event) => {
    clearHostTimer();
    clearJoinTimer();
    clearQueueTimer();
    clearInputTimer();
    if (disposed || settled) return;
    disposed = true;

    if (event.code === CLOSE_UNAUTHENTICATED) {
      input.onState({ kind: "needs-telegram" });
      return;
    }
    if (event.code === CLOSE_TOO_MANY_CONNECTIONS) {
      input.onState({
        kind: "no-host",
        code: roomCode,
        note: "This duel is already open in another tab.",
      });
      return;
    }
    if (event.code === CLOSE_IDLE_TIMEOUT) {
      input.onState({
        kind: "no-host",
        code: roomCode,
        note: "The duel connection timed out.",
      });
      return;
    }
    // A live match that loses its socket is a forfeit, not an empty queue: the
    // player must see the result, not a silent "nobody to play with" card.
    if (session?.kind === "live") {
      input.onState({ kind: "lost" });
      return;
    }
    const note =
      session?.kind === "waiting"
        ? "The room lost its connection."
        : "The duel couldn't connect.";
    input.onState({ kind: "no-host", code: roomCode, note });
  };

  socket.onerror = () => {
    // The close that follows carries the state; an error alone says nothing
    // a screen can act on.
  };

  return { sendInput, close };
};
