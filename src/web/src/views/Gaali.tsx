import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { Point } from "../../../games/gaalipatam/geometry.js";
import {
  dodgeTarget,
  sampleString,
  stringsCross,
} from "../../../games/gaalipatam/geometry.js";
import {
  fitKite,
  lineTension,
  stepSky,
  type SkyState,
} from "../../../games/gaalipatam/physics.js";
import {
  advanceCrossing,
  scoreRun,
  type RivalKind,
  type RivalState,
} from "../../../games/gaalipatam/rules.js";
import { TUNING } from "../../../games/gaalipatam/tuning.js";
import {
  fetchGaaliBoard,
  finishGaali,
  startGaali,
  type ApiIdentity,
  type GaaliBoardResponse,
  type GaaliCutEvent,
  type GaaliFinishBody,
  type GaaliResult,
  type GaaliTelemetry,
} from "../api";
import { SkeletonRows } from "../components/FeedbackStates";
import { drawSky, type SkyKite, type SkyScene } from "../gaali/draw";
import { plural } from "../format";
import { RequestError } from "../http";
import { haptic, useClosingConfirmation } from "../telegram";
import { useTelegramIdentity } from "../useTelegramIdentity";

/**
 * The Gaali evening.
 *
 * The screen is split in two. `GaaliView` is the pure markup for every state —
 * intro, play, result, errors — so it renders without a browser. The default
 * export is the browser wrapper: it fetches the board, opens and closes the
 * run, and owns the pointer, the canvas and the loop. The loop steps the same
 * shared engine the server does (`stepSky`, `advanceCrossing`, `sampleString`),
 * so the solo evening has one implementation and the HUD score is the rules'
 * own sum, exactly as the server will recompute it on finish.
 *
 * The server owns the score of record. This screen sends cut events and a
 * pointer summary, never a score.
 */

const formatPoints = (value: number): string => value.toLocaleString("en-IN");

/** "1:00" down to "0:00": the evening's clock. */
const formatClock = (remainingMs: number): string => {
  const total = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
};

const noop = (): void => undefined;

/** A first visit has no best score to print. */
const bestLine = (best: number): string =>
  best > 0 ? formatPoints(best) : "No run yet";

/** The caller's place, or the honest absence of one. */
const placeLine = (
  place: { rank: number; players: number } | undefined,
): string =>
  place && place.players > 0 && place.rank <= place.players
    ? `#${place.rank} of ${place.players}`
    : "Not on the board";

const streakLine = (longestStreak: number): string => {
  if (longestStreak > 1) return `${longestStreak} cuts in a row`;
  return longestStreak === 1 ? "One cut" : "None";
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

// The HUD is one grouped three-cell row: cuts, score, evening. The inline
// styles keep the screen inside the four files this task owns; the colours are
// the design system's own tokens, read from the sheet.
const HUD_GROUP: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr 1fr",
  gap: 1,
  overflow: "hidden",
  borderRadius: 8,
  background: "#111417",
  margin: "0 16px",
};

const HUD_CELL: CSSProperties = {
  background: "var(--tg-surface, #212a33)",
  padding: "8px 14px",
};

const HUD_LABEL: CSSProperties = {
  display: "block",
  fontSize: 12,
  lineHeight: "16px",
  color: "var(--tg-secondary, #8794a1)",
};

const HUD_VALUE: CSSProperties = {
  display: "block",
  fontSize: 17,
  fontWeight: 600,
  lineHeight: "24px",
  fontVariantNumeric: "tabular-nums",
};

/** What the pure view draws. */
export type GaaliViewState =
  | {
      kind: "intro";
      /** The caller's best score today, 0 when they have not finished one. */
      best: number;
      /** Evenings left today, when the last finish told us. */
      runsLeft?: number;
      /** Today's board, when it has loaded. */
      board?: readonly GaaliBoardResponse["rows"][number][];
      /** The caller's own place on that board. */
      me?: GaaliBoardResponse["me"];
      /** The caller's user id, so their own row can be marked. */
      you?: number;
    }
  | { kind: "needs-telegram" }
  | {
      kind: "playing";
      /** Every cut so far; the HUD score is the shared rules' sum of them. */
      events: readonly GaaliCutEvent[];
      /** How much of the evening is left, in milliseconds. */
      remainingMs: number;
    }
  | { kind: "done"; result: GaaliResult }
  | {
      kind: "error";
      title: string;
      message: string | null;
      /** The card's one action: retry what failed, or go save a roll first. */
      action: "retry" | "profile";
    };

export interface GaaliViewProps {
  view: GaaliViewState;
  /** An action is in flight: opening or saving the evening. */
  busy?: boolean;
  /** The sky's slot; only the browser wrapper fills it. */
  sky?: ReactNode;
  onStart?: () => void;
  onBoard?: () => void;
  onRetry?: () => void;
  /** The recovery for a player with no saved roll: the profile screen. */
  onProfile?: () => void;
}

/**
 * The evening's markup, without a canvas, a pointer or a browser API.
 *
 * Every state renders on the server, which is what keeps the screen testable
 * and the drawing in one place: the sky arrives through the `sky` slot.
 */
