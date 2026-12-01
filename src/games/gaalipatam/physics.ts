import type { Point } from "./geometry.js";
import { TUNING } from "./tuning.js";

/** A kite in flight: position in CSS pixels from the sky's top-left, velocity in pixels per second. */
export interface KiteState {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/**
 * Everything the sky simulates, all in CSS pixels.
 *
 * `wind` is the wind measured on the last step, so the renderer and the strain
 * model can read it back without recomputing it.
 */
export interface SkyState {
  width: number;
  height: number;
  kite: KiteState;
  target: Point;
  wind: number;
  gustDir: 1 | -1;
  nextGustAt: number;
  gustUntil: number;
}

/** The spring's strength: acceleration toward the target per pixel of lag, per second. */
const SPRING = 7.5;

/** How hard the wind pushes a kite sideways (x only), per unit of wind. */
const WIND_ACCEL = 0.55;

/** The share of its velocity a kite keeps per 1/60 s: its inertia. */
const FRAME_DAMPING = 0.9;

/** The calm wind's sway: radians per millisecond, and its strength. */
const SWAY_RATE = 0.00045;
const SWAY_STRENGTH = 16;

/** How hard a gust shoves, in wind units. */
const GUST_PUSH = 105;

/** The line pays out to full tension at this share of the sky's height. */
const PAYOUT_RATIO = 0.85;

/** Wind adds this much tension per unit of wind speed. */
const WIND_TENSION = 500;

/** Tension is never zero (the line is taut) and never above one. */
const TENSION_MIN = 0.15;
const TENSION_MAX = 1;

/** Keep a value between two bounds. */
const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

/** The wind at `nowMs`: a slow sway, plus a hard shove while a gust is due. */
export function currentWind(
  nowMs: number,
  gustUntil: number,
  gustDir: 1 | -1,
): number {
  const sway = Math.sin(nowMs * SWAY_RATE) * SWAY_STRENGTH;
  return nowMs < gustUntil ? sway + gustDir * GUST_PUSH : sway;
}

/**
 * How hard the line pulls, from 0.15 to 1.
 *
 * The line pays out with the distance from the anchor to the kite, and wind
 * adds its own strain on top, so a gust reads as a tighter line.
 */
export function lineTension(
  anchor: Point,
  kite: KiteState,
  wind: number,
  height: number,
): number {
  const payout =
    Math.hypot(kite.x - anchor.x, kite.y - anchor.y) / (height * PAYOUT_RATIO) +
    Math.abs(wind) / WIND_TENSION;
  return clamp(payout, TENSION_MIN, TENSION_MAX);
}

/** Keep a kite inside the sky: side margins, and the skyline along the bottom. */
export function fitKite(kite: KiteState, width: number, height: number): void {
  const { margin, floorRatio } = TUNING.bounds;
  kite.x = clamp(kite.x, margin, width - margin);
  kite.y = clamp(kite.y, margin, height * floorRatio);
}

/**
 * Advance the sky by `dtMs`, toward the target and in the wind.
 *
 * The kite is a damped spring, so it lags and overshoots the pointer instead
 * of tracking it exactly. A gust starts when its turn comes and lasts
 * `gustLengthMs`; the gap to the next one is picked from `gustEveryMs` by
 * `random`. The weather is per-sky, not one shared generator: a caller that
 * needs both kites in one wind (the duel) schedules the gust windows once from
 * its seed and hands the same window to every sky before it steps.
 */
export function stepSky(
  sky: SkyState,
  dtMs: number,
  nowMs: number,
  random: () => number = Math.random,
): void {
  if (nowMs > sky.nextGustAt) {
    sky.gustUntil = nowMs + TUNING.gustLengthMs;
    // One draw for the shove's direction, one for the wait to the next gust.
    sky.gustDir = random() < 0.5 ? -1 : 1;
    const [shortest, longest] = TUNING.gustEveryMs;
    sky.nextGustAt = sky.gustUntil + shortest + random() * (longest - shortest);
  }

  const wind = currentWind(nowMs, sky.gustUntil, sky.gustDir);
  sky.wind = wind;

  const seconds = dtMs / 1000;
  const damping = FRAME_DAMPING ** (seconds * 60);
  sky.kite.vx =
    (sky.kite.vx +
      ((sky.target.x - sky.kite.x) * SPRING + wind * WIND_ACCEL) * seconds) *
    damping;
  sky.kite.vy =
    (sky.kite.vy + (sky.target.y - sky.kite.y) * SPRING * seconds) * damping;
  sky.kite.x += sky.kite.vx * seconds;
  sky.kite.y += sky.kite.vy * seconds;
  fitKite(sky.kite, sky.width, sky.height);
}
