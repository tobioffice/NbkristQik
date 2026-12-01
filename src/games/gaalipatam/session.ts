import {
  countDoneRuns,
  createArcadeRun,
  finishArcadeRun,
  getArcadeRank,
  getArcadeRun,
} from "../../db/arcade.model.js";
import { seasonKey } from "../config.js";
import { loadPlayer } from "../player.js";
import { istStamp } from "../time.js";
import type { RivalKind } from "./rules.js";
import { MAX_STRAIN_RATE, scoreRun } from "./rules.js";
import { TUNING } from "./tuning.js";

/**
 * One solo run's server side: open it, validate what the browser reports, and
 * close it exactly once with the score the server recomputed.
 *
 * The browser plays the evening locally, so the server cannot prove the run
 * was honest. It does the next best thing: recompute the score from the cut
 * events, reject a report the round could not contain, and flag the runs whose
 * numbers are superhuman. A flag is advisory: the run is stored for the
 * admin's detection list and kept off the board, but it still counts against
 * the day's cap.
 */

/**
 * The fastest cut a run can sustain over the whole round, in milliseconds.
 *
 * The strain rate builds a cut far quicker in a burst, so this bounds the
 * average: more cuts than `roundMs / 1 600` cannot be played honestly.
 */
const SUSTAINED_CUT_INTERVAL_MS = 1_600;

/**
 * The shortest interval between two cuts the gusted engine allows, in
 * milliseconds: strain builds at about 1.82/s under a gust, which fills the
 * gauge in about 550 ms.
 */
const MIN_CUT_INTERVAL_MS = 550;

/**
 * How many cuts fit in one streak window at the physical minimum: cuts at 0,
 * 550, ... 5 500 ms are eleven in six seconds. A window holding more than
 * this is an impossible streak, not a lucky one.
 */
const MAX_STREAK_WINDOW_CUTS =
  Math.floor(TUNING.streakWindowMs / MIN_CUT_INTERVAL_MS) + 1;

/** A finished run with fewer pointer samples than this cannot be verified. */
const MIN_TELEMETRY_SAMPLES = 30;

/** A run this long with no spread in its hold times looks like constant input. */
const CONSTANT_INPUT_CUTS = 10;

/** The hold-time spread, in milliseconds, under which input looks constant. */
const MIN_HOLD_SD_MS = 15;

/**
 * How far a report may disagree with the server's clock, in milliseconds.
 *
 * The client's start call and the clock's own skew are not exact, so a finish
 * a little early and a cut stamped a little late are still a played evening.
 */
const FINISH_TOLERANCE_MS = 1_000;

/**
 * The earliest point an honest evening can end before the clock.
 *
 * The hunter is the only thing that ends the evening early: it goes up at
 * `hunterAtMs`, and a finish that arrives before that cannot describe a played
 * round. A script that starts and reports at once is refused here; a played
 * run that lost to the hunter is stored like any other.
 */
const EARLIEST_EARLY_END_MS = TUNING.hunterAtMs - FINISH_TOLERANCE_MS;

/**
 * The longest step the solo view simulates in one animation frame.
 *
 * `Gaali.tsx` caps a frame at 50 ms, so the browser's strain gauge can never
 * gain more than one such step between the value it reports and the clamp.
 */
const CLIENT_STEP_MS = 50;

/**
 * The lowest pre-cut strain an honest hold can report.
 *
 * The browser captures `strainHeld` before the step that fills the gauge, so
 * the last honest value is at least one step below the cut threshold. Deriving
 * the floor from `MAX_STRAIN_RATE` keeps this bound in step with the rules
 * instead of repeating their strain formula here.
 */
const MIN_HONEST_STRAIN_HELD = 1 - MAX_STRAIN_RATE * (CLIENT_STEP_MS / 1_000);

/**
 * The least number of cuts a run needs before its rival kinds say anything.
 *
 * The evening alternates rival and fast kites; by eight cuts a played run has
 * seen both labels, and a repeated rival id is impossible because every spawn
 * gets a fresh id.
 */
const KINDS_CHECK_CUTS = 8;

/**
 * Why a report is unscorable rather than merely suspicious: a cut outside the
 * round, or events out of order. `finishSoloRun` answers "invalid" for these
 * instead of storing a score computed from them.
 */
const EVENT_WINDOW_FLAG = "event_window";
const EVENT_ORDER_FLAG = "event_order";

