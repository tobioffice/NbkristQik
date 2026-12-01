import type { Point } from "./geometry.js";
import { TUNING } from "./tuning.js";

/** What a rival is: an ordinary kite, a fast one, or the hunter. */
export type RivalKind = "rival" | "fast" | "hunter";

/**
 * A rival in the strain race: the two gauges that decide a crossing, and the
 * dodge it is flying to once it escapes.
 */
export interface RivalState {
  id: string;
  kind: RivalKind;
  /** 0 to 1: at 1 the player's line snaps and the rival is cut. */
  strain: number;
  /** 0 to 1: at 1 the rival breaks away and the race resets. */
  escape: number;
  /** Where the rival darts after escaping, or null while it holds. */
  dodge: Point | null;
}

/** One step of a crossing, as the sky measured it. */
export interface CrossingInput {
  /** Length of the step, in milliseconds. */
  dtMs: number;
  /** The player's kite speed, in pixels per second. */
  speed: number;
  /** The line's tension, 0 to 1. */
  tension: number;
  /** Whether this step is inside a gust. */
  gusting: boolean;
  /** How far into the evening this step is, in milliseconds. */
  elapsedMs: number;
  /** Whether the rival fights the line instead of fleeing. */
  aggressive: boolean;
}

/** A saw slower than the tuning floor, on a slack line, cannot bite. */
const SAW_MIN_TENSION = 0.22;

/** The most the speed term can add to the strain rate, however fast the kite. */
const SPEED_STRAIN_CAP = 0.5;

/** Strain a stopped saw bleeds off per second. */
const STRAIN_DECAY = 1.2;

/** An aggressive rival builds escape at this share of the normal rate. */
const AGGRESSIVE_ESCAPE = 0.55;

/**
 * The most strain a saw can build per second: the base rate, the speed term at
 * its cap and full line tension, multiplied by the gust's strain boost.
 *
 * The solo browser reports the strain it held before the cutting step, so an
 * honest hold is never more than one client step below the cut threshold; the
 * server's `impossible_hold` check derives its floor from this rate instead of
 * repeating the strain formula.
 */
export const MAX_STRAIN_RATE =
  (TUNING.strainBase + SPEED_STRAIN_CAP + TUNING.strainTension) *
  TUNING.gustStrain;

/**
 * Advance one crossed rival by `input.dtMs`.
 *
 * A fast saw on a taut line builds strain; a stopped or slow one lets it
 * decay. A gust multiplies whatever the saw builds. The rival builds escape
 * all the while, and faster later in the evening. Full strain cuts the rival's
 * line; full escape lets it get away and resets the race. The caller owns what
 * happens next: scoring the cut, or sending an escaped rival on its dodge.
 */
export function advanceCrossing(
  rival: RivalState,
  input: CrossingInput,
): "hold" | "cut" | "escaped" {
  const dt = input.dtMs / 1000;

  if (input.speed > TUNING.sawMinSpeed && input.tension > SAW_MIN_TENSION) {
    const rate =
      (TUNING.strainBase +
        Math.min(SPEED_STRAIN_CAP, input.speed / TUNING.strainSpeedDivisor) +
        input.tension * TUNING.strainTension) *
      (input.gusting ? TUNING.gustStrain : 1);
    rival.strain += rate * dt;
  } else {
    rival.strain = Math.max(0, rival.strain - STRAIN_DECAY * dt);
  }

  const escapePerSecond =
    TUNING.escapeBase + (TUNING.escapeClimb * input.elapsedMs) / TUNING.roundMs;
  rival.escape +=
    escapePerSecond * (input.aggressive ? AGGRESSIVE_ESCAPE : 1) * dt;

  if (rival.strain >= 1) {
    // The gauge caps at full: a cut always reads exactly 1.
    rival.strain = 1;
    return "cut";
  }
  if (rival.escape >= 1) {
    rival.strain = 0;
    rival.escape = 0;
    return "escaped";
  }
  return "hold";
}

/** What one cut of this kind pays before the streak multiplier. */
export function baseScoreFor(kind: RivalKind): number {
  return TUNING.baseScores[kind];
}

/**
 * The streak multiplier: 1 for a lone cut, half more per further cut inside
 * the window, never above `multiplierCap`.
 */
export function streakMultiplier(streak: number): number {
  return Math.min(
    TUNING.multiplierCap,
    1 + (streak - 1) * TUNING.multiplierStep,
  );
}

/**
 * Score a run from its cuts, in the order they landed.
 *
 * A cut within `streakWindowMs` of the previous one continues the streak and
 * pays at the raised multiplier; a later one starts the streak again at 1.
 */
export function scoreRun(
  events: readonly { kind: RivalKind; atMs: number }[],
): { score: number; cuts: number; longestStreak: number } {
  let score = 0;
  let longestStreak = 0;
  let streak = 0;
  let previousAtMs: number | null = null;

  for (const event of events) {
    const inWindow =
      previousAtMs !== null &&
      event.atMs - previousAtMs <= TUNING.streakWindowMs;
    streak = inWindow ? streak + 1 : 1;
    longestStreak = Math.max(longestStreak, streak);
    score += Math.round(baseScoreFor(event.kind) * streakMultiplier(streak));
    previousAtMs = event.atMs;
  }

  return { score, cuts: events.length, longestStreak };
}
