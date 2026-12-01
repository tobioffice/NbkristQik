import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_STRAIN_RATE } from "../../src/games/gaalipatam/rules.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";

/**
 * The solo run's server side: start, validate, finish.
 *
 * The database and the player lookup are mocked so these tests pin the session
 * logic (score recomputation, detection flags, the daily cap, the wall clock,
 * stale finishes), not the SQL underneath it. `time.js` is mocked too, so the
 * IST day a run is filed under is deterministic.
 */

/** The player fields `startSoloRun` reads; the identity lookup is mocked here. */
interface MockPlayer {
  rollNo: string;
  sectionKey: string | null;
  sectionLabel: string | null;
}

const mocks = vi.hoisted(() => ({
  createArcadeRun: vi.fn(async () => 41),
  getArcadeRun: vi.fn(),
  finishArcadeRun: vi.fn(async () => true),
  countDoneRuns: vi.fn(async () => 0),
  getArcadeRank: vi.fn(async () => ({ rank: 2, players: 5 })),
  getArcadeBoard: vi.fn(async () => []),
  loadPlayer: vi.fn(async (): Promise<MockPlayer | null> => ({
    rollNo: "23KB1A0599",
    sectionKey: "3|CSE|A",
    sectionLabel: "3 CSE A",
  })),
}));
vi.mock("../../src/db/arcade.model.js", () => mocks);
vi.mock("../../src/games/player.js", () => ({ loadPlayer: mocks.loadPlayer }));
vi.mock("../../src/games/time.js", () => ({
  istStamp: () => ({
    date: "2026-12-01",
    week: "2026-W49",
    monday: "2026-11-30",
    weekday: 2,
    hour: 10,
    minute: 0,
  }),
}));

const { finishSoloRun, startSoloRun, validateSoloRun } =
  await import("../../src/games/gaalipatam/session.js");

/**
 * An honest cut's pre-step strain: the gauge was a step short of the clamp,
 * never below `1 - MAX_STRAIN_RATE * 0.05`.
 */
const HONEST_HOLD = 0.95;

const events = [
  {
    atMs: 2_000,
    rivalId: "r1",
    kind: "rival" as const,
    strainHeld: HONEST_HOLD,
  },
  {
    atMs: 8_000,
    rivalId: "r2",
    kind: "fast" as const,
    strainHeld: HONEST_HOLD,
  },
];

const telemetry = { samples: 600, holdMeanMs: 900, holdSdMs: 120 };

/** An honest alternating run of `count` cuts, spaced `everyMs` apart. */
const honestCuts = (count: number, everyMs = 5_000) =>
  Array.from({ length: count }, (_, index) => ({
    atMs: index * everyMs,
    rivalId: `r${index}`,
    kind: index % 2 === 0 ? ("rival" as const) : ("fast" as const),
    strainHeld: HONEST_HOLD,
  }));

/** Only the columns `finishSoloRun` reads; the model is mocked here. */
const activeRun = {
  id: 41,
  userId: 7,
  status: "active",
  dayKey: "2026-12-01",
  startedAt: new Date(Date.now() - TUNING.roundMs).toISOString(),
  ranked: true,
};

const finishBody = {
  userId: 7,
  runId: 41,
  events,
  telemetry,
};

describe("validateSoloRun", () => {
  it("recomputes the score from the events", () => {
    expect(
      validateSoloRun({
        events,
        telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 },
        roundMs: 60_000,
      }),
    ).toMatchObject({
      score: 325,
      cuts: 2,
      longestStreak: 2,
      flags: [],
    });
  });

  it("leaves a perfect honest run unflagged", () => {
    // Ten alternating cuts, each held a step below the clamp, all inside the
    // streak window: the engine allows every one of them.
    expect(
      validateSoloRun({
        events: honestCuts(10),
        telemetry,
        roundMs: 60_000,
      }),
    ).toEqual({
      flags: [],
      score: 3_150,
      cuts: 10,
      longestStreak: 10,
    });
  });

  it("flags more cuts than the strain rates allow", () => {
    const many = honestCuts(40, 1_000);
    expect(
      validateSoloRun({
        events: many,
        telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 },
        roundMs: 60_000,
      }).flags,
    ).toContain("cut_rate");
  });

  it("flags a finished run with no pointer samples", () => {
    expect(
      validateSoloRun({
        events,
        telemetry: { samples: 0, holdMeanMs: 0, holdSdMs: 0 },
        roundMs: 60_000,
      }).flags,
    ).toContain("no_telemetry");
  });
});

