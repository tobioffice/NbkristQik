import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { SkyState } from "../../../games/gaalipatam/physics.js";
import {
  DUEL_WORLD,
  type DuelSideSnapshot,
  type EndFrame,
} from "../../../games/gaalipatam/protocol.js";
import { currentWind } from "../../../games/gaalipatam/physics.js";
import {
  gustAt,
  gustSchedule,
} from "../../../games/gaalipatam/weather.js";
import { SkeletonRows } from "../components/FeedbackStates";
import { drawSky, type SkyKite, type SkyScene } from "../gaali/draw";
import {
  connectDuel,
  createChallengeRoom,
  createDuelMotion,
  duelPhase,
  type DuelConnection,
  type DuelMotion,
  type DuelPair,
  type DuelSession,
  type MintedDuelRoom,
} from "../gaali/live";
import { haptic, useClosingConfirmation } from "../telegram";
import { useTelegramIdentity } from "../useTelegramIdentity";

/**
 * The duel screen.
 *
 * Split in two, as the Gaali evening is. `DuelView` is the pure markup for the
 * states a room can be in — queue, waiting, live, done, no-host, needs-telegram
 * — so it renders without a browser. The default export is the wrapper: it
 * holds the socket, mints and shares a challenge link, and paints the sky from
 * the server's snapshots.
 *
 * The server owns the duel. This screen sends only target points and renders
 * only what the server sends; the cut and the winner never come from here.
 * Both kites are drawn with the solo evening's own helpers, and the strings
 * sway and are sampled at the shared `TUNING` values, so the line on screen is
 * the line the server judged (R23).
 */

/** A duel's outcome, as the server's `end` names it. */
export type DuelOutcome = "win" | "loss" | "draw";

/** The last answer the waiting room's share or copy attempt gave. */
export type DuelShareNote = "copied" | "share-failed" | "copy-failed";

/** What the pure view draws. */
export type DuelViewState =
  | {
      kind: "queue";
      /** The challenge room is being minted and shared. */
      challengeBusy?: boolean;
      /** A queue-side note, e.g. a challenge link that did not open. */
      note?: string | null;
    }
  | {
      kind: "waiting";
      code: string;
      expiresAt: number;
      /** The shareable link the server minted, when this screen knows it. */
      link?: string;
      /** The last share attempt's answer, shown under the link. */
      shareNote?: DuelShareNote;
    }
  | { kind: "live"; opponent: string }
  | {
      kind: "lost";
      /** The opponent, when the match had one. */
      opponent?: string;
      /** What happened, when the wrapper has a more precise note. */
      note?: string | null;
    }
  | {
      kind: "done";
      outcome: DuelOutcome;
      opponent: string;
      /** How long the duel ran, in milliseconds, as the server measured it. */
      durationMs: number;
    }
  | {
      kind: "no-host";
      /** The absent host's name, when the screen knows it; the wire does not carry one. */
      name?: string;
      /** The card's title, when the wrapper has a more honest one than the default. */
      title?: string;
      note?: string | null;
    }
  | { kind: "needs-telegram" };

export interface DuelViewProps {
  view: DuelViewState;
  /** Leave the queue or close the room, and go home. */
  onCancel: () => void;
  /** Fly the solo evening: the fallback when there is nobody to duel. */
  onSolo: () => void;
  /** The live sky's slot; only the browser wrapper fills it. */
  sky?: ReactNode;
  /** Mint and share a challenge link, then open its room. */
  onChallenge?: () => void;
  /** Queue for another duel after the verdict. */
  onAgain?: () => void;
  /** Re-open the client's share sheet for the waiting room's link. */
  onShare?: () => void;
  /** Copy the waiting room's link. */
  onCopy?: () => void;
}

