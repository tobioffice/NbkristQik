import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

/**
 * The arcade's solo evening over HTTP: open a run, report its cuts, read the
 * day's board.
 *
 * The session is mocked here; the run store and the validation heuristics have
 * their own suites. These tests pin the boundary the browser sees: identity,
 * the cache policy, the 409/400 answers, and the body checks that stop a client
 * from labelling an ordinary cut as the 250-point hunter or from shipping a
 * score of its own.
 */

const mocks = vi.hoisted(() => ({
  startSoloRun: vi.fn(),
  finishSoloRun: vi.fn(),
  getArcadeBoard: vi.fn(),
  getArcadeRank: vi.fn(),
}));

vi.mock("../../src/games/gaalipatam/session.js", () => ({
  startSoloRun: mocks.startSoloRun,
  finishSoloRun: mocks.finishSoloRun,
}));

vi.mock("../../src/db/arcade.model.js", () => ({
  getArcadeBoard: mocks.getArcadeBoard,
  getArcadeRank: mocks.getArcadeRank,
}));

const { arcadeRouter } = await import("../../src/api/arcade.js");
const { istStamp } = await import("../../src/games/time.js");

const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use("/api", arcadeRouter);
  return app;
};

/** One cut event; `over` bends one field out of shape. */
const cut = (over: Record<string, unknown> = {}) => ({
  atMs: 2_000,
  rivalId: "rival-1",
  kind: "rival",
  strainHeld: 0.8,
  ...over,
});

/** A well-formed finish body; `over` replaces one top-level field. */
const report = (over: Record<string, unknown> = {}) => ({
  runId: 41,
  events: [],
  telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 },
  ...over,
});

const postFinish = (app: express.Express, over: Record<string, unknown> = {}) =>
  request(app).post("/api/arcade/solo/finish?userId=7").send(report(over));

const result = {
  score: 250,
  cuts: 0,
  longestStreak: 0,
  rank: 2,
  players: 5,
  runsLeft: 2,
  flagged: false,
};

beforeEach(() => {
  mocks.startSoloRun.mockReset();
  mocks.startSoloRun.mockResolvedValue({
    state: "playing",
    runId: 41,
    runsLeft: 3,
  });
  mocks.finishSoloRun.mockReset();
  mocks.finishSoloRun.mockResolvedValue(result);
  mocks.getArcadeBoard.mockReset();
  mocks.getArcadeBoard.mockResolvedValue([
    { userId: 7, name: "23KB1A0599", score: 250, cuts: 2 },
  ]);
  mocks.getArcadeRank.mockReset();
  mocks.getArcadeRank.mockResolvedValue({ rank: 1, players: 1 });
});

describe("POST /api/arcade/solo/start", () => {
  it("refuses an anonymous caller", async () => {
    const res = await request(createApp()).post("/api/arcade/solo/start");

    expect(res.status).toBe(401);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(mocks.startSoloRun).not.toHaveBeenCalled();
  });

  it("starts and finishes a solo run", async () => {
    const started = await request(createApp()).post(
      "/api/arcade/solo/start?userId=7",
    );

    expect(started.status).toBe(200);
    expect(started.headers["cache-control"]).toBe("private, no-store");
    expect(started.body).toMatchObject({
      success: true,
      state: "playing",
      runId: 41,
    });
    expect(mocks.startSoloRun).toHaveBeenCalledWith(7);

    const finished = await postFinish(createApp());

    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({ success: true, result: { cuts: 0 } });
  });

  it("sends a player with no saved roll to registration", async () => {
    mocks.startSoloRun.mockResolvedValue({ state: "needs-roll" });

    const res = await request(createApp()).post(
      "/api/arcade/solo/start?userId=7",
    );

    expect(res.body).toEqual({ success: true, state: "needs-roll" });
  });

  it("answers a database failure without caching it", async () => {
    mocks.startSoloRun.mockRejectedValue(new Error("db down"));

    const res = await request(createApp()).post(
      "/api/arcade/solo/start?userId=7",
    );

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: "Internal Server Error",
    });
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });
});

