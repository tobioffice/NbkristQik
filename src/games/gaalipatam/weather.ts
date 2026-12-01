import { TUNING } from "./tuning.js";

/**
 * The duel sky's weather, scheduled from the match's seed.
 *
 * A duel has no random source living between ticks: the server and both
 * browsers need the same gust windows, so the seed fixes a whole schedule up
 * front. Each window's direction and the wait to the next window are drawn
 * from a short generator seeded with the duel's seed and the window's
 * scheduled start, exactly as the server's own per-gust draw did.
 *
 * The schedule is a pure function of `(seed, elapsedMs)`, but the kites'
 * flight is integrated per tick: a replay reproduces the weather on any clock
 * and the flight only when it is stepped on the same one.
 */

/** One planned gust: when it starts, when it ends and which way it shoves. */
export interface GustWindow {
  /** Start of the gust, in milliseconds from the duel's open. */
  fromMs: number;
  /** End of the gust, in milliseconds from the duel's open. */
  untilMs: number;
  /** Which way the gust pushes: -1 or 1, as the wind's sign. */
  dir: 1 | -1;
}

/** The weather at one instant: whether a gust is on, and the next window. */
export interface GustState {
  /** Whether a gust is blowing now. */
  gusting: boolean;
  /** When the current gust ends, in milliseconds from the open. */
  untilMs: number;
  /** When the next gust starts, in milliseconds from the open. */
  nextMs: number;
  /** The current gust's direction, or the next one's while calm. */
  dir: 1 | -1;
}

/**
 * The draws a gust start consumes, direction then interval, in [0, 1).
 *
 * Seeding a short generator from the duel's seed and the gust's scheduled
 * start, rather than keeping a generator alive between ticks, keeps the
 * weather a pure function of the seed: no random source lives outside the
 * schedule and none is shared between the two skies.
 */
const gustRandom = (seed: number, scheduledAt: number): (() => number) => {
  let state = (seed + Math.round(scheduledAt)) >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
};

/**
 * How many windows a whole duel can need.
 *
 * The shortest gap is `gustEveryMs[0]` (7 s) and a duel lasts 45 s, so eight
 * windows cover the round with room to spare.
 */
const SCHEDULE_WINDOWS = 8;

/**
 * The gust windows for a duel seed, in order, as milliseconds from its open.
 *
 * The first gust is due at the shortest gap, as the solo evening's is; each
 * later window starts after the previous one ends plus a fresh 7–12 s wait.
 */
export const gustSchedule = (
  seed: number,
  count: number = SCHEDULE_WINDOWS,
): GustWindow[] => {
  const [shortest, longest] = TUNING.gustEveryMs;
  const windows: GustWindow[] = [];
  let start = shortest;

  for (let index = 0; index < count; index += 1) {
    const random = gustRandom(seed, start);
    const dir: 1 | -1 = random() < 0.5 ? -1 : 1;
    const untilMs = start + TUNING.gustLengthMs;
    windows.push({ fromMs: start, untilMs, dir });
    start = untilMs + shortest + random() * (longest - shortest);
  }

  return windows;
};

/**
 * The weather at `elapsedMs` on a schedule.
 *
 * A window is half-open, `[fromMs, untilMs)`, so a gust ends exactly when the
 * next one could not have started and two windows never overlap.
 */
export const gustAt = (
  schedule: readonly GustWindow[],
  elapsedMs: number,
): GustState => {
  for (const window of schedule) {
    if (elapsedMs >= window.fromMs && elapsedMs < window.untilMs) {
      const next = schedule.find((candidate) => candidate.fromMs > elapsedMs);
      return {
        gusting: true,
        untilMs: window.untilMs,
        nextMs: next ? next.fromMs : Number.POSITIVE_INFINITY,
        dir: window.dir,
      };
    }
    if (elapsedMs < window.fromMs) {
      return {
        gusting: false,
        untilMs: 0,
        nextMs: window.fromMs,
        dir: window.dir,
      };
    }
  }

  return {
    gusting: false,
    untilMs: 0,
    nextMs: Number.POSITIVE_INFINITY,
    // After the last window the sky is calm; the sign only matters while a
    // gust is on, and none can start again.
    dir: 1,
  };
};