export const GaaliView = ({
  view,
  busy = false,
  sky = null,
  onStart = noop,
  onBoard = noop,
  onRetry = noop,
  onProfile = noop,
}: GaaliViewProps) => {
  if (view.kind === "needs-telegram") {
    return (
      <div className="page">
        <Head title="Gaalipatam" />
        <div className="page-body">
          <div className="form-block">
            <div className="state-block">
              <p className="title">Open this inside Telegram</p>
              <p className="sub">
                The evening is tied to your Telegram account.
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "error") {
    return (
      <div className="page">
        <Head title="Gaalipatam" />
        <div className="page-body">
          <div className="form-block">
            <div className="state-block">
              <p className="title">{view.title}</p>
              <p className="sub">
                {view.message ?? "Check your connection and try again."}
              </p>
            </div>
            {view.action === "profile" ? (
              <button
                type="button"
                className="btn-ink w-full"
                onClick={onProfile}
              >
                Open profile
              </button>
            ) : (
              <button
                type="button"
                className="btn-outline w-full"
                onClick={onRetry}
              >
                Try again
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "done") {
    const { result } = view;
    // A flagged run is off the board, so any rank the read returned belongs to
    // another run and must not be printed as this one's place.
    const ranked =
      !result.flagged && result.rank >= 1 && result.rank <= result.players;
    return (
      <div className="page">
        <Head
          title="Evening done"
          note={`${plural(result.cuts, "cut")}, ${formatPoints(result.score)} points.`}
        />
        <div className="page-body">
          <div className="form-block">
            <div className="profile-group run-result">
              <ResultRow label="Score" value={formatPoints(result.score)} />
              <ResultRow label="Cuts" value={String(result.cuts)} />
              <ResultRow
                label="Best streak"
                value={streakLine(result.longestStreak)}
              />
              <ResultRow
                label="Today"
                value={
                  ranked
                    ? `#${result.rank} of ${result.players}`
                    : "Not on the board"
                }
              />
              <ResultRow label="Runs left" value={String(result.runsLeft)} />
            </div>
            {result.flagged ? (
              <p className="run-notice" style={{ marginTop: 12 }}>
                Flagged for review. This run won&rsquo;t move today&rsquo;s
                board.
              </p>
            ) : null}
            {!ranked && !result.flagged ? (
              <p className="hint-line">
                The day&rsquo;s best three evenings count. This one is scored
                for the record only.
              </p>
            ) : null}
          </div>
          <div className="form-block btn-row">
            <button type="button" className="btn-ink" onClick={onBoard}>
              See the board
            </button>
            <button
              type="button"
              className="btn-outline"
              disabled={busy}
              onClick={onStart}
            >
              Fly again
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (view.kind === "playing") {
    const score = scoreRun(view.events).score;
    const cuts = view.events.length;
    return (
      <div className="page">
        <div className="page-body" style={{ paddingTop: 12 }}>
          <div role="group" aria-label="The evening" style={HUD_GROUP}>
            <div style={HUD_CELL}>
              <span style={HUD_LABEL}>Cuts</span>
              <span style={HUD_VALUE}>{cuts}</span>
            </div>
            <div style={HUD_CELL}>
              <span style={HUD_LABEL}>Score</span>
              <span style={HUD_VALUE}>{formatPoints(score)}</span>
            </div>
            <div style={HUD_CELL}>
              <span style={HUD_LABEL}>Evening</span>
              <span style={HUD_VALUE}>{formatClock(view.remainingMs)}</span>
            </div>
          </div>
          {sky}
          <p className="hint-line" style={{ margin: "10px 16px 0" }}>
            {busy
              ? "Saving the evening..."
              : "Drag anywhere on the sky to steer. Keep the kite moving to saw."}
          </p>
        </div>
      </div>
    );
  }

  const board = view.board ?? [];
  return (
    <div className="page">
      <Head
        title="Gaalipatam"
        note="Sankranti evening. Cut the rivals' strings before the hunter cuts yours."
      />
      <div className="page-body">
        <div className="form-block">
          <div className="profile-group">
            <ResultRow label="Best today" value={bestLine(view.best)} />
            {view.runsLeft !== undefined ? (
              <ResultRow label="Runs left" value={String(view.runsLeft)} />
            ) : null}
            {view.me ? (
              <ResultRow label="Your place" value={placeLine(view.me)} />
            ) : null}
          </div>
          <button
            type="button"
            className="btn-ink w-full mt-4"
            disabled={busy}
            onClick={onStart}
          >
            Fly the evening
          </button>
          {view.runsLeft === 0 ? (
            <p className="hint-line" style={{ margin: "10px 0 0" }}>
              Your three counted evenings are done. Another run plays for fun
              and won&rsquo;t move today&rsquo;s board.
            </p>
          ) : null}
        </div>
        {board.length > 0 ? (
          <section className="tg-section">
            <div className="tg-section-head">
              <h2 className="tg-section-title">Today&rsquo;s board</h2>
              <span className="tg-section-count">
                {plural(board.length, "player")}
              </span>
            </div>
            <ol className="tg-group" aria-label="Today's Gaalipatam board">
              {board.map((row, index) => (
                <li
                  key={row.userId}
                  className={`tg-row${row.userId === view.you ? " tg-row--me" : ""}`}
                >
                  <span className="tg-rank-badge">{index + 1}</span>
                  <span className="tg-row__body">
                    <span className="tg-row__title">{row.name}</span>
                    <span className="tg-row__sub">
                      {plural(row.cuts, "cut")}
                    </span>
                  </span>
                  <span className="tg-row__score">
                    {formatPoints(row.score)}
                  </span>
                </li>
              ))}
            </ol>
            <p className="hint-line" style={{ margin: "10px 16px 0" }}>
              The best run of the day counts. Three evenings a day.
            </p>
          </section>
        ) : null}
      </div>
    </div>
  );
};

// ---------- the sky canvas ----------

export interface SkyCanvasProps {
  state: SkyScene;
  width: number;
  height: number;
}

/**
 * The sky on the page, painted every frame from the live scene.
 *
 * Only the browser wrapper renders this, so the pure view stays
 * server-renderable. The scene object is the one the loop mutates: the canvas
 * paints each animation frame instead of pushing a React render per frame.
 */
export const SkyCanvas = ({ state, width, height }: SkyCanvasProps) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ratio = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    let raf = 0;
    const paint = (): void => {
      drawSky(ctx, state, width, height);
      raf = requestAnimationFrame(paint);
    };
    raf = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(raf);
  }, [state, width, height]);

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

// ---------- the solo evening's world ----------

/**
 * One rival kite: the sky renders it straight from this record, so the phase
 * the crossing tested is the phase the canvas paints.
 */
interface SoloRival extends SkyKite {
  id: string;
  kind: RivalKind;
  /** Where on the terrace its string rises, as a fraction of the sky's width. */
  slot: number;
  rival: RivalState;
  /** The hunter's own saw on the player's line; null for every other kite. */
  attack: RivalState | null;
  /** How long the kite may not be crossed again, in round milliseconds. */
  restUntilMs: number;
  /** When this crossing began, or null while the strings are apart. */
  crossedSinceMs: number | null;
}

/** Everything the solo evening's loop simulates, all in CSS pixels. */
interface SoloWorld {
  width: number;
  height: number;
  sky: SkyState;
  /** The player's kite, as the scene draws it. */
  player: SkyKite;
  target: Point;
  rivals: SoloRival[];
  hunter: SoloRival | null;
  hunterUp: boolean;
  /** The third rival has gone up; the sky starts with two. */
  thirdUp: boolean;
  /** How many kites have gone up, for ids and for the rival labels. */
  spawned: number;
  startedAtMs: number;
  lastElapsedMs: number;
  elapsedMs: number;
  events: GaaliCutEvent[];
  holds: number[];
  samples: number;
  /** A replacement kite's wait between cuts; ascending round times. */
  returns: number[];
  /** The hunter won the race; the evening is over. */
  over: boolean;
  scene: SkyScene;
}

/** The four places on the terrace a rival's string may rise from. */
const RIVAL_SLOTS = [0.2, 0.34, 0.66, 0.8] as const;

/**
 * The sustained cut rate the server treats as superhuman, in milliseconds per
 * cut: the session flags a round faster than one cut per this interval.
 */
const HONEST_CUT_INTERVAL_MS = 1_600;

/**
 * How long a cut rival's replacement waits before it goes up.
 *
 * The sky holds up to `rivalsMax` lines, and the third goes up on the first
 * snap, so a perfect evening can have three lines cycling. Each line pays a
 * cut plus this wait per cycle, so the wait must keep even that pace under the
 * server's honest cut rate: each line's cycle (this wait plus at least the
 * 550 ms shortest cut) averages one cut per 1 800 ms over three lines, and even
 * the initial burst lands at most 35 cuts in the minute, under the 37 the
 * server allows before it flags `cut_rate`. An honest evening is never excluded
 * from the board by the anti-cheat pacing.
 */
export const RIVAL_RETURN_MS =
  HONEST_CUT_INTERVAL_MS * TUNING.rivalsMax;

/**
 * Whether another line may go up: the sky starts at `rivalsStart` and holds
 * `rivalsMax`, so the third kite is the only extra one.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const canSpawnReplacement = (up: number): boolean =>
  up < TUNING.rivalsMax;

/** The most one frame may step the simulation; a backgrounded tab costs no play. */
const MAX_STEP_MS = 50;

/** How far below a kite the hunter aims, to lay its string across the player's. */
const HUNT_OFFSET = 70;

/**
 * The speed the hunter saws at, in pixels per second.
 *
 * A kite that has caught up with its target has almost no velocity, and the
 * shared strain rule reads a stopped saw as no saw: the hunter would sit
 * beside a still player's line and never bite. The hunter is always working
 * its line, so its own saw keeps at least this speed; a player who moves
 * faster than it wins the race and cuts the hunter for 250 instead.
 */
const HUNTER_SAW_SPEED = 200;

/**
 * How fast a rival's and the hunter's string sway, in milliseconds per unit of
 * phase; the player's string uses the rate the duel judges at too, so it lives
 * in TUNING.
 */
const RIVAL_SWAY_MS = 700;
const HUNTER_SWAY_MS = 680;

/** The hunter's string rises slightly out of step with the rivals'. */
const HUNTER_SWAY_OFFSET = 0.5;

/**
 * The sway phase of every string for one frame.
 *
 * The crossing test samples the strings at exactly these phases, and the
 * canvas paints them from the same values (stamped onto `SkyKite.phase`), so a
 * grazing cross the rules score is the cross the player sees.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const stringPhases = (
  elapsedMs: number,
  rivalSlots: readonly number[],
  hasHunter: boolean,
): { player: number; rivals: number[]; hunter: number | null } => ({
  player: elapsedMs / TUNING.playerSwayMs,
  rivals: rivalSlots.map((slot) => elapsedMs / RIVAL_SWAY_MS + slot),
  hunter: hasHunter ? elapsedMs / HUNTER_SWAY_MS + HUNTER_SWAY_OFFSET : null,
});

const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

/** The terrace line the strings are tied to. */
const anchorY = (height: number): number => height - 4;

/** A new kite, drifting from the middle of the sky toward its anchor. */
const newSky = (width: number, height: number, anchor: Point): SkyState => {
  const start = { x: anchor.x, y: height * 0.45 };
  return {
    width,
    height,
    kite: { x: start.x, y: start.y, vx: 0, vy: 0 },
    target: { ...start },
    wind: 0,
    gustDir: 1,
    nextGustAt: TUNING.gustEveryMs[0],
    gustUntil: 0,
  };
};

/**
 * Re-fit one kite's world to a new size.
 *
 * A resize is not a new round: what is on screen is scaled into the new
 * bounds, then the kite and its target are clamped inside the sky, exactly as
 * a dragged kite is. The velocity is kept, so the flight continues.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const resizeSky = (
  sky: SkyState,
  width: number,
  height: number,
): void => {
  const scaleX = sky.width > 0 ? width / sky.width : 1;
  const scaleY = sky.height > 0 ? height / sky.height : 1;
  sky.kite.x *= scaleX;
  sky.kite.y *= scaleY;
  sky.target.x *= scaleX;
  sky.target.y *= scaleY;
  sky.width = width;
  sky.height = height;
  fitKite(sky.kite, width, height);
  const { margin, floorRatio } = TUNING.bounds;
  sky.target.x = clamp(sky.target.x, margin, width - margin);
  sky.target.y = clamp(sky.target.y, margin, height * floorRatio);
};

/** Keep the scene's kite list in step with the rivals that are up. */
const syncScene = (world: SoloWorld): void => {
  world.scene.player = world.player;
  world.scene.rivals = world.rivals;
  world.scene.hunter = world.hunter;
};

/** Scale everything on the sky into a new world size, then clamp it. */
const resizeWorld = (world: SoloWorld, width: number, height: number): void => {
  if (width <= 0 || height <= 0) return;
  if (world.width === width && world.height === height) return;

  const scaleX = world.width > 0 ? width / world.width : 1;
  const scaleY = world.height > 0 ? height / world.height : 1;
  resizeSky(world.sky, width, height);
  world.player.anchor = { x: width / 2, y: anchorY(height) };
  world.target = {
    x: clamp(
      world.target.x * scaleX,
      TUNING.bounds.margin,
      width - TUNING.bounds.margin,
    ),
    y: clamp(
      world.target.y * scaleY,
      TUNING.bounds.margin,
      height * TUNING.bounds.floorRatio,
    ),
  };
  for (const rival of world.rivals) {
    rival.anchor = { x: width * rival.slot, y: anchorY(height) };
    resizeSky(rival.sky, width, height);
  }
  if (world.hunter) {
    world.hunter.anchor = { x: width * world.hunter.slot, y: anchorY(height) };
    resizeSky(world.hunter.sky, width, height);
  }
  world.width = width;
  world.height = height;
  syncScene(world);
};

/** The next free place on the terrace, farthest from the kites already up. */
const freeSlot = (world: SoloWorld): number => {
  const taken = [
    ...world.rivals.map((rival) => rival.anchor.x),
    ...(world.hunter ? [world.hunter.anchor.x] : []),
  ];
  let bestSlot: number = RIVAL_SLOTS[0];
  let bestGap = -1;
  for (const slot of RIVAL_SLOTS) {
    const x = world.width * slot;
    const gap =
      taken.length === 0
        ? world.width
        : Math.min(...taken.map((other) => Math.abs(other - x)));
    if (gap > bestGap) {
      bestGap = gap;
      bestSlot = slot;
    }
  }
  return bestSlot;
};

/** Every second kite is a fast one; the label is the one the rules score. */
const nextKind = (world: SoloWorld): RivalKind =>
  world.spawned % 2 === 0 ? "rival" : "fast";

const spawnRival = (world: SoloWorld, kind: RivalKind): void => {
  world.spawned += 1;
  const slot = freeSlot(world);
  const anchor = { x: world.width * slot, y: anchorY(world.height) };
  const id = `${kind}-${world.spawned}`;
  world.rivals.push({
    id,
    kind,
    slot,
    anchor,
    sky: newSky(world.width, world.height, anchor),
    phase: 0,
    rival: { id, kind, strain: 0, escape: 0, dodge: null },
    attack: null,
    restUntilMs: 0,
    crossedSinceMs: null,
  });
  syncScene(world);
};

/** The hunter goes up opposite the player's kite and stays for the evening. */
const spawnHunter = (world: SoloWorld): void => {
  world.spawned += 1;
  // The hunter takes the terrace place no other string is using, so its line
  // starts from its own spool rather than on top of a rival's.
  const slot = freeSlot(world);
  const anchor = { x: world.width * slot, y: anchorY(world.height) };
  const id = `hunter-${world.spawned}`;
  world.hunter = {
    id,
    kind: "hunter",
    slot,
    anchor,
    sky: newSky(world.width, world.height, anchor),
    phase: 0,
    rival: { id, kind: "hunter", strain: 0, escape: 0, dodge: null },
    attack: {
      id: `${id}-line`,
      kind: "hunter",
      strain: 0,
      escape: 0,
      dodge: null,
    },
    restUntilMs: 0,
    crossedSinceMs: null,
  };
  world.hunterUp = true;
  syncScene(world);
};

/** Open the sky: the player in the middle, two rival strings up. */
const createWorld = (width: number, height: number): SoloWorld => {
  const anchor = { x: width / 2, y: anchorY(height) };
  const sky = newSky(width, height, anchor);
  const player: SkyKite = { anchor, sky, phase: 0 };
  const world: SoloWorld = {
    width,
    height,
    sky,
    player,
    target: { ...sky.target },
    rivals: [],
    hunter: null,
    hunterUp: false,
    thirdUp: false,
    spawned: 0,
    startedAtMs: performance.now(),
    lastElapsedMs: 0,
    elapsedMs: 0,
    events: [],
    holds: [],
    samples: 0,
    returns: [],
    over: false,
    scene: {
      player,
      rivals: [],
      hunter: null,
      hunterStrain: null,
      nowMs: 0,
      gusting: false,
      gustInMs: TUNING.gustEveryMs[0],
    },
  };
  spawnRival(world, nextKind(world));
  spawnRival(world, nextKind(world));
  return world;
};

const meanOf = (values: readonly number[]): number =>
  values.length === 0
    ? 0
    : values.reduce((sum, value) => sum + value, 0) / values.length;

const sdOf = (values: readonly number[]): number => {
  if (values.length < 2) return 0;
  const mean = meanOf(values);
  const variance =
    values.reduce((sum, value) => sum + (value - mean) ** 2, 0) /
    (values.length - 1);
  return Math.sqrt(variance);
};

const telemetryOf = (world: SoloWorld): GaaliTelemetry => ({
  samples: world.samples,
  holdMeanMs: meanOf(world.holds),
  holdSdMs: sdOf(world.holds),
});

/**
 * Record one cut: the strain captured before the cutting step (never the
 * clamped post-step 1), stamped strictly inside the round and in order.
 */
const recordCut = (
  world: SoloWorld,
  rival: SoloRival,
  held: number,
  elapsedMs: number,
): void => {
  const previous = world.events[world.events.length - 1];
  const atMs = Math.max(
    Math.round(elapsedMs),
    previous ? previous.atMs + 1 : 0,
  );
  if (atMs > TUNING.roundMs) return;
  if (rival.crossedSinceMs !== null) {
    world.holds.push(Math.round(elapsedMs - rival.crossedSinceMs));
    rival.crossedSinceMs = null;
  }
  world.events.push({
    atMs,
    rivalId: rival.id,
    kind: rival.kind,
    strainHeld: held,
  });
};

/** Where an un-crossed rival drifts: a slow wander near its own anchor. */
const rivalFlightTarget = (world: SoloWorld, rival: SoloRival): Point => {
  const { margin, floorRatio } = TUNING.bounds;
  if (rival.rival.dodge && world.elapsedMs < rival.restUntilMs) {
    return rival.rival.dodge;
  }
  const pace = rival.kind === "fast" ? 1.5 : 1;
  const seconds = (world.elapsedMs / 1000) * pace;
  return {
    x: clamp(
      rival.anchor.x +
        Math.sin(seconds * 0.7 + rival.slot * 11) * world.width * 0.18,
      margin,
      world.width - margin,
    ),
    y: clamp(
      world.height * (0.36 + 0.2 * Math.sin(seconds * 0.9 + rival.slot * 7)),
      margin,
      world.height * floorRatio,
    ),
  };
};

/**
 * Advance the solo evening by one frame.
 *
 * The player's sky is stepped first, so it schedules any gust; every rival
 * then reads the same gust window, which is what makes one weather on the
 * whole sky. While a rival's string crosses the player's, the shared rules
 * build the strain the player is sawing into it and the escape it is fighting
 * free with; the first gauge to fill decides the crossing. The hunter has a
 * second race on the player's own line: if its saw fills first, the evening
 * ends on the spot.
 */
const stepWorld = (world: SoloWorld, dtMs: number): void => {
  const elapsed = world.elapsedMs;
  const { margin, floorRatio } = TUNING.bounds;
  const boundY = world.height * floorRatio;

  world.sky.target = world.target;
  stepSky(world.sky, dtMs, elapsed, Math.random);

  const gusting = elapsed < world.sky.gustUntil;
  const playerSpeed = Math.hypot(world.sky.kite.vx, world.sky.kite.vy);
  const playerTension = lineTension(
    world.player.anchor,
    world.sky.kite,
    world.sky.wind,
    world.height,
  );

  const shareWeather = (sky: SkyState): void => {
    sky.gustUntil = world.sky.gustUntil;
    sky.gustDir = world.sky.gustDir;
    sky.nextGustAt = world.sky.nextGustAt;
    stepSky(sky, dtMs, elapsed, Math.random);
  };

  for (const rival of world.rivals) {
    rival.sky.target = rivalFlightTarget(world, rival);
    shareWeather(rival.sky);
  }

  if (world.hunter) {
    const hunter = world.hunter;
    const side = hunter.anchor.x < world.player.anchor.x ? 1 : -1;
    hunter.sky.target = {
      x: clamp(
        world.sky.kite.x + side * HUNT_OFFSET,
        margin,
        world.width - margin,
      ),
      y: clamp(world.sky.kite.y + 40, margin, boundY),
    };
    shareWeather(hunter.sky);
  }

  // The hunter goes up at twenty-five seconds.
  if (!world.hunterUp && elapsed >= TUNING.hunterAtMs) spawnHunter(world);

  // A replacement kite goes up a moment after its line snaps, until the sky
  // holds `rivalsMax` lines.
  if (
    world.returns.length > 0 &&
    elapsed >= world.returns[0] &&
    canSpawnReplacement(world.rivals.length)
  ) {
    world.returns.shift();
    spawnRival(world, nextKind(world));
  }

  // Stamp every string's sway once per frame. The crossing below samples at
  // these values and the canvas paints from them, so the rule and the picture
  // can never disagree about where a string is.
  const phases = stringPhases(
    elapsed,
    world.rivals.map((rival) => rival.slot),
    world.hunter !== null,
  );
  world.player.phase = phases.player;
  world.rivals.forEach((rival, index) => {
    rival.phase = phases.rivals[index] ?? phases.player;
  });
  if (world.hunter && phases.hunter !== null) {
    world.hunter.phase = phases.hunter;
  }

  const playerString = sampleString(
    world.player.anchor,
    world.sky.kite,
    playerTension,
    world.player.phase,
    TUNING.stringSamples,
  );

  for (const rival of [...world.rivals]) {
    const tension = lineTension(
      rival.anchor,
      rival.sky.kite,
      rival.sky.wind,
      world.height,
    );
    const crossed =
      stringsCross(
        playerString,
        sampleString(
          rival.anchor,
          rival.sky.kite,
          tension,
          rival.phase,
          TUNING.stringSamples,
        ),
      ) !== null;
    const engaged = crossed && elapsed >= rival.restUntilMs;

    if (engaged) {
      if (rival.crossedSinceMs === null) rival.crossedSinceMs = elapsed;
      const held = rival.rival.strain; // R14: the strain before the cutting step
      const outcome = advanceCrossing(rival.rival, {
        dtMs,
        speed: playerSpeed,
        tension: playerTension,
        gusting,
        elapsedMs: elapsed,
        aggressive: false,
      });
      if (outcome === "cut") {
        recordCut(world, rival, held, elapsed);
        world.rivals = world.rivals.filter((other) => other !== rival);
        world.returns.push(elapsed + RIVAL_RETURN_MS);
        // A snap draws the third line up. It goes up once, on the first cut,
        // so the evening builds from two rivals to at most `rivalsMax`.
        if (!world.thirdUp && canSpawnReplacement(world.rivals.length)) {
          world.thirdUp = true;
          spawnRival(world, nextKind(world));
        }
        haptic.tap();
        syncScene(world);
        continue;
      }
      if (outcome === "escaped") {
        rival.rival.dodge = dodgeTarget(
          { anchor: world.player.anchor, kite: world.sky.kite },
          { anchor: rival.anchor, kite: rival.sky.kite },
        );
        rival.restUntilMs = elapsed + TUNING.dodgeMs;
        if (rival.crossedSinceMs !== null) {
          world.holds.push(Math.round(elapsed - rival.crossedSinceMs));
          rival.crossedSinceMs = null;
        }
      }
    } else if (rival.crossedSinceMs !== null) {
      // The line slipped off: the race starts over from nothing.
      world.holds.push(Math.round(elapsed - rival.crossedSinceMs));
      rival.crossedSinceMs = null;
      rival.rival.strain = 0;
      rival.rival.escape = 0;
    }

    if (rival.restUntilMs > 0 && elapsed >= rival.restUntilMs) {
      rival.rival.dodge = null;
      rival.restUntilMs = 0;
    }
  }

  const hunter = world.hunter;
  if (hunter) {
    const tension = lineTension(
      hunter.anchor,
      hunter.sky.kite,
      hunter.sky.wind,
      world.height,
    );
    const crossed =
      stringsCross(
        playerString,
        sampleString(
          hunter.anchor,
          hunter.sky.kite,
          tension,
          hunter.phase,
          TUNING.stringSamples,
        ),
      ) !== null;
    const engaged = crossed && elapsed >= hunter.restUntilMs;

    if (engaged) {
      if (hunter.crossedSinceMs === null) hunter.crossedSinceMs = elapsed;
      const held = hunter.rival.strain; // R14: the strain before the cutting step
      const sawing = advanceCrossing(hunter.rival, {
        dtMs,
        speed: playerSpeed,
        tension: playerTension,
        gusting,
        elapsedMs: elapsed,
        aggressive: true,
      });
      const hunterSpeed = Math.hypot(hunter.sky.kite.vx, hunter.sky.kite.vy);
      const hunting = hunter.attack
        ? advanceCrossing(hunter.attack, {
            dtMs,
            speed: Math.max(hunterSpeed, HUNTER_SAW_SPEED),
            tension,
            gusting,
            elapsedMs: elapsed,
            aggressive: false,
          })
        : "hold";

      if (hunting === "cut") {
        // The hunter wins the race: the player's line snaps, evening over.
        if (hunter.crossedSinceMs !== null) {
          world.holds.push(Math.round(elapsed - hunter.crossedSinceMs));
          hunter.crossedSinceMs = null;
        }
        world.over = true;
      } else if (sawing === "cut") {
        recordCut(world, hunter, held, elapsed);
        world.hunter = null;
        haptic.tap();
        syncScene(world);
      } else if (sawing === "escaped") {
        hunter.rival.dodge = dodgeTarget(
          { anchor: world.player.anchor, kite: world.sky.kite },
          { anchor: hunter.anchor, kite: hunter.sky.kite },
        );
        hunter.restUntilMs = elapsed + TUNING.dodgeMs;
        if (hunter.crossedSinceMs !== null) {
          world.holds.push(Math.round(elapsed - hunter.crossedSinceMs));
          hunter.crossedSinceMs = null;
        }
      } else if (hunting === "escaped") {
        // The hunter breaks its own saw off for a moment.
        hunter.restUntilMs = elapsed + TUNING.dodgeMs;
      }
    } else if (hunter.crossedSinceMs !== null) {
      world.holds.push(Math.round(elapsed - hunter.crossedSinceMs));
      hunter.crossedSinceMs = null;
      hunter.rival.strain = 0;
      hunter.rival.escape = 0;
      if (hunter.attack) {
        hunter.attack.strain = 0;
        hunter.attack.escape = 0;
      }
    }

    if (hunter.restUntilMs > 0 && elapsed >= hunter.restUntilMs) {
      hunter.rival.dodge = null;
      hunter.restUntilMs = 0;
    }
  }

  world.scene.nowMs = elapsed;
  world.scene.gusting = gusting;
  world.scene.gustInMs = Math.max(0, world.sky.nextGustAt - elapsed);
  world.scene.hunterStrain = world.hunter?.attack?.strain ?? null;
};

// ---------- the browser wrapper ----------

/** The action a failed state retries when the player taps "Try again". */
type RetryKind = "boot" | "start" | "finish";

type Phase =
  | { kind: "boot" }
  | { kind: "intro" }
  | { kind: "playing" }
  | { kind: "done"; result: GaaliResult }
  /** The start call refused: the player has no saved roll to play with. */
  | { kind: "needs-roll" }
  | {
      kind: "error";
      title: string;
      message: string | null;
      retry: RetryKind;
    };

/**
 * The sky's height: what the screen has left under the HUD.
 *
 * The shell's band, tab rail and safe areas are subtracted from the stable
 * viewport, so on a phone the sky, the HUD and the hint all fit without the
 * page scrolling under the finger mid-drag. `--tg-viewport-stable-height` is
 * unset today, so `100dvh` is the height in practice.
 */
const SKY_HEIGHT =
  "clamp(300px, calc(var(--tg-viewport-stable-height, 100dvh) - 250px - var(--tg-safe-top, 0px) - var(--tg-safe-bottom, 0px)), 620px)";

/**
 * The evening, played inside the Mini App.
 *
 * The board opens the screen and gives way to the sky; the loop runs on the
 * wrapper's refs and pushes only the HUD's figures through React, so a frame
 * never re-renders the page. A finished run is closed through the API, which
 * is the score of record; leaving mid-run abandons it unclosed.
 */
export default function Gaali() {
  const { tgUser, initData } = useTelegramIdentity();
  const [phase, setPhase] = useState<Phase>({ kind: "boot" });
  const [board, setBoard] = useState<GaaliBoardResponse | null>(null);
  const [runsLeft, setRunsLeft] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [scene, setScene] = useState<SkyScene | null>(null);
  const [hud, setHud] = useState<{
    events: GaaliCutEvent[];
    remainingMs: number;
  }>({ events: [], remainingMs: TUNING.roundMs });

  const identityRef = useRef<ApiIdentity>({});
  const worldRef = useRef<SoloWorld | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const runRef = useRef(0);
  const draggingRef = useRef(false);
  const startingRef = useRef(false);
  const finishingRef = useRef(false);
  /** The last report, so a failed save can be retried exactly. */
  const payloadRef = useRef<GaaliFinishBody | null>(null);
  const hudRef = useRef({
    seconds: Math.ceil(TUNING.roundMs / 1000),
    cuts: 0,
  });

  useEffect(() => {
    identityRef.current = { userId: tgUser ?? undefined, initData };
  }, [tgUser, initData]);

  useClosingConfirmation(phase.kind === "playing");

  const refreshBoard = useCallback(async (): Promise<void> => {
    try {
      setBoard(await fetchGaaliBoard(identityRef.current));
    } catch {
      // The finish itself is saved; the intro keeps the board it had.
    }
  }, []);

  // The board opens the screen: it carries today's best and the caller's
  // place. A failed read leaves the standard retry card, never a dead page.
  useEffect(() => {
    if (!tgUser) return;
    const controller = new AbortController();
    fetchGaaliBoard({ userId: tgUser, initData }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setBoard(res);
        setPhase({ kind: "intro" });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setPhase({
          kind: "error",
          title: "The evening didn't load",
          message: null,
          retry: "boot",
        });
      });
    return () => controller.abort();
  }, [tgUser, initData, attempt]);

  const sendFinish = useCallback(
    async (payload: GaaliFinishBody): Promise<void> => {
      setBusy(true);
      try {
        const res = await finishGaali(identityRef.current, payload);
        setRunsLeft(res.result.runsLeft);
        setPhase({ kind: "done", result: res.result });
        void refreshBoard();
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) {
          // A retry of a save that already landed: the run is scored, not lost.
          setPhase({ kind: "intro" });
          void refreshBoard();
          return;
        }
        setPhase({
          kind: "error",
          title: "The evening didn't save",
          message: error instanceof RequestError ? error.message : null,
          retry: "finish",
        });
      } finally {
        setBusy(false);
      }
    },
    [refreshBoard],
  );

  const finishRound = useCallback(
    (world: SoloWorld): void => {
      if (finishingRef.current) return;
      finishingRef.current = true;
      const payload: GaaliFinishBody = {
        runId: runRef.current,
        events: world.events.slice(),
        telemetry: telemetryOf(world),
      };
      payloadRef.current = payload;
      void sendFinish(payload).finally(() => {
        finishingRef.current = false;
      });
    },
    [sendFinish],
  );

  const start = useCallback(async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    haptic.tap();
    setBusy(true);
    try {
      const res = await startGaali(identityRef.current);
      if (res.state === "needs-roll") {
        setPhase({ kind: "needs-roll" });
        return;
      }
      runRef.current = res.runId;
      hudRef.current = { seconds: Math.ceil(TUNING.roundMs / 1000), cuts: 0 };
      setHud({ events: [], remainingMs: TUNING.roundMs });
      setScene(null);
      setPhase({ kind: "playing" });
    } catch (error) {
      setPhase({
        kind: "error",
        title: "The evening didn't start",
        message: error instanceof RequestError ? error.message : null,
        retry: "start",
      });
    } finally {
      startingRef.current = false;
      setBusy(false);
    }
  }, []);

  const syncHud = useCallback((world: SoloWorld): void => {
    const remainingMs = Math.max(0, TUNING.roundMs - world.elapsedMs);
    const seconds = Math.ceil(remainingMs / 1000);
    if (
      seconds === hudRef.current.seconds &&
      world.events.length === hudRef.current.cuts
    ) {
      return;
    }
    hudRef.current = { seconds, cuts: world.events.length };
    setHud({ events: world.events.slice(), remainingMs });
  }, []);

  // The loop lives only while the evening is being played. It starts once the
  // sky's frame is on the page, measures it, and re-fits the world on resize.
  useEffect(() => {
    if (phase.kind !== "playing") return;
    const node = frameRef.current;
    if (!node) return;

    const rect = node.getBoundingClientRect();
    const width =
      rect.width > 0 ? rect.width : Math.min(720, window.innerWidth) - 32;
    const height = rect.height > 0 ? rect.height : 320;
    const world = createWorld(width, height);
    worldRef.current = world;
    setScene(world.scene);
    setSize({ width, height });

    const fit = (): void => {
      const box = node.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      setSize((previous) =>
        previous.width === box.width && previous.height === box.height
          ? previous
          : { width: box.width, height: box.height },
      );
      resizeWorld(world, box.width, box.height);
    };
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(node);

    let raf = 0;
    const tick = (now: number): void => {
      const elapsed = now - world.startedAtMs;
      if (elapsed >= TUNING.roundMs) {
        finishRound(world);
        return;
      }
      const dt = Math.min(
        MAX_STEP_MS,
        Math.max(0, elapsed - world.lastElapsedMs),
      );
      world.lastElapsedMs = elapsed;
      world.elapsedMs = elapsed;
      stepWorld(world, dt);
      syncHud(world);
      if (world.over) {
        finishRound(world);
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      worldRef.current = null;
      setScene(null);
    };
  }, [phase.kind, finishRound, syncHud]);

  const steer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const world = worldRef.current;
      const node = frameRef.current;
      if (!world || !node) return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const { margin, floorRatio } = TUNING.bounds;
      world.target = {
        x: clamp(event.clientX - rect.left, margin, world.width - margin),
        y: clamp(event.clientY - rect.top, margin, world.height * floorRatio),
      };
      world.samples += 1;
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

  const goBoard = useCallback((): void => {
    haptic.tap();
    setPhase({ kind: "intro" });
    void refreshBoard();
  }, [refreshBoard]);

  /** A player with no saved roll saves one on the profile, then comes back. */
  const goProfile = useCallback((): void => {
    haptic.select();
    window.location.hash = "#/";
  }, []);

  const retry = useCallback((): void => {
    if (phase.kind !== "error") return;
    if (phase.retry === "boot") {
      setPhase({ kind: "boot" });
      setAttempt((count) => count + 1);
      return;
    }
    if (phase.retry === "start") {
      void start();
      return;
    }
    const payload = payloadRef.current;
    if (payload) void sendFinish(payload);
  }, [phase, start, sendFinish]);

  if (!tgUser) {
    return <GaaliView view={{ kind: "needs-telegram" }} />;
  }

  if (phase.kind === "boot") {
    return (
      <div className="page">
        <Head title="Gaalipatam" />
        <div className="page-body">
          <div className="form-block">
            <SkeletonRows rows={4} />
          </div>
        </div>
      </div>
    );
  }

  const sky =
    phase.kind === "playing" ? (
      <div style={{ padding: "0 16px", marginTop: 12 }}>
        <div
          ref={frameRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          style={{
            position: "relative",
            width: "100%",
            height: SKY_HEIGHT,
            overflow: "hidden",
            borderRadius: 8,
            background: "#111417",
            touchAction: "none",
            cursor: "crosshair",
          }}
        >
          {scene !== null && size.width > 0 && size.height > 0 ? (
            <SkyCanvas state={scene} width={size.width} height={size.height} />
          ) : null}
        </div>
      </div>
    ) : null;

  let view: GaaliViewState;
  if (phase.kind === "playing") {
    view = {
      kind: "playing",
      events: hud.events,
      remainingMs: hud.remainingMs,
    };
  } else if (phase.kind === "done") {
    view = { kind: "done", result: phase.result };
  } else if (phase.kind === "intro") {
    view = {
      kind: "intro",
      best: bestOf(board, tgUser),
      runsLeft,
      board: board?.rows,
      me: board?.me,
      you: Number(tgUser),
    };
  } else if (phase.kind === "needs-roll") {
    view = {
      kind: "error",
      title: "Save your roll to play",
      message: "The evening needs your saved roll number and section.",
      action: "profile",
    };
  } else {
    view = {
      kind: "error",
      title: phase.title,
      message: phase.message,
      action: "retry",
    };
  }

  return (
    <GaaliView
      view={view}
      busy={busy}
      sky={sky}
      onStart={() => void start()}
      onBoard={goBoard}
      onRetry={retry}
      onProfile={goProfile}
    />
  );
}

/** The caller's own best on today's board, or 0 when they have no clean run. */
const bestOf = (board: GaaliBoardResponse | null, tgUser: string): number => {
  if (!board) return 0;
  const userId = Number(tgUser);
  return board.rows.reduce(
    (best, row) => (row.userId === userId ? Math.max(best, row.score) : best),
    0,
  );
};
