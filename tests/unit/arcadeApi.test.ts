import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

/**
 * The arcade's solo evening over HTTP: open a run, report its cuts, read the
 * day's board.
 *
 * The session is mocked here; the run store and the validation heuristics have
 * their own suites. These tests pin the boundary the browser sees: identity,
 * the cache policy, the 409/400 answers, and the body checks that bound the cut
 * list — its ceiling, the hunter's one-per-round and spawn-time limits — and
 * keep the score server-only. They cannot prove the client's labels are honest:
 * the solo evening is simulated in the browser, and over-reporting the faster
 * (non-hunter) labels is a known limitation of that design.
 */

const mocks = vi.hoisted(() => ({
  startSoloRun: vi.fn(),
  finishSoloRun: vi.fn(),
  getArcadeBoard: vi.fn(),
  getArcadeRank: vi.fn(),
  withBoardIdentities: vi.fn(),
}));

vi.mock("../../src/games/gaalipatam/session.js", () => ({
  startSoloRun: mocks.startSoloRun,
  finishSoloRun: mocks.finishSoloRun,
}));

vi.mock("../../src/db/arcade.model.js", () => ({
  getArcadeBoard: mocks.getArcadeBoard,
  getArcadeRank: mocks.getArcadeRank,
}));

vi.mock("../../src/games/identity.js", () => ({
  withBoardIdentities: mocks.withBoardIdentities,
}));

const { arcadeRouter } = await import("../../src/api/arcade.js");
const { istStamp } = await import("../../src/games/time.js");
const { TUNING } = await import("../../src/games/gaalipatam/tuning.js");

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
  strainHeld: 0.95,
  ...over,
});

/** More cuts than a round could physically hold, each one individually valid. */
const tooManyCuts = () =>
  Array.from({ length: 129 }, (_, index) => cut({ atMs: index * 400 }));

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
    { userId: 7, rollNo: "23KB1A0599", displayName: null, score: 250, cuts: 2 },
  ]);
  mocks.withBoardIdentities.mockReset();
  mocks.withBoardIdentities.mockImplementation(
    async (
      players: {
        userId: number;
        rollNo: string;
        displayName: string | null;
        score: number;
        cuts: number;
      }[],
    ) =>
      players.map((player) => ({
        ...player,
        verified: true,
        hidden: false,
        firstName: null,
        username: null,
      })),
  );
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
        strainHeld: 0.95,
        score: 99_999,
      }),
    ];

    const res = await postFinish(createApp(), { events });

    expect(res.status).toBe(200);
    expect(mocks.finishSoloRun).toHaveBeenCalledWith({
      userId: 7,
      runId: 41,
      events: [
        { atMs: 2_000, rivalId: "rival-1", kind: "rival", strainHeld: 0.95 },
        { atMs: 8_000, rivalId: "rival-2", kind: "fast", strainHeld: 0.95 },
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
    ["more cuts than the round can hold", { events: tooManyCuts() }],
    [
      "a second hunter in the run",
      {
        events: [
          cut({ atMs: 30_000, kind: "hunter" }),
          cut({ atMs: 40_000, kind: "hunter" }),
        ],
      },
    ],
    [
      "a hunter before it goes up",
      { events: [cut({ atMs: TUNING.hunterAtMs - 1, kind: "hunter" })] },
    ],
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

  it("accepts a report at the round's cut ceiling", async () => {
    const events = Array.from({ length: 128 }, (_, index) =>
      cut({ atMs: index * 400 }),
    );

    const res = await postFinish(createApp(), { events });

    expect(res.status).toBe(200);
    expect(mocks.finishSoloRun).toHaveBeenCalledOnce();
  });

  it("accepts the one hunter exactly at its spawn moment", async () => {
    const hunter = cut({ atMs: TUNING.hunterAtMs, kind: "hunter" });

    const res = await postFinish(createApp(), { events: [hunter] });

    expect(res.status).toBe(200);
    expect(mocks.finishSoloRun).toHaveBeenCalledWith(
      expect.objectContaining({ events: [hunter] }),
    );
  });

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

  it("masks a hidden verified player and keeps choosing names the same way", async () => {
    mocks.getArcadeBoard.mockResolvedValueOnce([
      {
        userId: 7,
        rollNo: "23KB1A0599",
        displayName: "Ravi",
        score: 900,
        cuts: 3,
      },
      {
        userId: 9,
        rollNo: "23KB1A0601",
        displayName: "Kiran",
        score: 800,
        cuts: 2,
      },
      {
        userId: 11,
        rollNo: "23KB1A0602",
        displayName: null,
        score: 700,
        cuts: 1,
      },
    ]);
    mocks.withBoardIdentities.mockResolvedValueOnce([
      {
        userId: 7,
        rollNo: "23KB1A0599",
        displayName: "Ravi",
        score: 900,
        cuts: 3,
        verified: true,
        hidden: true,
        firstName: null,
        username: null,
      },
      {
        userId: 9,
        rollNo: "23KB1A0601",
        displayName: "Kiran",
        score: 800,
        cuts: 2,
        verified: false,
        hidden: false,
        firstName: null,
        username: null,
      },
      {
        userId: 11,
        rollNo: "23KB1A0602",
        displayName: null,
        score: 700,
        cuts: 1,
        verified: false,
        hidden: false,
        firstName: null,
        username: "sai",
      },
    ]);

    const res = await request(createApp()).get("/api/arcade/board?userId=7");

    expect(res.status).toBe(200);
    // The hidden owner is not listed at all; the other players keep their
    // names and fallbacks.
    expect(res.body.rows.map((row: { name: string }) => row.name)).toEqual([
      "Kiran",
      "@sai",
    ]);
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
