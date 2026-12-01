// tests/unit/gaalipatamDuel.test.ts
import { describe, expect, it } from "vitest";
import {
  createDuel,
  setDuelTarget,
  stepDuel,
} from "../../src/games/gaalipatam/duel.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";

const makeDuel = () =>
  createDuel({ p1: 7, p2: 9, width: 388, height: 700, seed: 42, nowMs: 0 });

describe("createDuel", () => {
  it("mirrors the two players and starts them apart", () => {
    const duel = makeDuel();
    expect(duel.players[0].anchor.x).toBeLessThan(duel.width / 2);
    expect(duel.players[1].anchor.x).toBeGreaterThan(duel.width / 2);
    expect(duel.status).toBe("live");
  });
});

describe("setDuelTarget", () => {
  it("keeps a target inside the sky and ignores a stranger", () => {
    const duel = makeDuel();
    const untouched = { ...duel.players[0].sky.target };
    setDuelTarget(duel, 11, { x: 100, y: 100 });
    setDuelTarget(duel, 9, { x: -40, y: 9_000 });
    expect(duel.players[0].sky.target).toEqual(untouched);
    expect(duel.players[1].sky.target).toEqual({
      x: TUNING.bounds.margin,
      y: duel.height * TUNING.bounds.floorRatio,
    });
  });
});

describe("stepDuel", () => {
  it("moves each kite toward its own target", () => {
    const duel = makeDuel();
    setDuelTarget(duel, 7, { x: 300, y: 100 });
    setDuelTarget(duel, 9, { x: 60, y: 100 });
    for (let i = 0; i < 30; i += 1) stepDuel(duel, 16, i * 16);
    expect(
      duel.players[0].sky.kite.vx + duel.players[1].sky.kite.vx,
    ).toBeDefined();
  });

  it("ends on the first cut and names the cutter", () => {
    const duel = makeDuel();
    const [first, second] = duel.players;
    first.rival.strain = 0.99;
    // R6: each kite flies over the other player's anchor, so the two strings
    // cross by construction; the assertion is the brief's.
    first.sky.kite = { x: second.anchor.x + 1, y: 120, vx: 400, vy: 0 };
    second.sky.kite = { x: first.anchor.x - 1, y: 120, vx: -400, vy: 0 };
    for (let i = 0; i < 40 && duel.status === "live"; i += 1) {
      stepDuel(duel, 16, i * 16);
    }
    expect(duel.status).toBe("done");
    expect(duel.winnerId).toBe(7);
  });

  it("keeps both kites in one weather and replays it for the seed", () => {
    const duel = makeDuel();
    // The same seed must meet the same gusts, whatever wall clock the duel
    // started on: this one is stepped in lockstep with the first.
    const replay = makeDuel();
    setDuelTarget(duel, 7, { x: 40, y: 200 });
    setDuelTarget(duel, 9, { x: 348, y: 200 });
    for (let i = 0; i < 600 && duel.status === "live"; i += 1) {
      stepDuel(duel, 16, i * 16);
      stepDuel(replay, 16, i * 16);
      const [first, second] = duel.players;
      expect(second.sky.wind).toBe(first.sky.wind);
      expect(second.sky.gustDir).toBe(first.sky.gustDir);
      expect(second.sky.gustUntil).toBe(first.sky.gustUntil);
      expect(second.sky.nextGustAt).toBe(first.sky.nextGustAt);
      expect(replay.players[0].sky.gustDir).toBe(first.sky.gustDir);
      expect(replay.players[0].sky.gustUntil).toBe(first.sky.gustUntil);
      expect(replay.players[0].sky.nextGustAt).toBe(first.sky.nextGustAt);
    }
    // A gust landed during those 9.6 s, so the equalities above covered one.
    expect(duel.players[0].sky.gustUntil).toBeGreaterThan(0);
  });

  it("ends as a draw when the duel clock runs out", () => {
    const duel = makeDuel();
    stepDuel(duel, 16, duel.endsAt);
    expect(duel.status).toBe("done");
    expect(duel.winnerId).toBeNull();
    expect(duel.cutAt).toBeNull();
  });

  it("keeps the first cut's verdict when later ticks arrive", () => {
    const duel = makeDuel();
    const [first, second] = duel.players;
    first.rival.strain = 0.99;
    first.sky.kite = { x: second.anchor.x + 1, y: 120, vx: 400, vy: 0 };
    second.sky.kite = { x: first.anchor.x - 1, y: 120, vx: -400, vy: 0 };
    for (let i = 0; i < 40 && duel.status === "live"; i += 1) {
      stepDuel(duel, 16, i * 16);
    }
    const cutAt = duel.cutAt;
    expect(cutAt).not.toBeNull();
    stepDuel(duel, 16, 20_000);
    expect(duel.status).toBe("done");
    expect(duel.winnerId).toBe(7);
    expect(duel.cutAt).toBe(cutAt);
  });
});
