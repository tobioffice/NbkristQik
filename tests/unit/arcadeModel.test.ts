// tests/unit/arcadeModel.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import { initDatabase } from "../../src/db/init.js";
import { upsertRegistration } from "../../src/db/registration.model.js";
import {
  countDoneRuns,
  createArcadeDuel,
  createArcadeRun,
  finishArcadeDuel,
  finishArcadeRun,
  getArcadeBoard,
  getArcadeRank,
  getArcadeRun,
  getDuelRecord,
} from "../../src/db/arcade.model.js";

beforeEach(async () => {
  await initDatabase();
});

describe("arcade runs", () => {
  it("stores a run, finishes it, and ranks only finished unflagged runs", async () => {
    const id = await createArcadeRun({
      userId: 7,
      rollNo: "23KB1A0599",
      sectionKey: "3|CSE|A",
      sectionLabel: "3 CSE A",
      dayKey: "2026-12-01",
      weekKey: "2026-12-01",
      season: "S1",
      startedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(await getArcadeRun(id)).toMatchObject({
      status: "active",
      score: 0,
    });
    expect(
      await finishArcadeRun({
        id,
        score: 900,
        cuts: 5,
        longestStreak: 3,
        events: "[]",
        telemetry: "{}",
        flagged: false,
        flagReason: null,
      }),
    ).toBe(true);
    expect(await getArcadeRun(id)).toMatchObject({
      status: "done",
      score: 900,
    });
    expect(await countDoneRuns({ userId: 7, dayKey: "2026-12-01" })).toBe(1);
    expect(
      await getArcadeBoard({ dayKey: "2026-12-01", limit: 10 }),
    ).toHaveLength(1);
    expect(await getArcadeRank({ dayKey: "2026-12-01", userId: 7 })).toEqual({
      rank: 1,
      players: 1,
    });
  });

  it("counts a run once when finish is called twice", async () => {
    const id = await createArcadeRun({
      userId: 8,
      rollNo: "23KB1A0600",
      sectionKey: null,
      sectionLabel: null,
      dayKey: "2026-12-01",
      weekKey: "2026-12-01",
      season: "S1",
      startedAt: "2026-12-01T10:00:00.000Z",
    });
    const input = {
      id,
      score: 100,
      cuts: 1,
      longestStreak: 1,
      events: "[]",
      telemetry: "{}",
      flagged: false,
      flagReason: null,
    };
    expect(await finishArcadeRun(input)).toBe(true);
    expect(await finishArcadeRun({ ...input, score: 9_999 })).toBe(false);
    expect(await getArcadeRun(id)).toMatchObject({ score: 100 });
  });
});

const runOnDay = async (input: {
  userId: number;
  rollNo: string;
  dayKey: string;
}): Promise<number> =>
  createArcadeRun({
    userId: input.userId,
    rollNo: input.rollNo,
    sectionKey: null,
    sectionLabel: null,
    dayKey: input.dayKey,
    weekKey: input.dayKey,
    season: "S1",
    startedAt: `${input.dayKey}T10:00:00.000Z`,
  });

const finishRun = async (
  id: number,
  score: number,
  cuts = 1,
): Promise<void> => {
  await finishArcadeRun({
    id,
    score,
    cuts,
    longestStreak: 1,
    events: "[]",
    telemetry: "{}",
    flagged: false,
    flagReason: null,
  });
};

describe("arcade board", () => {
  it("shows each player's best run, pairs its cuts, and drops flagged runs", async () => {
    await upsertRegistration("7", "23KB1A0599", "Ravi");

    await finishRun(
      await runOnDay({ userId: 7, rollNo: "23KB1A0599", dayKey: "2026-12-02" }),
      900,
      5,
    );
    await finishRun(
      await runOnDay({ userId: 7, rollNo: "23KB1A0599", dayKey: "2026-12-02" }),
      1_200,
      2,
    );
    await finishRun(
      await runOnDay({ userId: 9, rollNo: "23KB1A0601", dayKey: "2026-12-02" }),
      1_100,
      3,
    );

    const flagged = await runOnDay({
      userId: 11,
      rollNo: "23KB1A0602",
      dayKey: "2026-12-02",
    });
    await finishArcadeRun({
      id: flagged,
      score: 9_999,
      cuts: 9,
      longestStreak: 9,
      events: "[]",
      telemetry: "{}",
      flagged: true,
      flagReason: "cut_rate",
    });

    expect(await getArcadeBoard({ dayKey: "2026-12-02", limit: 10 })).toEqual([
      { userId: 7, name: "Ravi", score: 1_200, cuts: 2 },
      { userId: 9, name: "23KB1A0601", score: 1_100, cuts: 3 },
    ]);
    expect(await getArcadeRank({ dayKey: "2026-12-02", userId: 9 })).toEqual({
      rank: 2,
      players: 2,
    });
  });
});

const duelOnDay = async (input: {
  p1Id: number;
  p2Id: number;
}): Promise<number> =>
  createArcadeDuel({
    mode: "queue",
    code: null,
    p1Id: input.p1Id,
    p1Roll: "23KB1A0701",
    p2Id: input.p2Id,
    p2Roll: "23KB1A0702",
    startedAt: "2026-12-02T11:00:00.000Z",
  });

describe("arcade duels", () => {
  it("settles a live duel once and keeps the win/loss record and streak", async () => {
    const first = await duelOnDay({ p1Id: 21, p2Id: 22 });
    expect(
      await finishArcadeDuel({
        id: first,
        winnerId: 21,
        durationMs: 45_000,
        status: "done",
      }),
    ).toBe(true);
    expect(
      await finishArcadeDuel({
        id: first,
        winnerId: 22,
        durationMs: 1,
        status: "done",
      }),
    ).toBe(false);

    expect(await getDuelRecord(21)).toEqual({ wins: 1, losses: 0, streak: 1 });
    expect(await getDuelRecord(22)).toEqual({ wins: 0, losses: 1, streak: 0 });

    // A later loss ends the win streak; the earlier win still counts.
    const rematch = await duelOnDay({ p1Id: 22, p2Id: 21 });
    await finishArcadeDuel({
      id: rematch,
      winnerId: 22,
      durationMs: 30_000,
      status: "done",
    });
    expect(await getDuelRecord(21)).toEqual({ wins: 1, losses: 1, streak: 0 });
  });
});
