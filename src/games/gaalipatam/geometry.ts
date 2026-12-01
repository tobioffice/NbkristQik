import { TUNING } from "./tuning.js";

/** A point in the sky, in CSS pixels from the sky's top-left corner. */
export interface Point {
  x: number;
  y: number;
}

/** How many steps a string gets when the caller does not ask. */
const DEFAULT_SAMPLES = 10;

/** The control point's sag in pixels: a slack line sags, a taut one less. */
const sagOf = (tension: number): number => (1 - tension) * 44 + 8;

/**
 * The string as a quadratic curve from the anchor to the kite.
 *
 * The control point hangs `sagOf(tension)` below the midpoint and sways
 * sideways with `phase`, so a slack line wobbles and a taut one is straight.
 * Returns `samples + 1` points, evenly spaced in the curve parameter, from the
 * anchor (first) to the kite (last).
 */
export function sampleString(
  anchor: Point,
  kite: Point,
  tension: number,
  phase: number,
  samples: number = DEFAULT_SAMPLES,
): Point[] {
  const slack = sagOf(tension);
  const control: Point = {
    x: (anchor.x + kite.x) / 2 + Math.sin(phase) * slack * 0.35,
    y: (anchor.y + kite.y) / 2 + slack,
  };
  const points: Point[] = [];
  for (let index = 0; index <= samples; index += 1) {
    const t = index / samples;
    const inverse = 1 - t;
    points.push({
      x:
        inverse * inverse * anchor.x +
        2 * inverse * t * control.x +
        t * t * kite.x,
      y:
        inverse * inverse * anchor.y +
        2 * inverse * t * control.y +
        t * t * kite.y,
    });
  }
  return points;
}

/** Where two segments cross, or null when they do not. */
const segmentCross = (
  a1: Point,
  a2: Point,
  b1: Point,
  b2: Point,
): Point | null => {
  const rx = a2.x - a1.x;
  const ry = a2.y - a1.y;
  const sx = b2.x - b1.x;
  const sy = b2.y - b1.y;
  const denominator = rx * sy - ry * sx;
  if (denominator === 0) return null;
  const qx = b1.x - a1.x;
  const qy = b1.y - a1.y;
  const t = (qx * sy - qy * sx) / denominator;
  const u = (qx * ry - qy * rx) / denominator;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { x: a1.x + t * rx, y: a1.y + t * ry };
};

/** The first point where two strings cross, or null when they never do. */
export function stringsCross(
  first: readonly Point[],
  second: readonly Point[],
): Point | null {
  for (let i = 0; i + 1 < first.length; i += 1) {
    for (let j = 0; j + 1 < second.length; j += 1) {
      const crossing = segmentCross(
        first[i],
        first[i + 1],
        second[j],
        second[j + 1],
      );
      if (crossing) return crossing;
    }
  }
  return null;
}

/** Keep a value between two bounds. */
const clamp = (value: number, low: number, high: number): number =>
  Math.max(low, Math.min(high, value));

/**
 * Where a rival darts when it escapes: its own side of the player's line,
 * `dodgeDistance` pixels away from the rival kite, kept inside the sky.
 *
 * Geometry never sees the runtime sky size. The height can be read from the
 * anchors: they sit on the skyline along the bottom edge. The right edge is a
 * runtime width, so only the left margin is clamped here; `fitKite` owns the
 * rest when the kite actually flies.
 */
export function dodgeTarget(
  player: { anchor: Point; kite: Point },
  rival: { anchor: Point; kite: Point },
): Point {
  const dx = player.kite.x - player.anchor.x;
  const dy = player.kite.y - player.anchor.y;
  const length = Math.hypot(dx, dy) || 1;
  const normal: Point = { x: -dy / length, y: dx / length };
  const offsetX = rival.anchor.x - player.anchor.x;
  const offsetY = rival.anchor.y - player.anchor.y;
  const side = normal.x * offsetX + normal.y * offsetY < 0 ? -1 : 1;
  const { margin, floorRatio } = TUNING.bounds;
  const height = Math.max(player.anchor.y, rival.anchor.y);
  return {
    x: Math.max(margin, rival.kite.x + normal.x * side * TUNING.dodgeDistance),
    y: clamp(
      rival.kite.y + normal.y * side * TUNING.dodgeDistance,
      margin,
      height * floorRatio,
    ),
  };
}
