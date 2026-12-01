import { beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createClient } from "@libsql/client";

/**
 * The arcade's solo evening over the real session and a real in-memory
 * database: a script that starts and finishes at once is refused, a fabricated
 * report that waits out the clock is stored as flagged, and a flagged run
 * never reaches the board. `requireIdentity` runs for real through the dev
 * identity the suite opts into.
 *
 * The session's own unit suite pins the heuristics; this one pins that the
 * route, the wall clock, the close and the board agree end to end.
 */

const client = createClient({ url: "file::memory:" });
vi.mock("../../src/db/db.js", () => ({
  turso: client,
  configureDatabase: async () => undefined,
  isEmbeddedDatabase: true,
  databaseUrl: "file::memory:",
}));

// The section lookup is a cache read the evening does not need; a missing
// Redis must cost the section, not the run.
vi.mock("../../src/services/redis/getRedisClient.js", () => ({
  getClient: vi.fn(async () => {
    throw new Error("no redis in the solo integration suite");
  }),
}));

const { app } = await import("../../src/api/server.js");
const { initDatabase } = await import("../../src/db/init.js");
const { turso } = await import("../../src/db/db.js");
const { upsertRegistration } =
  await import("../../src/db/registration.model.js");
const { TUNING } = await import("../../src/games/gaalipatam/tuning.js");

const USER_ID = 7;

/** The stored run's current state, as the database sees it. */
const storedRun = async (
  runId: number,
): Promise<Record<string, unknown> | undefined> => {
  const result = await turso.execute({
    sql: "SELECT status, flagged, flag_reason, ranked, score, cuts FROM arcade_runs WHERE id = ?",
    args: [runId],
  });
  return result.rows[0];
};

/** Move the run's observed start into the past, as a played evening would be. */
const backdateRun = async (
  runId: number,
  ageMs: number = TUNING.roundMs + 1_000,
): Promise<void> => {
  await turso.execute({
    sql: "UPDATE arcade_runs SET started_at = ? WHERE id = ?",
    args: [new Date(Date.now() - ageMs).toISOString(), runId],
  });
};

const startRun = async (): Promise<number> => {
  const res = await request(app).post(
    `/api/arcade/solo/start?userId=${USER_ID}`,
  );
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ success: true, state: "playing" });
  return res.body.runId as number;
};

const finishRun = (runId: number, body: Record<string, unknown>) =>
  request(app)
    .post(`/api/arcade/solo/finish?userId=${USER_ID}`)
    .send({
      runId,
      telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 },
      ...body,
    });

/**
 * The script's report: 37 fast cuts one second apart, every "hold" at 0.4.
 * A single kind and a hold far below the honest floor, and a score only a
 * fabricated 37-cut streak can reach.
 */
const forgedCuts = () =>
  Array.from({ length: 37 }, (_, index) => ({
    atMs: (index + 1) * 1_000,
    rivalId: `fast-${index}`,
    kind: "fast",
    strainHeld: 0.4,
  }));

/** A played evening: two cuts, honest holds, both rival kinds. */
const honestCuts = () => [
  { atMs: 2_000, rivalId: "rival-1", kind: "rival", strainHeld: 0.95 },
  { atMs: 8_000, rivalId: "fast-2", kind: "fast", strainHeld: 0.95 },
];

beforeAll(async () => {
  await initDatabase();
  await upsertRegistration(String(USER_ID), "23KB1A0801", "Ravi");
});

describe("POST /api/arcade/solo/finish over the real session", () => {
  it("refuses an instant finish and leaves the run open", async () => {
    const runId = await startRun();

    const res = await finishRun(runId, { events: forgedCuts() });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, state: "invalid" });
    expect(await storedRun(runId)).toMatchObject({ status: "active" });
  });

  it("stores a fabricated report as flagged and keeps it off the board", async () => {
    const runId = await startRun();
    await backdateRun(runId);

    const res = await finishRun(runId, { events: forgedCuts() });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // The exact exploit score: a 37-cut fast streak at the multiplier cap.
    expect(res.body.result).toMatchObject({
      score: 15_900,
      cuts: 37,
      flagged: true,
    });

    const row = await storedRun(runId);
    expect(row).toMatchObject({
      status: "done",
      flagged: 1,
      ranked: 1,
      score: 15_900,
    });
    const reasons = String(row?.flag_reason ?? "");
    expect(reasons).toContain("impossible_hold");
    expect(reasons).toContain("implausible_kinds");

    const board = await request(app).get(`/api/arcade/board?userId=${USER_ID}`);
    expect(board.status).toBe(200);
    expect(board.body.rows).toEqual([]);
  });

  it("stores an evening the hunter ended early", async () => {
    // The hunter is the one honest early ending; the session must accept it
    // rather than take every short finish for a script.
    const runId = await startRun();
    await backdateRun(runId, 30_000);

    const res = await finishRun(runId, { events: honestCuts() });

    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({ cuts: 2, flagged: false });
  });

  it("stores an honest played run unflagged and shows it on the board", async () => {
    const runId = await startRun();
    await backdateRun(runId);

    const res = await finishRun(runId, { events: honestCuts() });

    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({
      score: 325,
      cuts: 2,
      rank: 1,
      flagged: false,
    });

    const board = await request(app).get(`/api/arcade/board?userId=${USER_ID}`);
    expect(board.body.rows).toEqual([
      { userId: USER_ID, name: "Ravi", score: 325, cuts: 2 },
    ]);
  });
});
