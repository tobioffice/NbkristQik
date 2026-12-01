// tests/unit/arcadeModel.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import { initDatabase } from "../../src/db/init.js";
import { turso } from "../../src/db/db.js";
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
  initArcadeTables,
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
      ranked: true,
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
        runsPerDay: 3,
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
      runsPerDay: 3,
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

/**
 * Finish one run. The model counts the day's done runs itself: the first three
 * of a day rank, a later one is stored unranked, with no caller input.
 */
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
    runsPerDay: 3,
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
      runsPerDay: 3,
    });

    expect(await getArcadeBoard({ dayKey: "2026-12-02", limit: 10 })).toEqual([
      {
        userId: 7,
        rollNo: "23KB1A0599",
        displayName: "Ravi",
        score: 1_200,
        cuts: 2,
      },
      {
        userId: 9,
        rollNo: "23KB1A0601",
        displayName: null,
        score: 1_100,
        cuts: 3,
      },
    ]);
    expect(await getArcadeRank({ dayKey: "2026-12-02", userId: 9 })).toEqual({
      rank: 2,
      players: 2,
    });
  });

  it("keeps an unranked fourth run off the board and out of the rank", async () => {
    const dayKey = "2026-12-03";
    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(await runOnDay({ userId: 12, rollNo: "23KB1A0603", dayKey }));
    }
    for (const [index, id] of ids.entries()) {
      await finishRun(id, index < 3 ? 800 : 9_999, index < 3 ? 1 : 9);
    }

    expect(await getArcadeRun(ids[3])).toMatchObject({ ranked: false });
    expect(await getArcadeBoard({ dayKey, limit: 10 })).toEqual([
      {
        userId: 12,
        rollNo: "23KB1A0603",
        displayName: null,
        score: 800,
        cuts: 1,
      },
    ]);
    expect(await getArcadeRank({ dayKey, userId: 12 })).toEqual({
      rank: 1,
      players: 1,
    });
  });

  it("stores the first three runs of the day as ranked", async () => {
    const ids: number[] = [];
    for (const score of [100, 200, 300]) {
      const id = await runOnDay({
        userId: 13,
        rollNo: "23KB1A0604",
        dayKey: "2026-12-04",
      });
      ids.push(id);
      await finishRun(id, score);
    }

    for (const id of ids) {
      expect(await getArcadeRun(id)).toMatchObject({ ranked: true });
    }
    expect(await countDoneRuns({ userId: 13, dayKey: "2026-12-04" })).toBe(3);
    expect(await getArcadeBoard({ dayKey: "2026-12-04", limit: 10 })).toEqual([
      {
        userId: 13,
        rollNo: "23KB1A0604",
        displayName: null,
        score: 300,
        cuts: 1,
      },
    ]);
  });

  it("decides the ranked cap inside the guarded close", async () => {
    // Four runs of one day closed with no caller-supplied ranking: the close's
    // own count has to rank exactly the first three.
    const dayKey = "2026-12-05";
    const ids: number[] = [];
    for (let index = 0; index < 4; index += 1) {
      ids.push(await runOnDay({ userId: 14, rollNo: "23KB1A0605", dayKey }));
    }
    await Promise.all(ids.map((id, index) => finishRun(id, (index + 1) * 100)));

    const rows = await Promise.all(ids.map((id) => getArcadeRun(id)));
    expect(rows.map((row) => row?.ranked)).toEqual([true, true, true, false]);
    expect(await getArcadeBoard({ dayKey, limit: 10 })).toEqual([
      {
        userId: 14,
        rollNo: "23KB1A0605",
        displayName: null,
        score: 300,
        cuts: 1,
      },
    ]);
  });
});

describe("arcade schema", () => {
  it("adds the ranked column to a database created before it", async () => {
    await turso.execute("DROP TABLE arcade_runs");
    await turso.execute(`
      CREATE TABLE arcade_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game TEXT NOT NULL,
        mode TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        roll_no TEXT NOT NULL,
        section_key TEXT,
        section_label TEXT,
        day_key TEXT NOT NULL,
        week_key TEXT NOT NULL,
        season TEXT NOT NULL,
        score INTEGER NOT NULL DEFAULT 0,
        cuts INTEGER NOT NULL DEFAULT 0,
        longest_streak INTEGER NOT NULL DEFAULT 0,
        events TEXT NOT NULL DEFAULT '[]',
        telemetry TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'active',
        flagged INTEGER NOT NULL DEFAULT 0,
        flag_reason TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
    `);

    await initArcadeTables();

    const columns = await turso.execute("PRAGMA table_info(arcade_runs)");
    const ranked = columns.rows.find((row) => row.name === "ranked");
    expect(ranked).toBeDefined();
    expect(String(ranked?.notnull)).toBe("1");
    expect(String(ranked?.dflt_value)).toBe("1");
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
