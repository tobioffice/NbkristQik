import { Router, type Request, type Response } from "express";
import { logger } from "../config/logger.js";
import { appDirectLink } from "../constants/webapp.js";
import { getArcadeBoard, getArcadeRank } from "../db/arcade.model.js";
import type { RivalKind } from "../games/gaalipatam/rules.js";
import { createChallengeRoom } from "../games/gaalipatam/rooms.js";
import {
  finishSoloRun,
  startSoloRun,
  type CutEvent,
  type SoloTelemetry,
} from "../games/gaalipatam/session.js";
import { TUNING } from "../games/gaalipatam/tuning.js";
import { withBoardIdentities } from "../games/identity.js";
import { boardName } from "../games/scoring.js";
import { istStamp } from "../games/time.js";
import { requireIdentity } from "./resolveUser.js";

/**
 * The arcade's solo evening, played inside the Mini App.
 *
 * The browser plays the round locally, so the server cannot prove the run was
 * honest. It does the next best thing: the score is always recomputed from the
 * cut events (never accepted from the client), and this boundary bounds the
 * report before the session sees it — the cut list's ceiling, the hunter's one
 * per round and spawn time — so a report no round could contain is refused
 * rather than scored.
 */

/** The daily board is one screen: the day's top players. */
const BOARD_LIMIT = 50;

/**
 * The most cut events a round can physically hold.
 *
 * The gusted engine builds strain in about 550 ms, so a 60 second round holds
 * at most `floor(TUNING.roundMs / 550) = 109` cuts. The boundary accepts a
 * little over that so a slightly miscalibrated client is flagged by the
 * session's rate checks rather than refused as malformed; a longer list is not
 * a report of a round at all.
 */
const MAX_CUT_EVENTS = 128;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isRivalKind = (value: unknown): value is RivalKind =>
  value === "rival" || value === "fast" || value === "hunter";

/**
 * One cut event from the request body, or null when a field is wrong.
 *
 * `kind` is narrowed here so only the engine's three labels can be stored; the
 * hunter label is then bounded by `readFinishInput`. Fields the contract does
 * not name are dropped.
 */
const readCutEvent = (value: unknown): CutEvent | null => {
  if (!isRecord(value)) return null;
  const { atMs, kind, rivalId, strainHeld } = value;
  if (!isFiniteNumber(atMs) || !isFiniteNumber(strainHeld)) return null;
  if (!isRivalKind(kind)) return null;
  if (typeof rivalId !== "string") return null;
  return { atMs, rivalId, kind, strainHeld };
};

/**
 * The finish body as the session takes it, or null when it is malformed.
 *
 * Beyond the per-field checks, the cut list is bounded: a list longer than one
 * round could hold is refused, and the hunter's 250-point base value is only
 * allowed once, never before it goes up. The run is simulated in the browser,
 * so these bounds keep the hunter label from being sprayed across a run; they
 * cannot prove the remaining labels honest.
 */
const readFinishInput = (
  body: unknown,
): { runId: number; events: CutEvent[]; telemetry: SoloTelemetry } | null => {
  if (!isRecord(body)) return null;

  const { events, runId, telemetry } = body;
  if (typeof runId !== "number" || !Number.isInteger(runId) || runId <= 0) {
    return null;
  }
  if (!Array.isArray(events) || !isRecord(telemetry)) return null;
  if (events.length > MAX_CUT_EVENTS) return null;

  const parsedEvents: CutEvent[] = [];
  for (const event of events) {
    const parsed = readCutEvent(event);
    if (!parsed) return null;
    parsedEvents.push(parsed);
  }

  const hunters = parsedEvents.filter((event) => event.kind === "hunter");
  if (hunters.length > 1) return null;
  if (hunters.some((event) => event.atMs < TUNING.hunterAtMs)) return null;

  const { holdMeanMs, holdSdMs, samples } = telemetry;
  if (
    !isFiniteNumber(samples) ||
    !isFiniteNumber(holdMeanMs) ||
    !isFiniteNumber(holdSdMs)
  ) {
    return null;
  }
  return {
    runId,
    events: parsedEvents,
    telemetry: { samples, holdMeanMs, holdSdMs },
  };
};

