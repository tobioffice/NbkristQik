import { turso } from "./db.js";

/**
 * The arcade store: Gaalipatam's solo runs and its duels.
 *
 * A solo run is opened when the player starts and closed exactly once, with the
 * score the server recomputed from the cut events. `finishArcadeRun` is a
 * guarded update on `active` rows, so a repeated finish cannot score twice.
 * The daily board reads each player's best finished, unflagged, ranked run and
 * joins `registrations` for the public display name (the roll when none is
 * set). A fourth run of the day is stored `ranked = 0`, so it is recorded for
 * detection without moving the board.
 *
 * Duels keep a win/loss record only: they never score on the board, and a
 * live duel is settled once.
 *
 * `getFlaggedArcadeRuns` is the operator's side of detection: the newest
 * flagged runs, with the checks that flagged them and their cut timeline.
 */

const num = (value: unknown): number => Number(value ?? 0);

const text = (value: unknown): string => String(value ?? "");

const nullableText = (value: unknown): string | null =>
  value == null ? null : String(value);

/** Column names currently on `arcade_runs` (empty for a missing table). */
const arcadeRunColumns = async (): Promise<Set<string>> => {
  const result = await turso.execute("PRAGMA table_info(arcade_runs)");
  return new Set(result.rows.map((row) => String(row.name)));
};

/**
 * `ALTER TABLE ... ADD COLUMN` only when the column is actually missing.
 *
 * `SCHEMA_VERSION` stays at 13: `initArcadeTables` runs unconditionally on
 * every boot, so a dev database created before `ranked` gains it here while a
 * fresh database gets it from the `CREATE TABLE`.
 */
const ensureArcadeRunColumn = async (
  column: string,
  definition: string,
): Promise<void> => {
  const columns = await arcadeRunColumns();
  if (columns.has(column)) return;

  await turso.execute(
    `ALTER TABLE arcade_runs ADD COLUMN ${column} ${definition}`,
  );
};

export const initArcadeTables = async (): Promise<void> => {
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS arcade_runs (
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
      ranked INTEGER NOT NULL DEFAULT 1,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  await turso.execute(`
    CREATE INDEX IF NOT EXISTS idx_arcade_runs_day
      ON arcade_runs (game, day_key, status, score);
  `);
  await turso.execute(`
    CREATE INDEX IF NOT EXISTS idx_arcade_runs_user
      ON arcade_runs (user_id, game, day_key);
  `);
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS arcade_duels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      code TEXT UNIQUE,
      p1_id INTEGER NOT NULL,
      p1_roll TEXT NOT NULL,
      p2_id INTEGER NOT NULL,
      p2_roll TEXT NOT NULL,
      winner_id INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
  `);
  await turso.execute(`
    CREATE INDEX IF NOT EXISTS idx_arcade_duels_user
      ON arcade_duels (p1_id, started_at);
  `);
  await turso.execute(`
    CREATE INDEX IF NOT EXISTS idx_arcade_duels_user2
      ON arcade_duels (p2_id, started_at);
  `);
  // A database already stamped at version 13 predates the `ranked` column.
  await ensureArcadeRunColumn("ranked", "INTEGER NOT NULL DEFAULT 1");
};

/** One solo run as stored, with its JSON payloads left as text. */
export interface ArcadeRunRow {
  id: number;
  game: string;
  mode: string;
  userId: number;
  rollNo: string;
  sectionKey: string | null;
  sectionLabel: string | null;
  dayKey: string;
  weekKey: string;
  season: string;
  score: number;
  cuts: number;
  longestStreak: number;
  /** The cut events with their timestamps, JSON. */
  events: string;
  /** The pointer sample summary, JSON. */
  telemetry: string;
  status: "active" | "done";
  flagged: boolean;
  flagReason: string | null;
  /** Whether the run may appear on the day's board (a fourth run is not). */
  ranked: boolean;
  startedAt: string;
  finishedAt: string | null;
}

const RUN_COLUMNS = `id, game, mode, user_id, roll_no, section_key, section_label,
  day_key, week_key, season, score, cuts, longest_streak, events, telemetry,
  status, flagged, flag_reason, ranked, started_at, finished_at`;

const runFromRow = (row: Record<string, unknown>): ArcadeRunRow => ({
  id: num(row.id),
  game: text(row.game),
  mode: text(row.mode),
  userId: num(row.user_id),
  rollNo: text(row.roll_no),
  sectionKey: nullableText(row.section_key),
  sectionLabel: nullableText(row.section_label),
  dayKey: text(row.day_key),
  weekKey: text(row.week_key),
  season: text(row.season),
  score: num(row.score),
  cuts: num(row.cuts),
  longestStreak: num(row.longest_streak),
  events: text(row.events),
  telemetry: text(row.telemetry),
  status: text(row.status) === "done" ? "done" : "active",
  flagged: num(row.flagged) === 1,
  flagReason: nullableText(row.flag_reason),
  ranked: num(row.ranked) === 1,
  startedAt: text(row.started_at),
  finishedAt: nullableText(row.finished_at),
});

export const createArcadeRun = async (input: {
  userId: number;
  rollNo: string;
  sectionKey: string | null;
  sectionLabel: string | null;
  dayKey: string;
  weekKey: string;
  season: string;
  startedAt: string;
}): Promise<number> => {
  const result = await turso.execute({
    sql: `INSERT INTO arcade_runs
            (game, mode, user_id, roll_no, section_key, section_label, day_key,
             week_key, season, started_at)
          VALUES ('gaalipatam', 'solo', ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      input.userId,
      input.rollNo.toUpperCase(),
      input.sectionKey,
      input.sectionLabel,
      input.dayKey,
      input.weekKey,
      input.season,
      input.startedAt,
    ],
  });
  return Number(result.lastInsertRowid);
};

