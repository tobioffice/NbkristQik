import { describe, expect, it, vi } from "vitest";

/**
 * The solo run's server side: start, validate, finish.
 *
 * The database and the player lookup are mocked so these tests pin the session
 * logic (score recomputation, detection flags, the daily cap, stale finishes),
 * not the SQL underneath it. `time.js` is mocked too, so the IST day a run is
 * filed under is deterministic.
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

const events = [
  { atMs: 2_000, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
  { atMs: 8_000, rivalId: "r2", kind: "rival" as const, strainHeld: 0.5 },
];

const telemetry = { samples: 600, holdMeanMs: 900, holdSdMs: 120 };

/** Only the columns `finishSoloRun` reads; the model is mocked here. */
const activeRun = { id: 41, userId: 7, status: "active", dayKey: "2026-12-01" };

describe("validateSoloRun", () => {
  it("recomputes the score from the events", () => {
    expect(
      validateSoloRun({
        events,
        telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 },
        roundMs: 60_000,
      }),
    ).toMatchObject({
      score: 250,
      cuts: 2,
      longestStreak: 2,
      flags: [],
    });
  });

  it("flags more cuts than the strain rates allow", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      atMs: i * 1_000,
      rivalId: `r${i}`,
      kind: "rival" as const,
      strainHeld: 0.4,
    }));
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
      { atMs: 0, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
      { atMs: 60_000, rivalId: "r2", kind: "rival" as const, strainHeld: 0.5 },
    ];
    expect(
      validateSoloRun({ events: edges, telemetry, roundMs: 60_000 }).flags,
    ).not.toContain("event_window");
  });

  it("flags events that are not strictly in order", () => {
    const backwards = [
      { atMs: 8_000, rivalId: "r2", kind: "rival" as const, strainHeld: 0.5 },
      { atMs: 2_000, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
    ];
    expect(
      validateSoloRun({ events: backwards, telemetry, roundMs: 60_000 }).flags,
    ).toContain("event_order");

    const together = [
      { atMs: 2_000, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
      { atMs: 2_000, rivalId: "r2", kind: "rival" as const, strainHeld: 0.5 },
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

  it("flags constant input only over ten or more cuts", () => {
    const cut = (i: number) => ({
      atMs: i * 5_000,
      rivalId: `r${i}`,
      kind: "rival" as const,
      strainHeld: 0.4,
    });
    const flat = { samples: 600, holdMeanMs: 900, holdSdMs: 14 };
    const ten = Array.from({ length: 10 }, (_, i) => cut(i));
    expect(
      validateSoloRun({ events: ten, telemetry: flat, roundMs: 60_000 }).flags,
    ).toContain("constant_input");

    const nine = Array.from({ length: 9 }, (_, i) => cut(i));
    expect(
      validateSoloRun({ events: nine, telemetry: flat, roundMs: 60_000 }).flags,
    ).not.toContain("constant_input");
  });

  it("flags impossible streaks but allows the physical maximum", () => {
    const burst = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        atMs: i * 500,
        rivalId: `r${i}`,
        kind: "rival" as const,
        strainHeld: 0.4,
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
  it("is stale when the stored run is not active", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce({
      id: 41,
      userId: 7,
      status: "done",
      dayKey: "2026-12-01",
    });
    expect(
      await finishSoloRun({
        userId: 7,
        runId: 41,
        events: [],
        telemetry: { samples: 1, holdMeanMs: 1, holdSdMs: 0 },
      }),
    ).toBe("stale");
  });

  it("plays a fourth run but reports it unranked", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(3);
    mocks.getArcadeRun.mockResolvedValueOnce({
      id: 41,
      userId: 7,
      status: "active",
      dayKey: "2026-12-01",
    });
    const result = await finishSoloRun({
      userId: 7,
      runId: 41,
      events,
      telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 },
    });
    expect(result).toMatchObject({ rank: 0, players: 0, runsLeft: 0 });
    expect(mocks.getArcadeRank).not.toHaveBeenCalled();
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({ ranked: false }),
    );
  });

  it("is stale when the run is missing or belongs to another player", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(null);
    expect(
      await finishSoloRun({ userId: 7, runId: 41, events, telemetry }),
    ).toBe("stale");

    mocks.getArcadeRun.mockResolvedValueOnce({ ...activeRun, userId: 9 });
    expect(
      await finishSoloRun({ userId: 7, runId: 41, events, telemetry }),
    ).toBe("stale");
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("is stale when another finish closes the run first", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    mocks.finishArcadeRun.mockResolvedValueOnce(false);
    expect(
      await finishSoloRun({ userId: 7, runId: 41, events, telemetry }),
    ).toBe("stale");
    expect(mocks.getArcadeRank).not.toHaveBeenCalled();
  });

  it("rejects a report the round cannot contain", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    const late = [
      { atMs: 60_001, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
    ];
    expect(
      await finishSoloRun({ userId: 7, runId: 41, events: late, telemetry }),
    ).toBe("invalid");

    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    const backwards = [events[1], events[0]];
    expect(
      await finishSoloRun({
        userId: 7,
        runId: 41,
        events: backwards,
        telemetry,
      }),
    ).toBe("invalid");
    expect(mocks.finishArcadeRun).not.toHaveBeenCalled();
  });

  it("stores the server's score and reports the rank and runs left", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(2);
    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    const result = await finishSoloRun({
      userId: 7,
      runId: 41,
      events,
      telemetry,
    });
    expect(result).toEqual({
      score: 250,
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
      score: 250,
      cuts: 2,
      longestStreak: 2,
      events: JSON.stringify(events),
      telemetry: JSON.stringify(telemetry),
      flagged: false,
      flagReason: null,
      ranked: true,
    });
  });

  it("ranks a first run and stores it as ranked", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    const result = await finishSoloRun({
      userId: 7,
      runId: 41,
      events,
      telemetry,
    });
    expect(result).toMatchObject({
      score: 250,
      rank: 2,
      players: 5,
      runsLeft: 2,
      flagged: false,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({ ranked: true }),
    );
  });

  it("stores a flagged run for the detection list", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce(activeRun);
    const clamped = events.map((event) => ({ ...event, strainHeld: 1 }));
    const result = await finishSoloRun({
      userId: 7,
      runId: 41,
      events: clamped,
      telemetry,
    });
    expect(result).toMatchObject({
      score: 250,
      cuts: 2,
      rank: 2,
      players: 5,
      runsLeft: 2,
      flagged: true,
    });
    expect(mocks.finishArcadeRun).toHaveBeenCalledWith(
      expect.objectContaining({
        flagged: true,
        flagReason: "perfect_holds",
        ranked: true,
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