/** "0:34": the duel's running time, in the register's tabular figures. */
const formatClock = (durationMs: number): string => {
  const total = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

/** How many minutes the waiting room has left, from the server's own expiry. */
const roomMinutesLeft = (expiresAt: number): number =>
  Math.max(0, Math.ceil((expiresAt - Date.now()) / 60_000));

const OUTCOME_TITLE: Record<DuelOutcome, string> = {
  win: "You won",
  loss: "You lost",
  draw: "A draw",
};

const OUTCOME_NOTE: Record<DuelOutcome, string> = {
  win: "Their string snapped first.",
  loss: "Your string snapped first.",
  draw: "The clock ran out with both lines whole.",
};

/** What the waiting room's share buttons say about their last attempt. */
const SHARE_NOTE: Record<DuelShareNote, string> = {
  copied: "Link copied. Send it to a friend.",
  "share-failed": "Sharing isn't available here. Copy the link instead.",
  "copy-failed": "The clipboard refused. Select the link and copy it.",
};

const Head = ({ title, note }: { title: string; note?: string }) => (
  <div className="page-head">
    <h2 className="page-title">{title}</h2>
    {note ? <p className="page-note">{note}</p> : null}
  </div>
);

const ResultRow = ({ label, value }: { label: string; value: string }) => (
  <div className="profile-row">
    <span className="profile-row__label">{label}</span>
    <span className="profile-row__value">{value}</span>
  </div>
);

/**
 * The duel's markup, without a canvas, a socket or a browser API.
 *
 * Every state renders on the server. The live sky arrives through the `sky`
 * slot, so this component never starts an animation or reads the clock.
 */
export const DuelView = ({
  view,
  onCancel,
  onSolo,
  sky = null,
  onChallenge,
  onAgain,
  onShare,
  onCopy,
}: DuelViewProps) => {
  if (view.kind === "needs-telegram") {
    return (
      <div className="page">
        <Head title="Duel" />
        <div className="page-body">
          <div className="form-block">
            <div className="state-block">
              <p className="title">Open this inside Telegram</p>
              <p className="sub">The duel is tied to your Telegram account.</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "queue") {
    return (
      <div className="page">
        <Head title="Duel" note="Quick match. First clean cut wins." />
        <div className="page-body">
          <div className="form-block">
            <div className="state-block">
              <p className="title">Looking for an opponent</p>
              <p className="sub">
                You&rsquo;ll be paired with the next player who queues.
              </p>
            </div>
            <div className="btn-row">
              {onChallenge ? (
                <button
                  type="button"
                  className="btn-ink"
                  disabled={view.challengeBusy}
                  onClick={onChallenge}
                >
                  {view.challengeBusy
                    ? "Opening the room..."
                    : "Challenge a friend"}
                </button>
              ) : null}
              <button type="button" className="btn-outline" onClick={onCancel}>
                Cancel
              </button>
            </div>
            {view.note ? (
              <p className="hint-line" style={{ marginTop: 10 }}>
                {view.note}
              </p>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "waiting") {
    const minutesLeft = roomMinutesLeft(view.expiresAt);
    return (
      <div className="page">
        <Head
          title="Waiting for a friend"
          note="You'll start as soon as they open the challenge link."
        />
        <div className="page-body">
          <div className="form-block">
            <div className="profile-group">
              <ResultRow label="Room code" value={view.code} />
            </div>
            {view.link ? (
              <>
                <p
                  className="hint-line"
                  style={{ marginTop: 10, overflowWrap: "anywhere" }}
                >
                  {view.link}
                </p>
                {view.shareNote ? (
                  <p className="hint-line" style={{ marginTop: 6 }}>
                    {SHARE_NOTE[view.shareNote]}
                  </p>
                ) : null}
                <div className="btn-row">
                  {onShare ? (
                    <button className="btn-ink" type="button" onClick={onShare}>
                      Share the link
                    </button>
                  ) : null}
                  {onCopy ? (
                    <button
                      className="btn-outline"
                      type="button"
                      onClick={onCopy}
                    >
                      Copy link
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
            <p className="hint-line" style={{ marginTop: 10 }}>
              {minutesLeft > 0
                ? `The room stays open for ${minutesLeft} more minutes.`
                : "The room closes any moment."}
            </p>
            <div className="btn-row">
              <button className="btn-outline" type="button" onClick={onCancel}>
                Close the room
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "live") {
    return (
      <div className="page">
        <Head
          title="Duel"
          note={`${view.opponent} is on the other line. First clean cut wins.`}
        />
        <div className="page-body" style={{ paddingTop: 12 }}>
          {sky}
          <p className="hint-line" style={{ margin: "10px 16px 0" }}>
            Drag anywhere on the sky to steer. Keep the kite moving to saw.
          </p>
        </div>
      </div>
    );
  }

  if (view.kind === "lost") {
    return (
      <div className="page">
        <Head
          title="Connection lost"
          note="The duel lost its connection, so the match is forfeited."
        />
        <div className="page-body">
          <div className="form-block">
            <div className="profile-group run-result">
              <ResultRow
                label="Opponent"
                value={view.opponent || "A player"}
              />
              <ResultRow label="Result" value="Forfeit" />
            </div>
            {view.note ? (
              <p className="hint-line" style={{ marginTop: 10 }}>
                {view.note}
              </p>
            ) : null}
            <div className="btn-row">
              {onAgain ? (
                <button className="btn-ink" type="button" onClick={onAgain}>
                  Duel again
                </button>
              ) : null}
              <button className="btn-outline" type="button" onClick={onSolo}>
                Fly the evening
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "done") {
    return (
      <div className="page">
        <Head
          title={OUTCOME_TITLE[view.outcome]}
          note={OUTCOME_NOTE[view.outcome]}
        />
        <div className="page-body">
          <div className="form-block">
            <div className="profile-group run-result">
              <ResultRow label="Opponent" value={view.opponent || "A player"} />
              <ResultRow label="Time" value={formatClock(view.durationMs)} />
            </div>
            <div className="btn-row">
              {onAgain ? (
                <button className="btn-ink" type="button" onClick={onAgain}>
                  Duel again
                </button>
              ) : null}
              <button className="btn-outline" type="button" onClick={onSolo}>
                Fly the evening
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const title =
    view.title ??
    (view.name ? `${view.name} left the room` : "Nobody to fly with");
  const note =
    view.note ??
    (view.name
      ? "The challenge room has closed."
      : "The queue found nobody. Fly the evening instead.");
  return (
    <div className="page">
      <Head title="Duel" />
      <div className="page-body">
        <div className="form-block">
          <div className="state-block">
            <p className="title">{title}</p>
            <p className="sub">{note}</p>
          </div>
          <button className="btn-ink w-full" type="button" onClick={onSolo}>
            Fly the evening
          </button>
        </div>
      </div>
    </div>
  );
};

// ---------- the duel sky ----------

/** The dark ground the letterbox around the fixed world is painted with. */
const SKY_GROUND = "#111417";

/** The sky's height: what a phone has left under the band, the head and the rail. */
const SKY_HEIGHT =
  "clamp(260px, calc(var(--tg-viewport-stable-height, 100dvh) - 290px - var(--tg-safe-top, 0px) - var(--tg-safe-bottom, 0px)), 640px)";

const SKY_FRAME: CSSProperties = {
  position: "relative",
  width: "100%",
  height: SKY_HEIGHT,
  overflow: "hidden",
  borderRadius: 8,
  background: SKY_GROUND,
  touchAction: "none",
  cursor: "crosshair",
};

/** Where the fixed world sits inside a page frame: uniform scale, centred. */
interface SkyFit {
  scale: number;
  left: number;
  top: number;
}

const fitWorld = (width: number, height: number): SkyFit => {
  const scale = Math.min(width / DUEL_WORLD.width, height / DUEL_WORLD.height);
  return {
    scale,
    left: (width - DUEL_WORLD.width * scale) / 2,
    top: (height - DUEL_WORLD.height * scale) / 2,
  };
};

/** A snapshot side as a kite the shared sky can draw: positions only. */
const sideSky = (side: DuelSideSnapshot): SkyState => ({
  width: DUEL_WORLD.width,
  height: DUEL_WORLD.height,
  kite: { x: side.kite.x, y: side.kite.y, vx: 0, vy: 0 },
  target: { x: side.kite.x, y: side.kite.y },
  wind: 0,
  gustDir: 1,
  nextGustAt: 0,
  gustUntil: 0,
});

/**
 * One frame of the duel sky, from the interpolated snapshots.
 *
 * Both strings sway at the server's own phase and are sampled by the shared
 * draw helpers, so a line the server scores is the line painted here. The two
 * gauges on the opponent's kite are the race read back from the snapshot:
 * blue is this player's saw on the other line, grey is the other saw on this
 * player's. The weather is the seed's schedule, the same one the server
 * simulates, so the wind streaks and the gust telegraph land on time.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const duelScene = (
  pair: DuelPair,
  nowMs: number,
  startedAtMs: number,
  seed: number,
): SkyScene => {
  const elapsedMs = nowMs - startedAtMs;
  const gust = gustAt(gustSchedule(seed), elapsedMs);
  // The server's own wind for this instant, so the strings' sag and the gust
  // streaks point the way the duel is blowing.
  const wind = currentWind(elapsedMs, gust.untilMs, gust.dir);
  const phase = duelPhase(nowMs, startedAtMs);
  const you: SkyKite = {
    anchor: pair.you.anchor,
    sky: { ...sideSky(pair.you), wind },
    phase,
  };
  const them: SkyKite = {
    anchor: pair.them.anchor,
    sky: { ...sideSky(pair.them), wind },
    phase,
    // The opponent is the hunter's tone — an outline and a label, never a
    // filled field — with its own name.
    label: "Opponent",
    rival: {
      id: "them",
      kind: "hunter",
      strain: pair.you.strain,
      escape: pair.them.strain,
      dodge: null,
    },
  };
  return {
    player: you,
    rivals: [them],
    hunter: null,
    hunterStrain: null,
    nowMs,
    gusting: gust.gusting,
    gustInMs: Math.max(0, gust.nextMs - elapsedMs),
  };
};

interface DuelSkyProps {
  /** The interpolated pair for this frame, or null before the first snapshot. */
  read: (nowMs: number) => DuelPair | null;
  /** When the match opened, for the strings' sway phase. */
  startedAtMs: number;
  /** The match's weather seed, so the client paints the server's gusts. */
  seed: number;
  width: number;
  height: number;
}

/** The two-kite sky, painted every animation frame from the snapshot buffer. */
const DuelSky = ({
  read,
  startedAtMs,
  seed,
  width,
  height,
}: DuelSkyProps) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const fit = fitWorld(width, height);
    let raf = 0;
    const paint = (nowMs: number): void => {
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = SKY_GROUND;
      ctx.fillRect(0, 0, width, height);

      const pair = read(nowMs);
      if (pair) {
        ctx.save();
        ctx.translate(fit.left, fit.top);
        ctx.scale(fit.scale, fit.scale);
        drawSky(
          ctx,
          duelScene(pair, nowMs, startedAtMs, seed),
          DUEL_WORLD.width,
          DUEL_WORLD.height,
        );
        ctx.restore();
      }
      raf = requestAnimationFrame(paint);
    };
    raf = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(raf);
  }, [read, startedAtMs, seed, width, height]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        display: "block",
        width: "100%",
        height: "100%",
      }}
    />
  );
};

/**
 * Hand the challenge link to the client's own share sheet.
 *
 * The link is the server's (R24); this only opens the phone's share UI with it.
 * False means the client has no sheet or the player cancelled it, so the
 * caller can still fall back to the clipboard or offer the buttons again.
 */
const shareThroughSheet = async (link: string): Promise<boolean> => {
  try {
    if (typeof navigator === "undefined" || !navigator.share) return false;
    await navigator.share({
      title: "Gaalipatam",
      text: "Join my Sankranti duel.",
      url: link,
    });
    return true;
  } catch {
    return false;
  }
};

/** Copy the challenge link; false when the browser refuses the clipboard. */
const copyLink = async (link: string): Promise<boolean> => {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(link);
    return true;
  } catch {
    return false;
  }
};

/** Where this tab remembers the link it minted, for a reload of the room. */
const INVITE_KEY = "gaalipatam.duel.invite.";

/** Keep the minted link so the owner can share it again after a reload. */
const storeInvite = (room: MintedDuelRoom): void => {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(INVITE_KEY + room.code, room.link);
    }
  } catch {
    // a private-mode store: the in-memory invite still covers this tab
  }
};

/** The link this tab minted for `code`, when the page was reloaded. */
const readStoredInvite = (code: string): string | null => {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage.getItem(INVITE_KEY + code);
  } catch {
    return null;
  }
};

/** The invite link for a room: the parent's mint, or this tab's stored copy. */
const inviteLinkFor = (
  invite: MintedDuelRoom | null,
  code: string,
): string | null =>
  invite && invite.code === code ? invite.link : readStoredInvite(code);

// ---------- the browser wrapper ----------

/** The skeleton the first paint shows while the socket proves who is calling. */
const BootPage = () => (
  <div className="page">
    <Head title="Duel" />
    <div className="page-body">
      <div className="form-block">
        <SkeletonRows rows={4} />
      </div>
    </div>
  </div>
);

/**
 * One duel attempt: a socket, a snapshot buffer and the screen it fills.
 *
 * Keyed by its route and attempt, so a challenge room, a re-queue and the
 * verdict each start from a clean screen: the socket effect has no stale state
 * to reset, and the canvas buffer belongs to exactly one connection.
 */
const DuelRoom = ({
  code,
  invite,
  onInvite,
  onRequeue,
}: {
  code: string | null;
  /** The room this tab last minted: its link must outlive the route change. */
  invite: MintedDuelRoom | null;
  onInvite: (room: MintedDuelRoom) => void;
  onRequeue: () => void;
}) => {
  const { tgUser, initData } = useTelegramIdentity();
  const [session, setSession] = useState<DuelSession | null>(null);
  const [opponent, setOpponent] = useState("");
  const [seed, setSeed] = useState(0);
  const [end, setEnd] = useState<EndFrame | null>(null);
  const [challengeBusy, setChallengeBusy] = useState(false);
  const [queueNote, setQueueNote] = useState<string | null>(null);
  const [shareNote, setShareNote] = useState<DuelShareNote | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [startedAtMs, setStartedAtMs] = useState(0);
  /** Bumped to reopen the queue after a challenge link failed, in place. */
  const [reconnect, setReconnect] = useState(0);

  const connectionRef = useRef<DuelConnection | null>(null);
  const motionRef = useRef<DuelMotion | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const challengingRef = useRef(false);
  /** False once this room is off the page: a mint still in flight must not navigate. */
  const aliveRef = useRef(true);

  const live = session?.kind === "live" && end === null;
  useClosingConfirmation(live);

  useEffect(() => {
    // StrictMode runs setup, cleanup, setup again in development: the body
    // must arm the flag, or the second setup would run with it already false.
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // One socket for this attempt. With no code the queue finds a partner; with
  // a code the socket claims the room and the friend's one join falls back.
  useEffect(() => {
    if (!tgUser) return;

    const motion = createDuelMotion();
    motionRef.current = motion;

    const connection = connectDuel({
      identity: { userId: tgUser, initData },
      code,
      onSnapshot: (snapshot) => {
        motion.push(snapshot, performance.now());
      },
      onEnd: (frame) => {
        setEnd(frame);
      },
      onState: (next) => {
        if (next.kind === "live") {
          setOpponent(next.opponent);
          setSeed(next.seed);
          setStartedAtMs(performance.now());
        }
        setSession(next);
      },
    });
    connectionRef.current = connection;

    return () => {
      connection.close();
      connectionRef.current = null;
      motionRef.current = null;
    };
  }, [tgUser, initData, code, reconnect]);

  // The sky's slot is measured only while it is on the page; a resize re-fits
  // the fixed world into the new box instead of restarting the match.
  useEffect(() => {
    if (!live) return;
    const node = frameRef.current;
    if (!node) return;

    const measure = (): void => {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      setSize((previous) =>
        previous.width === rect.width && previous.height === rect.height
          ? previous
          : { width: rect.width, height: rect.height },
      );
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(node);
    return () => observer?.disconnect();
  }, [live]);

  /** The canvas's read of the snapshot buffer; stable across renders. */
  const readSky = useCallback(
    (nowMs: number): DuelPair | null =>
      motionRef.current?.sample(nowMs) ?? null,
    [],
  );

  const steer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const node = frameRef.current;
      const connection = connectionRef.current;
      if (!node || !connection) return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const fit = fitWorld(rect.width, rect.height);
      connection.sendInput(
        (event.clientX - rect.left - fit.left) / fit.scale,
        (event.clientY - rect.top - fit.top) / fit.scale,
      );
    },
    [],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      event.currentTarget.setPointerCapture(event.pointerId);
      draggingRef.current = true;
      steer(event);
    },
    [steer],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (draggingRef.current) steer(event);
    },
    [steer],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      draggingRef.current = false;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    },
    [],
  );

  /** Leave the duel screen for another surface, hanging up first. */
  const leave = useCallback((hash: string): void => {
    connectionRef.current?.close();
    connectionRef.current = null;
    window.location.hash = hash;
  }, []);

  const cancel = useCallback((): void => {
    haptic.tap();
    leave("#/");
  }, [leave]);

  const solo = useCallback((): void => {
    haptic.tap();
    leave("#/gaali");
  }, [leave]);

  const again = useCallback((): void => {
    haptic.tap();
    if (code) {
      // The room was consumed by the match; the queue is the fresh start.
      leave("#/duel");
      return;
    }
    onRequeue();
  }, [code, leave, onRequeue]);

  /**
   * Mint a challenge link, then open its room and host it.
   *
   * The owner's socket has to claim the room before the link is handed out: if
   * the share sheet opened first, a friend tapping through could reach a room
   * with no host and be told it was closed. So this navigates straight to the
   * waiting screen, whose Share and Copy buttons are taps that keep the user
   * activation the share sheet needs.
   */
  const challenge = useCallback(async (): Promise<void> => {
    if (challengingRef.current || !tgUser) return;
    challengingRef.current = true;
    setChallengeBusy(true);
    setQueueNote(null);
    haptic.tap();

    connectionRef.current?.close();
    connectionRef.current = null;

    try {
      const room = await createChallengeRoom({ userId: tgUser, initData });
      // Hand the room up before navigating: the parent outlives the hash
      // change, so the waiting screen still has the link.
      onInvite(room);
      // A cancel while the mint was in flight leaves the room hostless, not
      // the player dragged back into it.
      if (!aliveRef.current) return;
      window.location.hash = `#/duel/${encodeURIComponent(room.code)}`;
    } catch {
      // The queue socket was left to open the room; reopen it here so the
      // screen keeps the note and can still find a match.
      setQueueNote("The challenge link didn't open. Try again.");
      setReconnect((count) => count + 1);
    } finally {
      challengingRef.current = false;
      setChallengeBusy(false);
    }
  }, [initData, onInvite, tgUser]);

  /** The waiting room's link, from this tab's mint or its reloaded copy. */
  const waitingLink =
    session?.kind === "waiting" ? inviteLinkFor(invite, session.code) : null;

  /** Re-open the share sheet from the waiting room (a tap keeps activation). */
  const shareAgain = async (): Promise<void> => {
    if (!waitingLink) return;
    haptic.tap();
    setShareNote(
      (await shareThroughSheet(waitingLink)) ? null : "share-failed",
    );
  };

  /** Copy the waiting room's link from the waiting room. */
  const copyAgain = async (): Promise<void> => {
    if (!waitingLink) return;
    haptic.tap();
    setShareNote((await copyLink(waitingLink)) ? "copied" : "copy-failed");
  };

  if (!tgUser) {
    return (
      <DuelView
        view={{ kind: "needs-telegram" }}
        onCancel={cancel}
        onSolo={solo}
      />
    );
  }
  if (session === null) return <BootPage />;
  if (session.kind === "needs-telegram") {
    return (
      <DuelView
        view={{ kind: "needs-telegram" }}
        onCancel={cancel}
        onSolo={solo}
      />
    );
  }

  const outcome: DuelOutcome | null = end
    ? end.winner === null
      ? "draw"
      : end.winner === Number(tgUser)
        ? "win"
        : "loss"
    : null;

  let view: DuelViewState;
  if (end && outcome) {
    view = {
      kind: "done",
      outcome,
      opponent,
      durationMs: end.durationMs,
    };
  } else if (session.kind === "live") {
    view = { kind: "live", opponent };
  } else if (session.kind === "waiting") {
    view = {
      kind: "waiting",
      code: session.code,
      expiresAt: session.expiresAt,
      link: waitingLink ?? undefined,
      shareNote: shareNote ?? undefined,
    };
  } else if (session.kind === "lost") {
    view = { kind: "lost", opponent };
  } else if (session.kind === "no-host") {
    const room = session.code !== null;
    view = {
      kind: "no-host",
      note:
        session.note ?? (room ? "The room closed before you joined." : null),
      ...(session.note
        ? { title: "The duel stopped" }
        : room
          ? { title: "The room is closed" }
          : {}),
    };
  } else {
    view = { kind: "queue", challengeBusy, note: queueNote };
  }

  const sky =
    view.kind === "live" ? (
      <div style={{ padding: "0 16px", marginTop: 12 }}>
        <div
          ref={frameRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          style={SKY_FRAME}
        >
          {size.width > 0 && size.height > 0 ? (
            <DuelSky
              read={readSky}
              startedAtMs={startedAtMs}
              seed={seed}
              width={size.width}
              height={size.height}
            />
          ) : null}
        </div>
      </div>
    ) : null;

  return (
    <DuelView
      view={view}
      sky={sky}
      onCancel={cancel}
      onSolo={solo}
      onChallenge={() => void challenge()}
      onShare={() => void shareAgain()}
      onCopy={() => void copyAgain()}
      onAgain={again}
    />
  );
};

/**
 * The duel, played inside the Mini App.
 *
 * The route is the mode: no code asks the queue, a code opens that challenge
 * room (the owner hosts it, a friend joins it). Each attempt is a fresh room
 * component, so a re-queue gets a new socket and a new snapshot buffer.
 */
export default function Duel({ code }: { code: string | null }) {
  const [attempt, setAttempt] = useState(0);
  const [invite, setInvite] = useState<MintedDuelRoom | null>(null);
  const requeue = useCallback((): void => setAttempt((count) => count + 1), []);
  const onInvite = useCallback((room: MintedDuelRoom): void => {
    // The room and its link must survive the hash change into the waiting
    // screen; the parent stays mounted, the room component remounts.
    storeInvite(room);
    setInvite(room);
  }, []);

  return (
    <DuelRoom
      key={`${code ?? "queue"}:${attempt}`}
      code={code}
      invite={invite}
      onInvite={onInvite}
      onRequeue={requeue}
    />
  );
}