export const getArcadeRun = async (
  id: number,
): Promise<ArcadeRunRow | null> => {
  const result = await turso.execute({
    sql: `SELECT ${RUN_COLUMNS} FROM arcade_runs WHERE id = ?`,
    args: [id],
  });
  return result.rows[0] ? runFromRow(result.rows[0]) : null;
};

/**
 * Close an active run, returning whether this call was the one that closed it.
 *
 * The `status = 'active'` guard is the double-finish protection: a second call
 * changes no row, so it neither scores nor overwrites the stored result.
 *
 * `ranked` is decided inside the same guarded statement: the subquery counts
 * the player's already-done runs for this `day_key`, so a run past the cap is
 * stored unranked and two finishes racing cannot both claim a place. The
 * subquery sees the table before this statement's own row changes, so a first
 * run counts no done runs and ranks; a fourth counts three and does not.
 */
export const finishArcadeRun = async (input: {
  id: number;
  score: number;
  cuts: number;
  longestStreak: number;
  events: string;
  telemetry: string;
  flagged: boolean;
  flagReason: string | null;
  /** The day's cap on ranked runs; a later run is stored unranked. */
  runsPerDay: number;
}): Promise<boolean> => {
  const result = await turso.execute({
    sql: `UPDATE arcade_runs
          SET score = ?, cuts = ?, longest_streak = ?, events = ?,
              telemetry = ?, status = 'done', flagged = ?, flag_reason = ?,
              finished_at = ?,
              ranked = CASE WHEN (
                SELECT COUNT(*) FROM arcade_runs AS earlier
                WHERE earlier.game = 'gaalipatam'
                  AND earlier.user_id = arcade_runs.user_id
                  AND earlier.day_key = arcade_runs.day_key
                  AND earlier.status = 'done'
              ) < ? THEN 1 ELSE 0 END
          WHERE id = ? AND status = 'active'`,
    args: [
      input.score,
      input.cuts,
      input.longestStreak,
      input.events,
      input.telemetry,
      input.flagged ? 1 : 0,
      input.flagReason,
      new Date().toISOString(),
      input.runsPerDay,
      input.id,
    ],
  });
  return Number(result.rowsAffected) === 1;
};

/**
 * How many solo runs the player has finished that day.
 *
 * Flagged runs still count against the daily cap: the attempt was played even
 * though the board will not show it.
 */
export const countDoneRuns = async (input: {
  userId: number;
  dayKey: string;
}): Promise<number> => {
  const result = await turso.execute({
    sql: `SELECT COUNT(*) AS n FROM arcade_runs
          WHERE game = 'gaalipatam' AND user_id = ? AND day_key = ?
            AND status = 'done'`,
    args: [input.userId, input.dayKey],
  });
  return num(result.rows[0]?.n);
};

