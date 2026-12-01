/**
 * Every number the evening is tuned on, in one frozen object.
 *
 * The solo simulation in the browser and the server-side duel both read from
 * here, so a tuning change reaches both at once.
 */
export const TUNING = Object.freeze({
  roundMs: 60_000,
  duelMs: 45_000,
  rivalsStart: 2,
  rivalsMax: 3,
  hunterAtMs: 25_000,
  gustEveryMs: Object.freeze([7_000, 12_000]),
  gustLengthMs: 1_700,
  gustStrain: 1.35,
  /**
   * How fast a string sways, in milliseconds per unit of phase.
   *
   * The server judges a crossing and the browser paints the strings at this
   * same rate, so the line the rules see is the line the player sees.
   */
  playerSwayMs: 620,
  /** How many segments a string is sampled into, for judging and for drawing. */
  stringSamples: 16,
  sawMinSpeed: 70,
  strainBase: 0.5,
  strainSpeedDivisor: 900,
  strainTension: 0.35,
  escapeBase: 0.5,
  escapeClimb: 0.3,
  streakWindowMs: 6_000,
  multiplierStep: 0.5,
  multiplierCap: 3,
  baseScores: Object.freeze({ rival: 100, fast: 150, hunter: 250 }),
  dodgeDistance: 130,
  dodgeMs: 340,
  disconnectGraceMs: 5_000,
  queueWaitMs: 12_000,
  challengeTtlMs: 600_000,
  runsPerDay: 3,
  runsRivals: 2,
  bounds: Object.freeze({ margin: 22, floorRatio: 0.8 }),
});
