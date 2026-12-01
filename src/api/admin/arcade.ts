import type { Express, Request, Response } from "express";
import { getFlaggedArcadeRuns } from "../../db/arcade.model.js";
import { logger } from "../../config/logger.js";
import type { RequireAdmin } from "./auth.js";

/**
 * Gaalipatam's detection list, read-only, for the admin panel.
 *
 * Solo runs are browser-simulated, so the server recomputes the score and
 * flags a run whose cut events a human could not have played. A flag is
 * advisory: the run stays stored and off the board, and this is the only
 * place the operator sees why it was flagged. Nothing here is written back.
 */

/** Mounts GET {base}/arcade/flagged — the newest flagged solo runs. */
export const registerArcadeRoutes = (
  app: Express,
  base: string,
  requireAdmin: RequireAdmin,
): void => {
  app.get(
    `${base}/arcade/flagged`,
    requireAdmin,
    async (_req: Request, res: Response) => {
      try {
        const rows = await getFlaggedArcadeRuns(100);
        res.json({ rows });
      } catch (e) {
        logger.error("[admin] flagged arcade query failed:", e);
        res.status(500).json({ error: "Internal Server Error" });
      }
    },
  );
};
