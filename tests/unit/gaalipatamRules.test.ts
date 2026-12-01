// tests/unit/gaalipatamRules.test.ts
import { describe, expect, it } from "vitest";
import {
  advanceCrossing,
  scoreRun,
  streakMultiplier,
  type RivalState,
} from "../../src/games/gaalipatam/rules.js";

const rival = (over: Partial<RivalState> = {}): RivalState => ({
  id: "r1",
  kind: "rival",
  strain: 0,
  escape: 0,
  dodge: null,
  ...over,
});

const sawing = {
  dtMs: 100,
  speed: 300,
  tension: 0.6,
  gusting: false,
  elapsedMs: 0,
  aggressive: false,
};

describe("advanceCrossing", () => {
  it("builds strain while the saw is moving, then cuts", () => {
    const state = rival();
    for (let i = 0; i < 12; i += 1) {
      const result = advanceCrossing(state, sawing);
      if (result === "cut") {
        expect(state.strain).toBe(1);
        return;
      }
    }
    throw new Error("the saw never cut");
  });

  it("lets the rival escape when the player stops sawing", () => {
    const state = rival({ strain: 0.2, escape: 0.99 });
    expect(advanceCrossing(state, { ...sawing, speed: 10 })).toBe("escaped");
  });
});

describe("streakMultiplier", () => {
  it("steps by a half and caps at three", () => {
    expect(streakMultiplier(1)).toBe(1);
    expect(streakMultiplier(3)).toBe(2);
    expect(streakMultiplier(9)).toBe(3);
  });
});

describe("scoreRun", () => {
  it("pays the streak and ignores cuts outside the window", () => {
    expect(
      scoreRun([
        { kind: "rival", atMs: 1_000 },
        { kind: "rival", atMs: 4_000 },
        { kind: "fast", atMs: 20_000 },
      ]),
    ).toEqual({ score: 100 + 150 + 150, cuts: 3, longestStreak: 2 });
  });
});
