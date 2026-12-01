import { sampleString, stringsCross, type Point } from "./geometry.js";
import { lineTension, stepSky, type SkyState } from "./physics.js";
import { advanceCrossing, type RivalState } from "./rules.js";
import { TUNING } from "./tuning.js";

/**
 * One duel's server side: two kites in one sky, and the verdict.
 *
 * The duel is resolved here, not reported by a client. A player may only aim
 * a kite (`setDuelTarget`); the flight, the string sway and the strain race
 * all come out of the same engine the solo evening uses, so a cut cannot be
 * faked. Both kites fly in one weather: the first player's sky schedules a
 * gust from the duel's seed and the second is handed that same gust window
 * before it steps, so neither kite can see a wind the other does not. The
 * first line to snap wins; the clock running out with both lines whole is a
 * draw.
 */

/** One end of the terrace: a player's anchor, their kite, and their saw on the other line. */
export interface DuelPlayer {
  id: number;
  anchor: Point;
  sky: SkyState;
  /** The opponent's line, as this player's saw builds it toward a cut. */
  rival: RivalState;
}

/** A server-run duel: both players, the seed of their weather, and the verdict. */
export interface DuelState {
  width: number;
  height: number;
  seed: number;
  startedAt: number;
  endsAt: number;
  players: [DuelPlayer, DuelPlayer];
  status: "live" | "done";
  winnerId: number | null;
  cutAt: number | null;
}

/** Where the two players stand along the terrace, as fractions of its width. */
const ANCHOR_ONE_X = 0.2;
const ANCHOR_TWO_X = 0.8;

/** How far above the bottom edge the terrace line runs, in pixels: the solo evening's line. */
const TERRACE_INSET = 4;

/** Where both kites go up, as a fraction of the height: above their own anchor. */
const KITE_START_Y = 0.45;

/** How fast a duel string sways, in milliseconds per unit of phase. */
const SWAY_MS = 620;

/** How many segments a judging string is sampled into, as the solo evening does. */
const STRING_SAMPLES = 16;

/** Keep a value between two bounds. */
const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

/**
 * The draws a gust start consumes, direction then interval, in [0, 1).
 *
 * `stepSky` asks for both only when a gust begins. Seeding a short generator
 * from the duel's seed and the gust's slot in the schedule, rather than
 * keeping a generator alive between ticks, keeps a duel a pure function of its
 * state: the same seed replays the same weather, and no random source lives
 * outside the state or is shared between the two skies.
 */
const gustRandom = (seed: number, scheduledAt: number): (() => number) => {
  let state = (seed + Math.round(scheduledAt)) >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
};

/** One tick's read of a player's line: how fast the kite saws, how taut, and its curve. */
interface LineRead {
  speed: number;
  tension: number;
  points: Point[];
}

/**
 * Sample a player's string the way the solo evening judges it.
 *
 * The speed is the kite's own, so a still kite cannot saw, and the tension is
 * read from the line's payout, so a slack one cannot bite either.
 */
const readLine = (player: DuelPlayer, phase: number): LineRead => {
  const { anchor, sky } = player;
  const tension = lineTension(anchor, sky.kite, sky.wind, sky.height);
  return {
    speed: Math.hypot(sky.kite.vx, sky.kite.vy),
    tension,
    points: sampleString(anchor, sky.kite, tension, phase, STRING_SAMPLES),
  };
};

/** A player at the starting line: a kite poised above their own anchor. */
const newPlayer = (
  id: number,
  opponentId: number,
  anchor: Point,
  width: number,
  height: number,
): DuelPlayer => {
  const kite = { x: anchor.x, y: height * KITE_START_Y, vx: 0, vy: 0 };
  return {
    id,
    anchor,
    sky: {
      width,
      height,
      kite,
      target: { x: kite.x, y: kite.y },
      wind: 0,
      gustDir: 1,
      nextGustAt: TUNING.gustEveryMs[0],
      gustUntil: 0,
    },
    // The opponent, flown as an ordinary rival. A duel cut never scores on
    // the board, so the kind is only a label here.
    rival: {
      id: String(opponentId),
      kind: "rival",
      strain: 0,
      escape: 0,
      dodge: null,
    },
  };
};

