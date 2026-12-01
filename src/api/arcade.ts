import { Router, type Request, type Response } from "express";
import { logger } from "../config/logger.js";
import { getArcadeBoard, getArcadeRank } from "../db/arcade.model.js";
import type { RivalKind } from "../games/gaalipatam/rules.js";
import {
  finishSoloRun,
  startSoloRun,
  type CutEvent,
  type SoloTelemetry,
} from "../games/gaalipatam/session.js";
import { istStamp } from "../games/time.js";
import { requireIdentity } from "./resolveUser.js";

/**
 * The arcade's solo evening, played inside the Mini App.
 *
 * The browser plays the round locally, so the server cannot prove the run was
 * honest. It does the next best thing: the score is always recomputed from the
 * cut events (never accepted from the client), and this boundary checks the
 * report's shape before the session sees it, so a malformed event cannot inflate
 * that score.
 */

/** The daily board is one screen: the day's top players. */
const BOARD_LIMIT = 50;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isRivalKind = (value: unknown): value is RivalKind =>
  value === "rival" || value === "fast" || value === "hunter";

/**
 * One cut event from the request body, or null when a field is wrong.
 *
 * `kind` is checked here, not trusted: the base score depends on it, so a
 * client that labelled every cut `hunter` would inflate the server's score if
 * this gate did not exist (R20). Fields the contract does not name are dropped.
 */
const readCutEvent = (value: unknown): CutEvent | null => {
  if (!isRecord(value)) return null;
  const { atMs, kind, rivalId, strainHeld } = value;
  if (!isFiniteNumber(atMs) || !isFiniteNumber(strainHeld)) return null;
  if (!isRivalKind(kind)) return null;
  if (typeof rivalId !== "string") return null;
  return { atMs, rivalId, kind, strainHeld };
};

/** The finish body as the session takes it, or null when it is malformed. */
const readFinishInput = (
  body: unknown,
): { runId: number; events: CutEvent[]; telemetry: SoloTelemetry } | null => {
  if (!isRecord(body)) return null;

  const { events, runId, telemetry } = body;
  if (typeof runId !== "number" || !Number.isInteger(runId) || runId <= 0) {
    return null;
  }
  if (!Array.isArray(events) || !isRecord(telemetry)) return null;

  const parsedEvents: CutEvent[] = [];
  for (const event of events) {
    const parsed = readCutEvent(event);
    if (!parsed) return null;
    parsedEvents.push(parsed);
  }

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
    const [rows, me] = await Promise.all([
      getArcadeBoard({ dayKey, limit: BOARD_LIMIT }),
      getArcadeRank({ dayKey, userId: Number(caller.userId) }),
    ]);

    res.json({ success: true, dayKey, rows, me });
  } catch (e) {
    logger.error("[arcade] board read failed:", e);
    internalError(res);
  }
});