/**
 * One day's board: each player's best finished, unflagged, ranked run, best
 * first. The public name is the registration display name, or the roll when
 * unset.
 */
export const getArcadeBoard = async (input: {
  dayKey: string;
  limit: number;
}): Promise<
  {
    userId: number;
    rollNo: string;
    displayName: string | null;
    score: number;
    cuts: number;
  }[]
> => {
  const result = await turso.execute({
    sql: `WITH best AS (
            SELECT user_id, roll_no, score, cuts,
                   ROW_NUMBER() OVER (
                     PARTITION BY user_id
                     ORDER BY score DESC, finished_at ASC, id ASC
                   ) AS rn
            FROM arcade_runs
            WHERE game = 'gaalipatam' AND day_key = ?
              AND status = 'done' AND flagged = 0 AND ranked = 1
          )
          SELECT b.user_id, b.roll_no, r.display_name AS display_name,
                 b.score, b.cuts
          FROM best b
          LEFT JOIN registrations r ON r.userId = CAST(b.user_id AS TEXT)
          WHERE b.rn = 1
          ORDER BY b.score DESC, b.user_id ASC
          LIMIT ?`,
    args: [input.dayKey, Math.max(1, Math.min(100, input.limit))],
  });
  return result.rows.map((row) => ({
    userId: num(row.user_id),
    rollNo: text(row.roll_no),
    displayName: nullableText(row.display_name),
    score: num(row.score),
    cuts: num(row.cuts),
  }));
};

/**
 * The player's place on the same board, with how many players are on it.
 * A player with no finished, unflagged, ranked run is ranked after every
 * player.
 */
export const getArcadeRank = async (input: {
  dayKey: string;
  userId: number;
}): Promise<{ rank: number; players: number }> => {
  const result = await turso.execute({
    sql: `WITH best AS (
            SELECT user_id, MAX(score) AS score
            FROM arcade_runs
            WHERE game = 'gaalipatam' AND day_key = ?
              AND status = 'done' AND flagged = 0 AND ranked = 1
            GROUP BY user_id
          )
          SELECT
            (SELECT COUNT(*) FROM best) AS players,
            (SELECT COUNT(*) FROM best
              WHERE score > COALESCE(
                (SELECT score FROM best WHERE user_id = ?), -1
              )) AS ahead`,
    args: [input.dayKey, input.userId],
  });
  const row = result.rows[0];
  return { rank: num(row?.ahead) + 1, players: num(row?.players) };
};

/** One cut in a flagged run's timeline, as the browser reported it. */
export interface FlaggedCut {
  atMs: number;
  kind: string;
  strainHeld: number;
}

/** One flagged solo run, shaped for the admin panel's Arcade view. */
export interface FlaggedRun {
  id: number;
  userId: number;
  rollNo: string;
  game: string;
  /** The IST day the run belongs to. */
  dayKey: string;
  score: number;
  cuts: number;
  /** The raw integer column (1): the query only returns flagged rows. */
  flagged: number;
  /** The advisory checks that flagged the run, one reason per check. */
  reasons: string[];
  /** The cuts the browser reported, in order, for the timeline. */
  events: FlaggedCut[];
  finishedAt: string | null;
}

/** The most flagged runs one panel load reads. */
const FLAGGED_RUNS_LIMIT = 100;

/**
 * Parse the stored events payload into a cut timeline.
 *
 * `finishSoloRun` writes this JSON, so it is normally well-formed; a bad or
 * missing blob degrades to an empty timeline rather than breaking the view.
 */
const flaggedCuts = (events: unknown): FlaggedCut[] => {
  try {
    const parsed: unknown = JSON.parse(String(events ?? "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.map((event) => {
      const cut = (event ?? {}) as Record<string, unknown>;
      return {
        atMs: num(cut.atMs),
        kind: text(cut.kind),
        strainHeld: num(cut.strainHeld),
      };
    });
  } catch {
    return [];
  }
};

/**
 * The newest flagged finished runs, for the admin's Arcade view.
 *
 * `flagged` is returned as the integer column (`1`), not the boolean the rest
 * of the model's `ArcadeRunRow` uses: the operator is reading the database
 * fact and the panel test pins it. The reasons split the stored
 * comma-separated flag list; the events become the cut timeline.
 */
