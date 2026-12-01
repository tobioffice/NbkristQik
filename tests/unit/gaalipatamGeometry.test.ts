import { describe, expect, it } from "vitest";
import {
  dodgeTarget,
  sampleString,
  stringsCross,
} from "../../src/games/gaalipatam/geometry.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";

describe("stringsCross", () => {
  it("finds the crossing of two segments", () => {
    const first = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
    ];
    const second = [
      { x: 0, y: 100 },
      { x: 100, y: 0 },
    ];
    expect(stringsCross(first, second)).toEqual({ x: 50, y: 50 });
  });

  it("returns null when the polyline misses", () => {
    expect(
      stringsCross(
        [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
        ],
        [
          { x: 0, y: 10 },
          { x: 100, y: 10 },
        ],
      ),
    ).toBeNull();
  });
});

describe("sampleString", () => {
  it("starts at the anchor and ends at the kite", () => {
    const points = sampleString({ x: 200, y: 700 }, { x: 120, y: 200 }, 0.5, 0);
    expect(points[0]).toEqual({ x: 200, y: 700 });
    expect(points[points.length - 1]).toEqual({ x: 120, y: 200 });
    expect(points).toHaveLength(11);
  });
});

describe("dodgeTarget", () => {
  it("darts to the rival's own side of the player's line", () => {
    const target = dodgeTarget(
      { anchor: { x: 200, y: 700 }, kite: { x: 200, y: 200 } },
      { anchor: { x: 10, y: 700 }, kite: { x: 200, y: 300 } },
    );
    expect(target.x).toBeLessThan(200);
    expect(TUNING.dodgeDistance).toBe(130);
  });
});