/** One rival cut, as the browser reports it. */
export interface CutEvent {
  /** How far into the round the cut landed, in milliseconds. */
  atMs: number;
  /** Which rival was cut. */
  rivalId: string;
  kind: RivalKind;
  /** The strain the line held before the cutting step, 0 to 1. */
  strainHeld: number;
}

/** The pointer summary that accompanies a finished solo run. */
export interface SoloTelemetry {
  samples: number;
  holdMeanMs: number;
  holdSdMs: number;
}

export interface SoloFinishInput {
  userId: number;
  runId: number;
  events: CutEvent[];
  telemetry: SoloTelemetry;
}

/** What a run reports once the server has closed it. */
export interface SoloResult {
  score: number;
  cuts: number;
  longestStreak: number;
  /** 0 when the run is unranked: a fourth run of the day. */
  rank: number;
  players: number;
  runsLeft: number;
  flagged: boolean;
}

export type SoloStart =
  | { state: "needs-roll" }
  | { state: "playing"; runId: number; runsLeft: number };

/** Whether the flags mean the report must be rejected rather than flagged. */
const unscorable = (flags: string[]): boolean =>
  flags.includes(EVENT_WINDOW_FLAG) || flags.includes(EVENT_ORDER_FLAG);

/**
 * Whether any sliding streak window holds more cuts than the engine allows.
 *
 * The times are sorted first, so a shuffled report cannot hide a burst from
 * the check; each right edge shrinks its left until the span fits one
 * `TUNING.streakWindowMs` window, and the window's count is compared with the
 * physical maximum.
 */
const hasImpossibleStreak = (events: CutEvent[]): boolean => {
  const times = events.map((event) => event.atMs).sort((a, b) => a - b);

  let windowStart = 0;
  for (let windowEnd = 0; windowEnd < times.length; windowEnd += 1) {
    while (times[windowEnd] - times[windowStart] > TUNING.streakWindowMs) {
      windowStart += 1;
    }
    if (windowEnd - windowStart + 1 > MAX_STREAK_WINDOW_CUTS) return true;
  }
  return false;
};

/**
 * Check a finished run and recompute its score.
 *
 * The score always comes from the cut events, never from the browser. Events
 * must sit inside the round and arrive strictly in order, because `scoreRun`
 * trusts the order it is handed. The remaining checks are the detection
 * heuristics: more cuts than the strain rates allow, more cuts inside one
 * streak window than the engine can physically land, every hold at the
 * clamped cut strain (a real hold is always below it), a hold far below the
 * threshold an honest cut can reach, rival kinds a real evening cannot report,
 * a repeated rival, no spread in the hold times, and no pointer samples at
 * all.
 */
export const validateSoloRun = (input: {
  events: CutEvent[];
  telemetry: SoloTelemetry;
  roundMs: number;
}): { flags: string[]; score: number; cuts: number; longestStreak: number } => {
  const { events, telemetry, roundMs } = input;
  const flags: string[] = [];

  const insideRound = events.every(
    (event) => event.atMs >= 0 && event.atMs <= roundMs,
  );
  if (!insideRound) flags.push(EVENT_WINDOW_FLAG);

  const inOrder = events.every(
    (event, index) => index === 0 || event.atMs > events[index - 1].atMs,
  );
  if (!inOrder) flags.push(EVENT_ORDER_FLAG);

  if (events.length * SUSTAINED_CUT_INTERVAL_MS > roundMs) {
    flags.push("cut_rate");
  }

  if (hasImpossibleStreak(events)) flags.push("impossible_streak");

  if (events.length > 0 && events.every((event) => event.strainHeld === 1)) {
    flags.push("perfect_holds");
  }

  // The browser captures the strain held before the cutting step, so an honest
  // hold is never at the clamp and never far below it either: one 50 ms step
  // cannot add more than `MAX_STRAIN_RATE * 0.05` strain.
  if (
    events.some(
      (event) =>
        event.strainHeld >= 1 || event.strainHeld < MIN_HONEST_STRAIN_HELD,
    )
  ) {
    flags.push("impossible_hold");
  }

  // The evening alternates rival and fast kites, and a played run of this
  // length has seen both; a single kind means the labels were picked, not
  // earned.
  if (
    events.length >= KINDS_CHECK_CUTS &&
    !(
      events.some((event) => event.kind === "rival") &&
      events.some((event) => event.kind === "fast")
    )
  ) {
    flags.push("implausible_kinds");
  }

  // Every spawn gets a fresh id, so an honest run never reports a rival twice.
  if (new Set(events.map((event) => event.rivalId)).size !== events.length) {
    flags.push("duplicate_rival");
  }

  if (
    events.length >= CONSTANT_INPUT_CUTS &&
    telemetry.holdSdMs < MIN_HOLD_SD_MS
  ) {
    flags.push("constant_input");
  }

  if (telemetry.samples < MIN_TELEMETRY_SAMPLES) flags.push("no_telemetry");

  return { flags, ...scoreRun(events) };
};