const internalError = (res: Response) => {
  res.status(500).json({ success: false, error: "Internal Server Error" });
};

const invalidReport = (res: Response) => {
  res
    .status(400)
    .json({ success: false, state: "invalid", error: "Invalid run report" });
};

export const arcadeRouter = Router();

/**
 * Open one of the day's solo runs.
 *
 * A write: it creates the run row and reports the runs left. A player with no
 * saved roll is sent to the registration card instead.
 */
arcadeRouter.post("/arcade/solo/start", async (req: Request, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const caller = requireIdentity(req, res);
    if (!caller) return;

    const started = await startSoloRun(Number(caller.userId));
    res.json({ success: true, ...started });
  } catch (e) {
    logger.error("[arcade] solo start failed:", e);
    internalError(res);
  }
});

/**
 * Close a run with the score the server recomputed from its cuts.
 *
 * The body is validated before the session sees it; a report the round could
 * not contain answers `invalid`, and a run that is missing, someone else's or
 * already closed answers `stale`, so a repeated finish cannot score twice.
 */
arcadeRouter.post(
  "/arcade/solo/finish",
  async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    try {
      const caller = requireIdentity(req, res);
      if (!caller) return;

      const input = readFinishInput(req.body);
      if (!input) {
        invalidReport(res);
        return;
      }

      const finished = await finishSoloRun({
        userId: Number(caller.userId),
        ...input,
      });
      if (finished === "stale") {
        res.status(409).json({
          success: false,
          state: "stale",
          error: "That run already finished.",
        });
        return;
      }
      if (finished === "invalid") {
        invalidReport(res);
        return;
      }

      res.json({ success: true, result: finished });
    } catch (e) {
      logger.error("[arcade] solo finish failed:", e);
      internalError(res);
    }
  },
);

/**
 * Mint a private duel room for a challenge link.
 *
 * The room lives in memory for ten minutes and its code is what the owner
 * shares; the owner's socket claims it with `host`, and a friend's `join`
 * opens the match. Minting is per-account, so a caller must prove identity.
 *
 * The shareable link is built here: the bot's username is server-side only, so
 * the browser is handed the direct link (`https://t.me/<bot>?startapp=duel_<code>`)
 * and never composes one itself.
 */
arcadeRouter.post("/arcade/duel/rooms", async (req: Request, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const caller = requireIdentity(req, res);
    if (!caller) return;

    const room = createChallengeRoom(Number(caller.userId), Date.now());
    res.json({
      success: true,
      ...room,
      link: appDirectLink(`duel/${room.code}`),
    });
  } catch (e) {
    logger.error("[arcade] duel room create failed:", e);
    internalError(res);
  }
});

/**
 * The day's board plus the caller's own place on it.
 *
 * The rows are the same for every caller but the place is not, so the whole
 * payload is private. Flagged and unranked runs never reach this read: the
 * model's board query excludes them.
 */
arcadeRouter.get("/arcade/board", async (req: Request, res: Response) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const caller = requireIdentity(req, res);
    if (!caller) return;

    const dayKey = istStamp().date;
    const [players, me] = await Promise.all([
      getArcadeBoard({ dayKey, limit: BOARD_LIMIT }),
      getArcadeRank({ dayKey, userId: Number(caller.userId) }),
    ]);

    // A hidden owner is not listed at all: the arcade board is a public
    // ranking and the switch means "keep me off the leaderboards". Everyone
    // else is named the way every board names players (never the portal name).
    const rows = (await withBoardIdentities(players))
      .filter((player) => !player.hidden)
      .map((player) => ({
        userId: player.userId,
        name: boardName(player),
        score: player.score,
        cuts: player.cuts,
      }));

    res.json({ success: true, dayKey, rows, me });
  } catch (e) {
    logger.error("[arcade] board read failed:", e);
    internalError(res);
  }
});