export const getFlaggedArcadeRuns = async (
  limit: number,
): Promise<FlaggedRun[]> => {
  const result = await turso.execute({
    sql: `SELECT id, user_id, roll_no, game, day_key, score, cuts, flagged,
                 flag_reason, events, finished_at
          FROM arcade_runs
          WHERE status = 'done' AND flagged = 1
          ORDER BY COALESCE(finished_at, started_at) DESC, id DESC
          LIMIT ?`,
    args: [Math.max(1, Math.min(FLAGGED_RUNS_LIMIT, limit))],
  });
  return result.rows.map((row) => ({
    id: num(row.id),
    userId: num(row.user_id),
    rollNo: text(row.roll_no),
    game: text(row.game),
    dayKey: text(row.day_key),
    score: num(row.score),
    cuts: num(row.cuts),
    flagged: num(row.flagged),
    reasons: text(row.flag_reason)
      .split(",")
      .map((reason) => reason.trim())
      .filter(Boolean),
    events: flaggedCuts(row.events),
    finishedAt: nullableText(row.finished_at),
  }));
};

/** Open a duel. `code` is the challenge code for a link match, null for queue. */
export const createArcadeDuel = async (input: {
  mode: "queue" | "link";
  code: string | null;
  p1Id: number;
  p1Roll: string;
  p2Id: number;
  p2Roll: string;
  startedAt: string;
}): Promise<number> => {
  const result = await turso.execute({
    sql: `INSERT INTO arcade_duels
            (mode, code, p1_id, p1_roll, p2_id, p2_roll, status, started_at)
          VALUES (?, ?, ?, ?, ?, ?, 'live', ?)`,
    args: [
      input.mode,
      input.code,
      input.p1Id,
      input.p1Roll.toUpperCase(),
      input.p2Id,
      input.p2Roll.toUpperCase(),
      input.startedAt,
    ],
  });
  return Number(result.lastInsertRowid);
};

/**
 * Settle a live duel as done or void, returning whether this call settled it.
 * The `status = 'live'` guard means a repeated end cannot rewrite the verdict.
 */
export const finishArcadeDuel = async (input: {
  id: number;
  winnerId: number | null;
  durationMs: number;
  status: "done" | "void";
}): Promise<boolean> => {
  const result = await turso.execute({
    sql: `UPDATE arcade_duels
          SET winner_id = ?, duration_ms = ?, status = ?, finished_at = ?
          WHERE id = ? AND status = 'live'`,
    args: [
      input.winnerId,
      input.durationMs,
      input.status,
      new Date().toISOString(),
      input.id,
    ],
  });
  return Number(result.rowsAffected) === 1;
};

/**
 * A player's duel record. `streak` counts consecutive wins from the newest
 * finished duel; a loss or a draw ends it. Draws are neither wins nor losses.
 */
export const getDuelRecord = async (
  userId: number,
): Promise<{ wins: number; losses: number; streak: number }> => {
  const [totals, recent] = await turso.batch(
    [
      {
        sql: `SELECT
                COALESCE(SUM(CASE WHEN winner_id = ? THEN 1 ELSE 0 END), 0)
                  AS wins,
                COALESCE(SUM(CASE WHEN winner_id IS NOT NULL
                  AND winner_id <> ? THEN 1 ELSE 0 END), 0) AS losses
              FROM arcade_duels
              WHERE status = 'done' AND (p1_id = ? OR p2_id = ?)`,
        args: [userId, userId, userId, userId],
      },
      {
        sql: `SELECT winner_id FROM arcade_duels
              WHERE status = 'done' AND (p1_id = ? OR p2_id = ?)
              ORDER BY COALESCE(finished_at, started_at) DESC, id DESC`,
        args: [userId, userId],
      },
    ],
    "read",
  );

  let streak = 0;
  for (const row of recent.rows) {
    if (row.winner_id == null || num(row.winner_id) !== userId) break;
    streak += 1;
  }

  return {
    wins: num(totals.rows[0]?.wins),
    losses: num(totals.rows[0]?.losses),
    streak,
  };
};