describe("validateSoloRun event checks", () => {
  it("flags events outside the round but allows both edges", () => {
    const late = [{ ...events[0], atMs: 60_001 }];
    expect(
      validateSoloRun({ events: late, telemetry, roundMs: 60_000 }).flags,
    ).toContain("event_window");

    const edges = [
      {
        atMs: 0,
        rivalId: "r1",
        kind: "rival" as const,
        strainHeld: HONEST_HOLD,
      },
      {
        atMs: 60_000,
        rivalId: "r2",
        kind: "fast" as const,
        strainHeld: HONEST_HOLD,
      },
    ];
    expect(
      validateSoloRun({ events: edges, telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("event_window");
  });

  it("flags events that are not strictly in order", () => {
    const backwards = [events[1], events[0]];
    expect(
      validateSoloRun({ events: backwards, telemetry, roundMs: 60_000 }).flags,
    ).toContain("event_order");

    const together = [
      { ...events[0], atMs: 2_000 },
      { ...events[1], atMs: 2_000 },
    ];
    expect(
      validateSoloRun({ events: together, telemetry, roundMs: 60_000 }).flags,
    ).toContain("event_order");
  });

  it("flags holds that are all at the clamped strain", () => {
    const clamped = events.map((event) => ({ ...event, strainHeld: 1 }));
    expect(
      validateSoloRun({ events: clamped, telemetry, roundMs: 60_000 }).flags,
    ).toContain("perfect_holds");

    const mixed = [{ ...events[0], strainHeld: 1 }, events[1]];
    expect(
      validateSoloRun({ events: mixed, telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("perfect_holds");
  });

  it("flags a hold below the honest pre-cut floor or at the clamp", () => {
    const low = [{ ...events[0], strainHeld: 0.4 }, events[1]];
    expect(
      validateSoloRun({ events: low, telemetry, roundMs: 60_000 }).flags,
    ).toContain("impossible_hold");

    const clamped = [{ ...events[0], strainHeld: 1 }, events[1]];
    expect(
      validateSoloRun({ events: clamped, telemetry, roundMs: 60_000 }).flags,
    ).toContain("impossible_hold");

    // The honest floor itself is one full step below the clamp, so it stays
    // allowed: the client reports the value before the cutting step.
    const honest = [
      { ...events[0], strainHeld: 1 - MAX_STRAIN_RATE * 0.05 },
      { ...events[1], strainHeld: HONEST_HOLD },
    ];
    expect(
      validateSoloRun({ events: honest, telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("impossible_hold");
  });

  it("flags one rival kind in a real-length run, but allows short runs", () => {
    const allFast = honestCuts(8).map((event) => ({
      ...event,
      kind: "fast" as const,
    }));
    expect(
      validateSoloRun({ events: allFast, telemetry, roundMs: 60_000 }).flags,
    ).toContain("implausible_kinds");

    expect(
      validateSoloRun({
        events: allFast.slice(0, 7),
        telemetry,
        roundMs: 60_000,
      }).flags,
    ).not.toContain("implausible_kinds");

    // The honest alternation of a played run is not flagged.
    expect(
      validateSoloRun({ events: honestCuts(8), telemetry, roundMs: 60_000 })
        .flags,
    ).not.toContain("implausible_kinds");
  });

  it("flags a rival id that appears twice", () => {
    const repeated = [events[0], { ...events[1], rivalId: events[0].rivalId }];
    expect(
      validateSoloRun({ events: repeated, telemetry, roundMs: 60_000 }).flags,
    ).toContain("duplicate_rival");
    expect(
      validateSoloRun({ events, telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("duplicate_rival");
  });

  it("flags constant input only over ten or more cuts", () => {
    const flat = { samples: 600, holdMeanMs: 900, holdSdMs: 14 };
    const ten = honestCuts(10, 5_000);
    expect(
      validateSoloRun({ events: ten, telemetry: flat, roundMs: 60_000 }).flags,
    ).toContain("constant_input");

    const nine = honestCuts(9, 5_000);
    expect(
      validateSoloRun({ events: nine, telemetry: flat, roundMs: 60_000 }).flags,
    ).not.toContain("constant_input");
  });

  it("flags impossible streaks but allows the physical maximum", () => {
    const burst = (count: number) =>
      honestCuts(count, 500).map((event) => ({
        ...event,
        strainHeld: HONEST_HOLD,
      }));

    expect(
      validateSoloRun({ events: burst(12), telemetry, roundMs: 60_000 }).flags,
    ).toContain("impossible_streak");
    expect(
      validateSoloRun({ events: burst(11), telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("impossible_streak");
  });
});

describe("finishSoloRun", () => {
  beforeEach(() => {
    mocks.getArcadeRun.mockReset();
    mocks.getArcadeRun.mockResolvedValue(activeRun);
    mocks.finishArcadeRun.mockReset();
    mocks.finishArcadeRun.mockResolvedValue(true);
    mocks.countDoneRuns.mockReset();
    mocks.countDoneRuns.mockResolvedValue(0);
    mocks.getArcadeRank.mockReset();
    mocks.getArcadeRank.mockResolvedValue({ rank: 2, players: 5 });
  });

  it("is stale when the stored run is not active", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce({ ...activeRun, status: "done" });
    expect(await finishSoloRun(finishBody)).toBe("stale");
  });

  it("is stale when the run is missing or belongs to another player", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(null);
    expect(await finishSoloRun(finishBody)).toBe("stale");

    mocks.getArcadeRun.mockResolvedValueOnce({ ...activeRun, userId: 9 });
    expect(await finishSoloRun(finishBody)).toBe("stale");
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("is stale when another finish closes the run first", async () => {
    mocks.finishArcadeRun.mockResolvedValueOnce(false);
    expect(await finishSoloRun(finishBody)).toBe("stale");
    expect(mocks.getArcadeRank).not.toHaveBeenCalled();
  });

  it("rejects a report the round cannot contain", async () => {
    const late = [{ ...events[0], atMs: 60_001 }];
    expect(await finishSoloRun({ ...finishBody, events: late })).toBe(
      "invalid",
    );

    const backwards = [events[1], events[0]];
    expect(await finishSoloRun({ ...finishBody, events: backwards })).toBe(
      "invalid",
    );
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("rejects a finish that arrives before the round could have been played", async () => {
    // The exploit: start, then finish at once with a fabricated report. The
    // server saw no evening, so the report is refused rather than ranked.
    mocks.getArcadeRun.mockResolvedValueOnce({
      ...activeRun,
      startedAt: new Date().toISOString(),
    });
    expect(await finishSoloRun({ ...finishBody, events: honestCuts(37) })).toBe(
      "invalid",
    );
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("rejects a report claiming cuts the server has not observed", async () => {
    // Wait out the hunter window, then claim a cut stamped at the end of the
    // round: the server never watched that time pass.
    mocks.getArcadeRun.mockResolvedValueOnce({
      ...activeRun,
      startedAt: new Date(Date.now() - 30_000).toISOString(),
    });
    const later = [events[0], { ...events[1], atMs: TUNING.roundMs }];
    expect(await finishSoloRun({ ...finishBody, events: later })).toBe(
      "invalid",
    );
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("allows the hunter to end the evening early", async () => {
    // The hunter is the one honest early ending: a played evening cut short at
    // 30 s must still be stored, not refused as a short report.
    mocks.getArcadeRun.mockResolvedValueOnce({
      ...activeRun,
      startedAt: new Date(Date.now() - 30_000).toISOString(),
    });
    expect(await finishSoloRun(finishBody)).toMatchObject({
      flagged: false,
      rank: 2,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledOnce();
  });

  it("allows a finish a tolerance before the full round", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce({
      ...activeRun,
      startedAt: new Date(Date.now() - TUNING.roundMs + 500).toISOString(),
    });
    expect(await finishSoloRun(finishBody)).toMatchObject({
      flagged: false,
      rank: 2,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledOnce();
  });

  it("stores the server's score and reports the rank and runs left", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(2);
    const result = await finishSoloRun(finishBody);
    expect(result).toEqual({
      score: 325,
      cuts: 2,
      longestStreak: 2,
      rank: 2,
      players: 5,
      runsLeft: 0,
      flagged: false,
    });
    expect(mocks.countDoneRuns).toHaveBeenCalledWith({
      userId: 7,
      dayKey: "2026-12-01",
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith({
      id: 41,
      score: 325,
      cuts: 2,
      longestStreak: 2,
      events: JSON.stringify(events),
      telemetry: JSON.stringify(telemetry),
      flagged: false,
      flagReason: null,
      runsPerDay: TUNING.runsPerDay,
    });
    // The ranked decision is the close's, not the pre-close count's.
    const closedWith = (mocks.finishArcadeRun.mock.calls[0] as unknown[])[0];
    expect(closedWith).not.toHaveProperty("ranked");
  });

  it("ranks a first run from the stored row, not the pre-close count", async () => {
    const result = await finishSoloRun(finishBody);
    expect(result).toMatchObject({
      score: 325,
      rank: 2,
      players: 5,
      runsLeft: 2,
      flagged: false,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({ runsPerDay: TUNING.runsPerDay }),
    );
  });

  it("plays a fourth run but reports it unranked", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(3);
    mocks.getArcadeRun
      .mockResolvedValueOnce(activeRun)
      .mockResolvedValueOnce({ ...activeRun, ranked: false });
    const result = await finishSoloRun({
      userId: 7,
      runId: 41,
      events,
      telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 },
    });
    expect(result).toMatchObject({ rank: 0, players: 0, runsLeft: 0 });
    expect(mocks.getArcadeRank).not.toHaveBeenCalled();
    const closedWith = (mocks.finishArcadeRun.mock.calls[0] as unknown[])[0];
    expect(closedWith).not.toHaveProperty("ranked");
  });

  it("stores a flagged run for the detection list", async () => {
    const clamped = events.map((event) => ({ ...event, strainHeld: 1 }));
    const result = await finishSoloRun({ ...finishBody, events: clamped });
    expect(result).toMatchObject({
      score: 325,
      cuts: 2,
      rank: 2,
      players: 5,
      runsLeft: 2,
      flagged: true,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        flagged: true,
        flagReason: "perfect_holds, impossible_hold",
        runsPerDay: TUNING.runsPerDay,
      }),
    );
  });
});

describe("startSoloRun", () => {
  it("asks for a roll before opening a run", async () => {
    mocks.loadPlayer.mockResolvedValueOnce(null);
    expect(await startSoloRun(7)).toEqual({ state: "needs-roll" });
    expect(mocks.createArcadeRun).not.toHaveBeenCalled();
  });

  it("opens a run for the player's IST day", async () => {
    expect(await startSoloRun(7)).toEqual({
      state: "playing",
      runId: 41,
      runsLeft: 3,
    });
    expect(mocks.createArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        rollNo: "23KB1A0599",
        sectionKey: "3|CSE|A",
        sectionLabel: "3 CSE A",
        dayKey: "2026-12-01",
        weekKey: "2026-W49",
      }),
    );
  });

  it("still opens a fourth run and reports none left", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(3);
    expect(await startSoloRun(7)).toEqual({
      state: "playing",
      runId: 41,
      runsLeft: 0,
    });
    expect(mocks.createArcadeRun).toHaveBeenCalledTimes(1);
    expect(mocks.countDoneRuns).toHaveBeenCalledWith({
      userId: 7,
      dayKey: "2026-12-01",
    });
  });
});