describe("POST /api/arcade/solo/finish", () => {
  it("refuses an anonymous caller before reading the body", async () => {
    const res = await request(createApp())
      .post("/api/arcade/solo/finish")
      .send(report());

    expect(res.status).toBe(401);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(mocks.finishSoloRun).not.toHaveBeenCalled();
  });

  it("closes the run with the session's result", async () => {
    const res = await postFinish(createApp());

    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body).toEqual({ success: true, result });
  });

  it("passes only the validated report to the session, never a score", async () => {
    const events = [
      cut(),
      cut({
        atMs: 8_000,
        rivalId: "rival-2",
        kind: "fast",
        strainHeld: 0.42,
        score: 99_999,
      }),
    ];

    const res = await postFinish(createApp(), { events });

    expect(res.status).toBe(200);
    expect(mocks.finishSoloRun).toHaveBeenCalledWith({
      userId: 7,
      runId: 41,
      events: [
        { atMs: 2_000, rivalId: "rival-1", kind: "rival", strainHeld: 0.8 },
        { atMs: 8_000, rivalId: "rival-2", kind: "fast", strainHeld: 0.42 },
      ],
      telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 },
    });
  });

  it("answers a run that already closed with 409 stale", async () => {
    mocks.finishSoloRun.mockResolvedValue("stale");

    const res = await postFinish(createApp());

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, state: "stale" });
    expect(typeof res.body.error).toBe("string");
  });

  it("answers a report the round cannot hold with 400 invalid", async () => {
    mocks.finishSoloRun.mockResolvedValue("invalid");

    const res = await postFinish(createApp());

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, state: "invalid" });
  });

  const malformed: [string, Record<string, unknown>][] = [
    ["a missing run id", { runId: undefined }],
    ["a fractional run id", { runId: 4.1 }],
    ["events that are not a list", { events: { atMs: 2_000 } }],
    ["a cut that is not an object", { events: [42] }],
    ["a cut with a non-numeric time", { events: [cut({ atMs: "2000" })] }],
    ["a cut with a non-numeric hold", { events: [cut({ strainHeld: null })] }],
    ["an unknown rival kind", { events: [cut({ kind: "boss" })] }],
    ["a cut with no rival id", { events: [cut({ rivalId: 7 })] }],
    ["telemetry that is not an object", { telemetry: null }],
    [
      "a non-numeric sample count",
      { telemetry: { samples: "200", holdMeanMs: 800, holdSdMs: 90 } },
    ],
    ["a missing hold mean", { telemetry: { samples: 200, holdSdMs: 90 } }],
  ];

  it.each(malformed)(
    "refuses %s before the session sees it",
    async (_label, over) => {
      const res = await postFinish(createApp(), over);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        success: false,
        state: "invalid",
        error: "Invalid run report",
      });
      expect(mocks.finishSoloRun).not.toHaveBeenCalled();
    },
  );

  it("answers a database failure without caching it", async () => {
    mocks.finishSoloRun.mockRejectedValue(new Error("db down"));

    const res = await postFinish(createApp());

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: "Internal Server Error",
    });
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });
});

describe("GET /api/arcade/board", () => {
  it("refuses an anonymous caller", async () => {
    const res = await request(createApp()).get("/api/arcade/board");

    expect(res.status).toBe(401);
    expect(mocks.getArcadeBoard).not.toHaveBeenCalled();
  });

  it("keeps flagged runs off the board", async () => {
    const res = await request(createApp()).get("/api/arcade/board?userId=7");

    expect(res.status).toBe(200);
    expect(
      res.body.rows.every((row: { flagged: boolean }) => !row.flagged),
    ).toBe(true);
    // The model query already drops flagged, unranked runs; the route may only
    // hand that clean read through, so the rows here are the model's rows.
    expect(res.body).toEqual({
      success: true,
      dayKey: istStamp().date,
      rows: [{ userId: 7, name: "23KB1A0599", score: 250, cuts: 2 }],
      me: { rank: 1, players: 1 },
    });
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(mocks.getArcadeBoard).toHaveBeenCalledWith({
      dayKey: istStamp().date,
      limit: 50,
    });
    expect(mocks.getArcadeRank).toHaveBeenCalledWith({
      dayKey: istStamp().date,
      userId: 7,
    });
  });

  it("answers a database failure without caching it", async () => {
    mocks.getArcadeBoard.mockRejectedValue(new Error("db down"));

    const res = await request(createApp()).get("/api/arcade/board?userId=7");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      success: false,
      error: "Internal Server Error",
    });
    expect(res.headers["cache-control"]).toBe("private, no-store");
  });
});
