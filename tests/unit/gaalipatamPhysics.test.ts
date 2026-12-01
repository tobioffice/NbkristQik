// tests/unit/gaalipatamPhysics.test.ts
import { describe, expect, it } from "vitest";
import {
  currentWind,
  fitKite,
  lineTension,
  stepSky,
  type SkyState,
} from "../../src/games/gaalipatam/physics.js";

const sky = (over: Partial<SkyState> = {}): SkyState => ({
  width: 388,
  height: 700,
  kite: { x: 194, y: 200, vx: 0, vy: 0 },
  target: { x: 194, y: 200 },
  wind: 0,
  gustDir: 1,
  nextGustAt: 1_000_000,
  gustUntil: 0,
  ...over,
});

describe("stepSky", () => {
  it("pulls the kite toward the target", () => {
    const state = sky({ target: { x: 300, y: 200 } });
    stepSky(state, 16, 0);
    expect(state.kite.vx).toBeGreaterThan(0);
  });

  it("keeps the kite inside the sky, even after a resize", () => {
    const state = sky({ target: { x: 900, y: 900 } });
    for (let i = 0; i < 120; i += 1) stepSky(state, 16, i * 16);
    expect(state.kite.x).toBeLessThanOrEqual(388 - 22);
    state.width = 300;
    state.height = 500;
    fitKite(state.kite, state.width, state.height);
    expect(state.kite.x).toBeLessThanOrEqual(278);
    expect(state.kite.y).toBeLessThanOrEqual(400);
  });
});

describe("currentWind", () => {
  it("adds a gust push inside the gust window", () => {
    expect(
      Math.abs(currentWind(5_000, 6_000, 1) - currentWind(5_000, 6_000, -1)),
    ).toBeGreaterThan(100);
    expect(Math.abs(currentWind(5_000, 0, 1))).toBeLessThan(30);
  });
});

describe("lineTension", () => {
  it("rises as the line pays out", () => {
    const near = lineTension(
      { x: 194, y: 700 },
      { x: 194, y: 400, vx: 0, vy: 0 },
      0,
      700,
    );
    const far = lineTension(
      { x: 194, y: 700 },
      { x: 194, y: 100, vx: 0, vy: 0 },
      0,
      700,
    );
    expect(far).toBeGreaterThan(near);
  });
});
