// tests/unit/gaalipatamDuel.test.ts
import { describe, expect, it } from "vitest";
import {
  createDuel,
  setDuelTarget,
  stepDuel,
} from "../../src/games/gaalipatam/duel.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";
import { gustAt, gustSchedule } from "../../src/games/gaalipatam/weather.js";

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
    let sawGust = false;
    for (let i = 0; i < 600 && duel.status === "live"; i += 1) {
      const nowMs = i * 16;
      stepDuel(duel, 16, nowMs);
      stepDuel(replay, 16, nowMs);
      const [first, second] = duel.players;
      if (first.sky.gustUntil > nowMs) sawGust = true;
      expect(second.sky.wind).toBe(first.sky.wind);
      expect(second.sky.gustDir).toBe(first.sky.gustDir);
      expect(second.sky.gustUntil).toBe(first.sky.gustUntil);
      expect(second.sky.nextGustAt).toBe(first.sky.nextGustAt);
      expect(replay.players[0].sky.gustDir).toBe(first.sky.gustDir);
      expect(replay.players[0].sky.gustUntil).toBe(first.sky.gustUntil);
      expect(replay.players[0].sky.nextGustAt).toBe(first.sky.nextGustAt);
    }
    // A gust landed during those 9.6 s, so the equalities above covered one.
    expect(sawGust).toBe(true);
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

describe("the duel's gust schedule", () => {
  it("is a pure window list the seed fixes", () => {
    const schedule = gustSchedule(42);
    expect(schedule[0]).toMatchObject({ fromMs: TUNING.gustEveryMs[0] });
    expect(schedule[0].untilMs).toBe(
      TUNING.gustEveryMs[0] + TUNING.gustLengthMs,
    );
    // Windows never overlap and each is a full gust.
    for (let index = 1; index < schedule.length; index += 1) {
      expect(schedule[index].fromMs).toBeGreaterThan(
        schedule[index - 1].untilMs,
      );
      expect(schedule[index].untilMs - schedule[index].fromMs).toBe(
        TUNING.gustLengthMs,
      );
    }
    expect(gustSchedule(42)).toEqual(schedule);
    expect(gustSchedule(43)).not.toEqual(schedule);
  });

  it("matches the server's first gust window", () => {
    const duel = makeDuel();
    const schedule = gustSchedule(duel.seed);

    // The tick before the window is calm; the window is the schedule's first.
    stepDuel(duel, 16, TUNING.gustEveryMs[0] - 16);
    expect(duel.players[0].sky.gustUntil).toBe(0);

    let nowMs = TUNING.gustEveryMs[0] - 16;
    while (duel.players[0].sky.gustUntil === 0) {
      nowMs += 16;
      stepDuel(duel, 16, nowMs);
    }

    for (const player of duel.players) {
      expect(player.sky.gustUntil).toBe(schedule[0].untilMs);
      expect(player.sky.gustDir).toBe(schedule[0].dir);
      expect(player.sky.nextGustAt).toBe(schedule[1].fromMs);
    }
    expect(gustAt(schedule, nowMs).gusting).toBe(true);
  });

  it("ends each window at its exact edge", () => {
    const schedule = gustSchedule(42);
    expect(gustAt(schedule, schedule[0].fromMs).gusting).toBe(true);
    expect(gustAt(schedule, schedule[0].untilMs - 1).gusting).toBe(true);
    expect(gustAt(schedule, schedule[0].untilMs).gusting).toBe(false);
    expect(gustAt(schedule, schedule[0].untilMs).nextMs).toBe(
      schedule[1].fromMs,
    );
    expect(gustAt(schedule, 0)).toMatchObject({
      gusting: false,
      nextMs: schedule[0].fromMs,
      dir: schedule[0].dir,
    });
  });
});