/**
 * Open a duel at `nowMs` between two players.
 *
 * The two anchors mirror each other across the middle of the sky, and both
 * kites start above their own anchor, so the duel opens on two separate lines.
 */
export const createDuel = (input: {
  p1: number;
  p2: number;
  width: number;
  height: number;
  seed: number;
  nowMs: number;
}): DuelState => {
  const { p1, p2, width, height, seed, nowMs } = input;
  const anchorY = height - TERRACE_INSET;
  return {
    width,
    height,
    seed,
    startedAt: nowMs,
    endsAt: nowMs + TUNING.duelMs,
    players: [
      newPlayer(p1, p2, { x: width * ANCHOR_ONE_X, y: anchorY }, width, height),
      newPlayer(p2, p1, { x: width * ANCHOR_TWO_X, y: anchorY }, width, height),
    ],
    status: "live",
    winnerId: null,
    cutAt: null,
  };
};

/**
 * Aim one player's kite at `target`.
 *
 * The target is clamped to the sky's bounds, the same ones the solo pointer
 * uses, so a client can steer its kite but not push it where the sky does not
 * allow. A target for a player not in this duel, or one arriving after the
 * verdict, is ignored.
 */
export const setDuelTarget = (
  state: DuelState,
  playerId: number,
  target: Point,
): void => {
  if (state.status !== "live") return;
  const player = state.players.find((candidate) => candidate.id === playerId);
  if (!player) return;

  const { margin, floorRatio } = TUNING.bounds;
  player.sky.target = {
    x: clamp(target.x, margin, state.width - margin),
    y: clamp(target.y, margin, state.height * floorRatio),
  };
};

/**
 * Advance the duel by `dtMs`, to `nowMs`.
 *
 * Both skies step on the duel's clock and in one weather. Each line is then
 * sampled at the same sway phase; when the two strings cross, the shared
 * strain rules build each player's cut on the other's line. The first gauge to
 * fill ends the duel with that player as the winner and `cutAt` at this tick.
 * Nothing is stepped after the cut: a verdict is terminal, so no later tick
 * can overturn the first one. A tick at or past `endsAt` ends the duel as a
 * draw: the clock has run out, whether or not this tick was about to cut.
 *
 * If one tick would snap both lines at once, the first player's cut lands
 * first: the sides are symmetric and nothing in the rules separates a tie.
 */
export const stepDuel = (
  state: DuelState,
  dtMs: number,
  nowMs: number,
): void => {
  if (state.status !== "live") return;
  if (nowMs >= state.endsAt) {
    // The clock wins: neither line snapped, so the duel is a draw.
    state.status = "done";
    return;
  }

  const elapsedMs = nowMs - state.startedAt;
  const [first, second] = state.players;

  // One weather on the whole sky: the first kite schedules any gust, and the
  // second reads that same window. Its own next gust is already in the future
  // when it steps, so it never draws a different one.
  stepSky(
    first.sky,
    dtMs,
    elapsedMs,
    gustRandom(state.seed, first.sky.nextGustAt),
  );
  second.sky.gustUntil = first.sky.gustUntil;
  second.sky.gustDir = first.sky.gustDir;
  second.sky.nextGustAt = first.sky.nextGustAt;
  stepSky(second.sky, dtMs, elapsedMs);

  const phase = elapsedMs / SWAY_MS;
  const firstLine = readLine(first, phase);
  const secondLine = readLine(second, phase);
  const crossed = stringsCross(firstLine.points, secondLine.points) !== null;
  const gusting = elapsedMs < first.sky.gustUntil;

  const sides = [
    { player: first, line: firstLine },
    { player: second, line: secondLine },
  ];
  for (const { player, line } of sides) {
    if (!crossed) {
      // The strings slipped apart: both races start over from nothing.
      player.rival.strain = 0;
      player.rival.escape = 0;
      continue;
    }

    const outcome = advanceCrossing(player.rival, {
      dtMs,
      speed: line.speed,
      tension: line.tension,
      gusting,
      elapsedMs,
      // A duel opponent is flown like an ordinary rival: the shared rules
      // build its escape at the normal rate, and a full escape slips the
      // crossing back to nothing.
      aggressive: false,
    });
    if (outcome === "cut") {
      state.status = "done";
      state.winnerId = player.id;
      state.cutAt = nowMs;
      return;
    }
  }
};
