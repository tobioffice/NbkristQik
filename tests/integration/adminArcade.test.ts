import { beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createClient } from "@libsql/client";

process.env.ADMIN_PANEL_PATH = "test-panel-arcade";
process.env.ADMIN_PANEL_PASSWORD = "test-password-arcade";

/**
 * The admin Arcade tab: Gaalipatam's flagged solo runs, newest first, with the
 * checks that flagged each one and the cut timeline the server recomputed.
 *
 * Real in-memory SQLite; the panel session is minted through the login route,
 * exactly like the other admin suites.
 */
const client = createClient({ url: "file::memory:" });
vi.mock("../../src/db/db.js", () => ({ turso: client }));

const { app } = await import("../../src/api/server.js");
const { initArcadeTables } = await import("../../src/db/arcade.model.js");

const BASE = "/test-panel-arcade";
const PASSWORD = "test-password-arcade";
let cookie = "";

/** Insert one solo run; every row shares the same game, day and week. */
const insertRun = (input: {
  id: number;
  userId: number;
  rollNo: string;
  score: number;
  cuts: number;
  flagged: number;
  flagReason: string | null;
  events: string;
  finishedAt: string;
}) =>
  client.execute({
    sql: `INSERT INTO arcade_runs
            (id, game, mode, user_id, roll_no, day_key, week_key, season,
             score, cuts, events, telemetry, status, flagged, flag_reason,
             started_at, finished_at)
          VALUES (?, 'gaalipatam', 'solo', ?, ?, '2026-12-01', 'W49', 'S1',
                  ?, ?, ?, '{}', 'done', ?, ?, '2026-12-01T08:00:00.000Z', ?)`,
    args: [
      input.id,
      input.userId,
      input.rollNo,
      input.score,
      input.cuts,
      input.events,
      input.flagged,
      input.flagReason,
      input.finishedAt,
    ],
  });

beforeAll(async () => {
  await client.execute(
    `CREATE TABLE admin_sessions (
       token_hash TEXT PRIMARY KEY,
       created_at TEXT DEFAULT (datetime('now')),
       expires_at TEXT NOT NULL
     )`,
  );
  await initArcadeTables();

  // The clean run is the newest of the three and must still stay out of the
  // list: the view lists flagged runs, not recent runs.
  await insertRun({
    id: 1,
    userId: 7,
    rollNo: "23KB1A0599",
    score: 940,
    cuts: 23,
    flagged: 1,
    flagReason: "cut_rate, perfect_holds",
    events: JSON.stringify([
      { atMs: 2_000, rivalId: "r1", kind: "rival", strainHeld: 1 },
      { atMs: 8_200, rivalId: "r2", kind: "hunter", strainHeld: 1 },
    ]),
    finishedAt: "2026-12-01T10:30:00.000Z",
  });
  await insertRun({
    id: 2,
    userId: 8,
    rollNo: "23KB1A0600",
    score: 310,
    cuts: 4,
    flagged: 0,
    flagReason: null,
    events: JSON.stringify([
      { atMs: 5_000, rivalId: "r1", kind: "rival", strainHeld: 0.62 },
    ]),
    finishedAt: "2026-12-01T11:00:00.000Z",
  });
  await insertRun({
    id: 3,
    userId: 9,
    rollNo: "23KB1A0601",
    score: 120,
    cuts: 0,
    flagged: 1,
    flagReason: "no_telemetry",
    events: "[]",
    finishedAt: "2026-12-01T09:00:00.000Z",
  });

  const login = await request(app)
    .post(`${BASE}/login`)
    .send({ password: PASSWORD });
  cookie = (login.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
});

describe("GET admin /arcade/flagged", () => {
  it("refuses a caller without the panel session", async () => {
    expect((await request(app).get(`${BASE}/arcade/flagged`)).status).toBe(401);
  });

  it("lists flagged runs with their reasons", async () => {
    const res = await request(app)
      .get(`${BASE}/arcade/flagged`)
      .set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.rows[0]).toMatchObject({
      rollNo: "23KB1A0599",
      flagged: 1,
    });
    expect(res.body.rows[0]).toMatchObject({
      game: "gaalipatam",
      dayKey: "2026-12-01",
      score: 940,
      cuts: 23,
      reasons: ["cut_rate", "perfect_holds"],
      events: [
        { atMs: 2_000, kind: "rival", strainHeld: 1 },
        { atMs: 8_200, kind: "hunter", strainHeld: 1 },
      ],
      finishedAt: "2026-12-01T10:30:00.000Z",
    });
  });

  it("is newest first and leaves clean runs out", async () => {
    const res = await request(app)
      .get(`${BASE}/arcade/flagged`)
      .set("Cookie", cookie);

    expect(
      (res.body.rows as { rollNo: string }[]).map((row) => row.rollNo),
    ).toEqual(["23KB1A0599", "23KB1A0601"]);
    expect(res.body.rows[1]).toMatchObject({
      reasons: ["no_telemetry"],
      events: [],
    });
  });

  it("carries the Arcade tab into the panel shell", async () => {
    const shell = await request(app).get(BASE);
    expect(shell.status).toBe(200);
    expect(shell.text).toContain('data-view="arcade"');
    expect(shell.text).toContain('id="view-arcade"');
  });
});