/**
 * Open one of the day's solo runs for a player.
 *
 * A player with no saved roll is sent to the registration card instead. The
 * cap is read before the row exists; a run past the cap still opens, so the
 * browser can play it and the finish records it for detection, unranked.
 */
export const startSoloRun = async (userId: number): Promise<SoloStart> => {
  const player = await loadPlayer(userId);
  if (!player) return { state: "needs-roll" };

  const stamp = istStamp();
  const done = await countDoneRuns({ userId, dayKey: stamp.date });
  const runId = await createArcadeRun({
    userId,
    rollNo: player.rollNo,
    sectionKey: player.sectionKey,
    sectionLabel: player.sectionLabel,
    dayKey: stamp.date,
    weekKey: stamp.week,
    season: seasonKey(),
    startedAt: new Date().toISOString(),
  });

  return {
    state: "playing",
    runId,
    runsLeft: Math.max(0, TUNING.runsPerDay - done),
  };
};

/**
 * Close a solo run with the score the server recomputed from its events.
 *
 * A missing run, another player's run, or a run that is already done all
 * answer "stale": the guarded close in the model means a repeated finish can
 * never score twice. A report the round could not contain answers "invalid"
 * and is not stored; that includes a finish arriving before the evening could
 * have been played at all (the hunter is the earliest honest ending) or a cut
 * stamped later than the server has been observing. Otherwise the stored
 * score, cuts, streak and flags are the server's figures, and the result
 * reports the run's rank and the day's runs left. Whether the run is ranked (a
 * fourth run of the day is not) is decided by the guarded close itself, so two
 * finishes racing cannot both rank.
 */
export const finishSoloRun = async (
  input: SoloFinishInput,
): Promise<SoloResult | "stale" | "invalid"> => {
  const run = await getArcadeRun(input.runId);
  if (!run || run.userId !== input.userId || run.status !== "active") {
    return "stale";
  }

  // The server observed the evening from the moment it opened the run; the
  // client's own clock is never read. A finish is only scorable when the
  // server has been observing long enough for the round the report describes:
  // at least until the hunter could have ended it, and at least up to the last
  // cut the report claims. A full evening satisfies both; so does an evening
  // the hunter cut short.
  const startedAtMs = Date.parse(run.startedAt);
  const observedMs = Date.now() - startedAtMs;
  const lastReportedMs = input.events.reduce(
    (latest, event) => Math.max(latest, event.atMs),
    0,
  );
  if (
    !Number.isFinite(startedAtMs) ||
    observedMs < EARLIEST_EARLY_END_MS ||
    observedMs + FINISH_TOLERANCE_MS < lastReportedMs
  ) {
    return "invalid";
  }

  const validation = validateSoloRun({
    events: input.events,
    telemetry: input.telemetry,
    roundMs: TUNING.roundMs,
  });
  if (unscorable(validation.flags)) return "invalid";

  // Kept for the "runs left" display only: the ranked decision now belongs to
  // the guarded update, which counts the day's done runs in the same
  // statement, so two racing finishes cannot both slip inside the cap.
  const done = await countDoneRuns({
    userId: input.userId,
    dayKey: run.dayKey,
  });
  const flagged = validation.flags.length > 0;

  const closed = await finishArcadeRun({
    id: run.id,
    score: validation.score,
    cuts: validation.cuts,
    longestStreak: validation.longestStreak,
    events: JSON.stringify(input.events),
    telemetry: JSON.stringify(input.telemetry),
    flagged,
    flagReason: flagged ? validation.flags.join(", ") : null,
    runsPerDay: TUNING.runsPerDay,
  });
  if (!closed) return "stale";

  // Whether the close ranked the run is the stored row's fact, never the
  // pre-close read's guess.
  const stored = await getArcadeRun(run.id);
  const ranked = stored?.ranked === true;
  const rank = ranked
    ? await getArcadeRank({ dayKey: run.dayKey, userId: input.userId })
    : { rank: 0, players: 0 };

  return {
    score: validation.score,
    cuts: validation.cuts,
    longestStreak: validation.longestStreak,
    rank: rank.rank,
    players: rank.players,
    runsLeft: Math.max(0, TUNING.runsPerDay - done - 1),
    flagged,
  };
};
