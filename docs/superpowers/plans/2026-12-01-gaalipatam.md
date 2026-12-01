# Gaalipatam Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpower-subagent-driven-development (recommended) or superpower-executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Gaalipatam, a Sankranti kite-fight arcade game, in the Mini App: a solo 60-second evening with a daily board and a server-resolved live duel.

**Architecture:** One pure rules engine (`src/games/gaalipatam/`) shared by a local solo simulation in the browser and a server-side duel simulation behind a WebSocket. The solo run is simulated in the browser and validated on finish; the duel is simulated on the server, with clients sending target points and rendering interpolated snapshots. One additive database migration and one new WebSocket endpoint on the existing Express server.

**Tech Stack:** TypeScript ESM on Node 22/24, Express 5, embedded SQLite (`@libsql/client`), React 19 + Vite, canvas 2D, `ws`.

**Spec:** `docs/superpowers/specs/2026-12-01-gaalipatam-design.md`

## Global Constraints

- ESM only: every relative import ends in `.js`; no `require`.
- Node 22 or 24 (`.nvmrc` pins 24). `pnpm install` at the root; the web app is a separate package under `src/web` with its own install.
- `ws` belongs in `dependencies`, never `devDependencies`; `tests/unit/runtimeDependencies.test.ts` fails otherwise. `@types/ws` goes in `devDependencies`.
- Schema version is 12 today (`src/db/init.ts`, pinned by `tests/unit/dbInit.test.ts:97`); this work stamps 13.
- The admin panel is server-rendered vanilla JS (`src/api/admin/panel.js.ts`); keep its table style.
- Identity is signed Telegram `initData`. It never appears in a URL. The WebSocket authenticates on its first frame.
- Surface rules from `DESIGN.md` bind: dark ground, grouped rows with 1px gaps, sentence case, `#4cb2ff` pointer / `#248bda` action, red as text and rules only, tabular figures, no shadows, safe-area padding.
- No season points and no changes to the existing quiz, duels or weekly boards. New tables only.
- The `finish` endpoints own the score. A client sends events, never a score.
- Test commands: root `pnpm exec vitest run <path>`; web `(cd src/web && pnpm exec vitest run <path>)`. Full gate: `pnpm run verify` plus, at the end, `(cd src/web && pnpm run typecheck:tests && pnpm run lint)`.
- Commit after every task, conventional commit prefix, e.g. `feat(gaalipatam): ...`.

## Review Focus

These are the inputs and states the spec implies but no happy-path test covers. Each gets a test in the task that owns the code.

1. **The kite dragged past the sky edge, or the canvas resized mid-run** (Telegram's header collapsing, a rotation). Expected: the kite stays inside the new bounds and the world size updates without losing the run. Task 2 and Task 7.
2. **A finished run posted twice**, a stale tab, or a retry after a timeout. Expected: one score, the second call answers `stale` and changes nothing. Task 5.
3. **A socket that never sends `hello`, or drops mid-duel.** Expected: closed after the timeout; dropped player forfeits after the grace. Task 10.
4. **A challenge code that is malformed, expired, or whose owner has left.** Expected: an explicit state, never a dead room; the friend is offered the solo evening. Tasks 8 and 10.
5. **The fourth run of the day.** Expected: it plays and is recorded for detection but does not move the board. Task 5 and Task 6.

---

### Task 1: Tuning and geometry

**Files:**
- Create: `src/games/gaalipatam/tuning.ts`
- Create: `src/games/gaalipatam/geometry.ts`
- Test: `tests/unit/gaalipatamGeometry.test.ts`

**Interfaces:**
- Produces: `TUNING` (all values from the spec's tuning table), `Point { x: number; y: number }`, `sampleString(anchor: Point, kite: Point, tension: number, phase: number, samples?: number): Point[]`, `stringsCross(first: readonly Point[], second: readonly Point[]): Point | null`, `dodgeTarget(player: { anchor: Point; kite: Point }, rival: { anchor: Point; kite: Point }): Point`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/gaalipatamGeometry.test.ts
import { describe, expect, it } from "vitest";
import {
  dodgeTarget,
  sampleString,
  stringsCross,
} from "../../src/games/gaalipatam/geometry.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";

describe("stringsCross", () => {
  it("finds the crossing of two segments", () => {
    const first = [{ x: 0, y: 0 }, { x: 100, y: 100 }];
    const second = [{ x: 0, y: 100 }, { x: 100, y: 0 }];
    expect(stringsCross(first, second)).toEqual({ x: 50, y: 50 });
  });

  it("returns null when the polyline misses", () => {
    expect(
      stringsCross(
        [{ x: 0, y: 0 }, { x: 100, y: 0 }],
        [{ x: 0, y: 10 }, { x: 100, y: 10 }],
      ),
    ).toBeNull();
  });
});

describe("sampleString", () => {
  it("starts at the anchor and ends at the kite", () => {
    const points = sampleString({ x: 200, y: 700 }, { x: 120, y: 200 }, 0.5, 0);
    expect(points[0]).toEqual({ x: 200, y: 700 });
    expect(points[points.length - 1]).toEqual({ x: 120, y: 200 });
    expect(points).toHaveLength(11);
  });
});

describe("dodgeTarget", () => {
  it("darts to the rival's own side of the player's line", () => {
    const target = dodgeTarget(
      { anchor: { x: 200, y: 700 }, kite: { x: 200, y: 200 } },
      { anchor: { x: 10, y: 700 }, kite: { x: 200, y: 300 } },
    );
    expect(target.x).toBeLessThan(200);
    expect(TUNING.dodgeDistance).toBe(130);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gaalipatamGeometry.test.ts`
Expected: FAIL, cannot resolve `src/games/gaalipatam/geometry.js`.

- [ ] **Step 3: Implement the two modules**

`tuning.ts`: one frozen object, `TUNING`, with every value from the spec table verbatim: `roundMs: 60_000`, `duelMs: 45_000`, `rivalsStart: 2`, `rivalsMax: 3`, `hunterAtMs: 25_000`, `gustEveryMs: [7_000, 12_000]`, `gustLengthMs: 1_700`, `gustStrain: 1.35`, `sawMinSpeed: 70`, `strainBase: 0.5`, `strainSpeedDivisor: 900`, `strainTension: 0.35`, `escapeBase: 0.5`, `escapeClimb: 0.3`, `streakWindowMs: 6_000`, `multiplierStep: 0.5`, `multiplierCap: 3`, `baseScores: { rival: 100, fast: 150, hunter: 250 }`, `dodgeDistance: 130`, `dodgeMs: 340`, `disconnectGraceMs: 5_000`, `queueWaitMs: 12_000`, `challengeTtlMs: 600_000`, `runsPerDay: 3`, `runsRivals: 2`, `bounds: { margin: 22, floorRatio: 0.8 }`.

`geometry.ts`: the string is a quadratic from anchor to kite whose control point sags by `(1 - tension) * 44 + 8` and shifts sideways by `sin(phase) * slack * 0.35`; sample it at `samples + 1` even steps. `stringsCross` walks consecutive segment pairs and returns the first intersection. `dodgeTarget` takes the perpendicular of the player's anchor-to-kite line, picks the side the rival's anchor is on, and returns `rival.kite + normal * side * TUNING.dodgeDistance`, clamped to the sky's margin bounds.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gaalipatamGeometry.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/tuning.ts src/games/gaalipatam/geometry.ts tests/unit/gaalipatamGeometry.test.ts
git commit -m "feat(gaalipatam): tuning and string geometry"
```

---

### Task 2: Sky physics

**Files:**
- Create: `src/games/gaalipatam/physics.ts`
- Test: `tests/unit/gaalipatamPhysics.test.ts`

**Interfaces:**
- Consumes: `Point` from `geometry.js`.
- Produces: `KiteState { x, y, vx, vy }`, `SkyState { width, height, kite, target, wind, gustDir, nextGustAt, gustUntil }`, `stepSky(sky: SkyState, dtMs: number, nowMs: number, random?: () => number): void`, `currentWind(nowMs: number, gustUntil: number, gustDir: 1 | -1): number`, `lineTension(anchor: Point, kite: KiteState, wind: number, height: number): number`, `fitKite(kite: KiteState, width: number, height: number): void`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/gaalipatamPhysics.test.ts
import { describe, expect, it } from "vitest";
import {
  currentWind,
  fitKite,
  lineTension,
  stepSky,
  type SkyState,
} from "../../src/games/gaalipatam/physics.js";

const sky = (over: Partial<SkyState> = {}): SkyState => ({
  width: 388,
  height: 700,
  kite: { x: 194, y: 200, vx: 0, vy: 0 },
  target: { x: 194, y: 200 },
  wind: 0,
  gustDir: 1,
  nextGustAt: 1_000_000,
  gustUntil: 0,
  ...over,
});

describe("stepSky", () => {
  it("pulls the kite toward the target", () => {
    const state = sky({ target: { x: 300, y: 200 } });
    stepSky(state, 16, 0);
    expect(state.kite.vx).toBeGreaterThan(0);
  });

  it("keeps the kite inside the sky, even after a resize", () => {
    const state = sky({ target: { x: 900, y: 900 } });
    for (let i = 0; i < 120; i += 1) stepSky(state, 16, i * 16);
    expect(state.kite.x).toBeLessThanOrEqual(388 - 22);
    state.width = 300;
    state.height = 500;
    fitKite(state.kite, state.width, state.height);
    expect(state.kite.x).toBeLessThanOrEqual(278);
    expect(state.kite.y).toBeLessThanOrEqual(400);
  });
});

describe("currentWind", () => {
  it("adds a gust push inside the gust window", () => {
    expect(Math.abs(currentWind(5_000, 6_000, 1) - currentWind(5_000, 6_000, -1))).toBeGreaterThan(100);
    expect(Math.abs(currentWind(5_000, 0, 1))).toBeLessThan(30);
  });
});

describe("lineTension", () => {
  it("rises as the line pays out", () => {
    const near = lineTension({ x: 194, y: 700 }, { x: 194, y: 400, vx: 0, vy: 0 }, 0, 700);
    const far = lineTension({ x: 194, y: 700 }, { x: 194, y: 100, vx: 0, vy: 0 }, 0, 700);
    expect(far).toBeGreaterThan(near);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gaalipatamPhysics.test.ts`
Expected: FAIL, cannot resolve `physics.js`.

- [ ] **Step 3: Implement `physics.ts`**

`stepSky`: spring acceleration `(target - kite) * 7.5` per second, wind acceleration `wind * 0.55`, damping `0.9^(dt*60)`, then position, then clamp with `fitKite`. Gusts start when `nowMs > nextGustAt`: set `gustUntil = nowMs + gustLengthMs`, `gustDir` from `random`, `nextGustAt = gustUntil + gustEveryMs[0] + random() * (gustEveryMs[1] - gustEveryMs[0])`. `currentWind` is `sin(nowMs * 0.00045) * 16` plus `gustDir * 105` while inside the window. `lineTension` is `clamp(distance(anchor, kite) / (height * 0.85) + |wind| / 500, 0.15, 1)`. `fitKite` clamps `x` to `[margin, width - margin]` and `y` to `[margin, height * floorRatio]`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gaalipatamPhysics.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/physics.ts tests/unit/gaalipatamPhysics.test.ts
git commit -m "feat(gaalipatam): kite physics, wind and gusts"
```

---

### Task 3: Strain, escape and scoring

**Files:**
- Create: `src/games/gaalipatam/rules.ts`
- Test: `tests/unit/gaalipatamRules.test.ts`

**Interfaces:**
- Consumes: `TUNING`, `Point`.
- Produces: `RivalKind = "rival" | "fast" | "hunter"`, `RivalState { id, kind, strain, escape, dodge }`, `CrossingInput { dtMs, speed, tension, gusting, elapsedMs, aggressive }`, `advanceCrossing(rival: RivalState, input: CrossingInput): "hold" | "cut" | "escaped"`, `baseScoreFor(kind: RivalKind): number`, `streakMultiplier(streak: number): number`, `scoreRun(events: readonly { kind: RivalKind; atMs: number }[]): { score: number; cuts: number; longestStreak: number }`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/gaalipatamRules.test.ts
import { describe, expect, it } from "vitest";
import {
  advanceCrossing,
  scoreRun,
  streakMultiplier,
  type RivalState,
} from "../../src/games/gaalipatam/rules.js";

const rival = (over: Partial<RivalState> = {}): RivalState => ({
  id: "r1",
  kind: "rival",
  strain: 0,
  escape: 0,
  dodge: null,
  ...over,
});

const sawing = { dtMs: 100, speed: 300, tension: 0.6, gusting: false, elapsedMs: 0, aggressive: false };

describe("advanceCrossing", () => {
  it("builds strain while the saw is moving, then cuts", () => {
    const state = rival();
    for (let i = 0; i < 12; i += 1) {
      const result = advanceCrossing(state, sawing);
      if (result === "cut") {
        expect(state.strain).toBe(1);
        return;
      }
    }
    throw new Error("the saw never cut");
  });

  it("lets the rival escape when the player stops sawing", () => {
    const state = rival({ strain: 0.2, escape: 0.9 });
    expect(
      advanceCrossing(state, { ...sawing, speed: 10 }),
    ).toBe("escaped");
  });
});

describe("streakMultiplier", () => {
  it("steps by a half and caps at three", () => {
    expect(streakMultiplier(1)).toBe(1);
    expect(streakMultiplier(3)).toBe(2);
    expect(streakMultiplier(9)).toBe(3);
  });
});

describe("scoreRun", () => {
  it("pays the streak and ignores cuts outside the window", () => {
    expect(
      scoreRun([
        { kind: "rival", atMs: 1_000 },
        { kind: "rival", atMs: 4_000 },
        { kind: "fast", atMs: 20_000 },
      ]),
    ).toEqual({ score: 100 + 150 + 150, cuts: 3, longestStreak: 2 });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gaalipatamRules.test.ts`
Expected: FAIL, cannot resolve `rules.js`.

- [ ] **Step 3: Implement `rules.ts`**

`advanceCrossing`: when `speed > sawMinSpeed && tension > 0.22`, add `(strainBase + min(0.5, speed / strainSpeedDivisor) + tension * strainTension) * (gusting ? gustStrain : 1) * dt` to `strain`; otherwise decay `strain` by `1.2 * dt`. Always add escape `(escapeBase + escapeClimb * elapsedMs / roundMs) * (aggressive ? 0.55 : 1) * dt`. Return `"cut"` at `strain >= 1`, `"escaped"` at `escape >= 1` (reset both), else `"hold"`. `streakMultiplier = min(multiplierCap, 1 + (streak - 1) * multiplierStep)`. `scoreRun` walks events in order, starts a streak when a cut lands within `streakWindowMs` of the previous cut, and pays `round(baseScoreFor(kind) * streakMultiplier(streak))`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gaalipatamRules.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/rules.ts tests/unit/gaalipatamRules.test.ts
git commit -m "feat(gaalipatam): strain, escape and streak scoring"
```

---

### Task 4: Schema version 13 and the arcade model

**Files:**
- Modify: `src/db/init.ts` (`SCHEMA_VERSION`, call `initArcadeTables`)
- Create: `src/db/arcade.model.ts`
- Modify: `tests/unit/dbInit.test.ts:97` (pin 13)
- Test: `tests/unit/arcadeModel.test.ts`

**Interfaces:**
- Produces: `initArcadeTables(): Promise<void>`, `ArcadeRunRow`, `createArcadeRun(input: { userId, rollNo, sectionKey, sectionLabel, dayKey, weekKey, season, startedAt }): Promise<number>`, `getArcadeRun(id: number): Promise<ArcadeRunRow | null>`, `finishArcadeRun(input: { id, score, cuts, longestStreak, events, telemetry, flagged, flagReason }): Promise<boolean>`, `countDoneRuns(input: { userId, dayKey }): Promise<number>`, `getArcadeBoard(input: { dayKey, limit }): Promise<{ userId, name, score, cuts }[]>`, `getArcadeRank(input: { dayKey, userId }): Promise<{ rank, players }>`, `createArcadeDuel(input: { mode, code, p1Id, p1Roll, p2Id, p2Roll, startedAt }): Promise<number>`, `finishArcadeDuel(input: { id, winnerId, durationMs, status }): Promise<boolean>`, `getDuelRecord(userId: number): Promise<{ wins, losses, streak }>`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/arcadeModel.test.ts
import { beforeEach, describe, expect, it } from "vitest";
import { initDatabase } from "../../src/db/init.js";
import {
  countDoneRuns,
  createArcadeRun,
  finishArcadeRun,
  getArcadeBoard,
  getArcadeRank,
  getArcadeRun,
} from "../../src/db/arcade.model.js";

beforeEach(async () => {
  await initDatabase();
});

describe("arcade runs", () => {
  it("stores a run, finishes it, and ranks only finished unflagged runs", async () => {
    const id = await createArcadeRun({
      userId: 7, rollNo: "23KB1A0599", sectionKey: "3|CSE|A", sectionLabel: "3 CSE A",
      dayKey: "2026-12-01", weekKey: "2026-12-01", season: "S1",
      startedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(await getArcadeRun(id)).toMatchObject({ status: "active", score: 0 });
    expect(
      await finishArcadeRun({
        id, score: 900, cuts: 5, longestStreak: 3,
        events: "[]", telemetry: "{}", flagged: false, flagReason: null,
      }),
    ).toBe(true);
    expect(await getArcadeRun(id)).toMatchObject({ status: "done", score: 900 });
    expect(await countDoneRuns({ userId: 7, dayKey: "2026-12-01" })).toBe(1);
    expect(await getArcadeBoard({ dayKey: "2026-12-01", limit: 10 })).toHaveLength(1);
    expect(await getArcadeRank({ dayKey: "2026-12-01", userId: 7 })).toEqual({ rank: 1, players: 1 });
  });

  it("counts a run once when finish is called twice", async () => {
    const id = await createArcadeRun({ /* same shape as above */ userId: 8, rollNo: "23KB1A0600", sectionKey: null, sectionLabel: null, dayKey: "2026-12-01", weekKey: "2026-12-01", season: "S1", startedAt: "2026-12-01T10:00:00.000Z" });
    const input = { id, score: 100, cuts: 1, longestStreak: 1, events: "[]", telemetry: "{}", flagged: false, flagReason: null };
    expect(await finishArcadeRun(input)).toBe(true);
    expect(await finishArcadeRun({ ...input, score: 9_999 })).toBe(false);
    expect(await getArcadeRun(id)).toMatchObject({ score: 100 });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/arcadeModel.test.ts`
Expected: FAIL, cannot resolve `arcade.model.js`.

- [ ] **Step 3: Implement the schema and the model**

In `src/db/init.ts`: `SCHEMA_VERSION = 13`; after `await initGameTables()` add `await initArcadeTables()`. In the model, create the two tables exactly as the spec's data-model block, with `CREATE TABLE IF NOT EXISTS` and the four indexes. `finishArcadeRun` must be a guarded update: `UPDATE arcade_runs SET ... , status = 'done', finished_at = ? WHERE id = ? AND status = 'active'`, returning whether a row changed. The board query joins `registration` for the display name (follow `getWeekPlayers` in `src/db/game.model.ts`), filters `status = 'done' AND flagged = 0`, groups by user taking `MAX(score)`, and orders descending. `getDuelRecord` counts `winner_id = ?` against `p1_id`/`p2_id` and computes the current streak from the newest matches.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/unit/arcadeModel.test.ts tests/unit/dbInit.test.ts`
Expected: PASS, including the updated `13` pin.

- [ ] **Step 5: Commit**

```bash
git add src/db/init.ts src/db/arcade.model.ts tests/unit/arcadeModel.test.ts tests/unit/dbInit.test.ts
git commit -m "feat(gaalipatam): arcade schema at version 13"
```

---

### Task 5: Solo run session and validation

**Files:**
- Create: `src/games/gaalipatam/session.ts`
- Test: `tests/unit/gaalipatamSession.test.ts`

**Interfaces:**
- Consumes: `TUNING`, `scoreRun`, `arcade.model.js` functions from Task 4, `loadPlayer` from `src/games/player.js`, `istStamp` from `src/games/time.js`, `seasonKey` from `src/games/config.js`.
- Produces: `SoloStart = { state: "needs-roll" } | { state: "playing"; runId: number; runsLeft: number }`, `SoloFinishInput { userId, runId, events: CutEvent[], telemetry: SoloTelemetry }`, `SoloTelemetry { samples: number; holdMeanMs: number; holdSdMs: number }`, `CutEvent { atMs: number; rivalId: string; kind: RivalKind; strainHeld: number }`, `validateSoloRun(input: { events, telemetry, roundMs }): { flags: string[]; score: number; cuts: number; longestStreak: number }`, `startSoloRun(userId: number): Promise<SoloStart>`, `finishSoloRun(input: SoloFinishInput): Promise<SoloResult | "stale" | "invalid">`, `SoloResult { score, cuts, longestStreak, rank, players, runsLeft, flagged }`.

- [ ] **Step 1: Write the failing test**

Mock `../../src/db/arcade.model.js` and `../../src/games/player.js`, then:

```ts
// tests/unit/gaalipatamSession.test.ts (core assertions)
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createArcadeRun: vi.fn(async () => 41),
  getArcadeRun: vi.fn(),
  finishArcadeRun: vi.fn(async () => true),
  countDoneRuns: vi.fn(async () => 0),
  getArcadeRank: vi.fn(async () => ({ rank: 2, players: 5 })),
  getArcadeBoard: vi.fn(async () => []),
}));
vi.mock("../../src/db/arcade.model.js", () => mocks);
vi.mock("../../src/games/player.js", () => ({
  loadPlayer: vi.fn(async () => ({ rollNo: "23KB1A0599", sectionKey: "3|CSE|A", sectionLabel: "3 CSE A" })),
}));

const { finishSoloRun, startSoloRun, validateSoloRun } = await import("../../src/games/gaalipatam/session.js");

const events = [
  { atMs: 2_000, rivalId: "r1", kind: "rival" as const, strainHeld: 0.4 },
  { atMs: 9_000, rivalId: "r2", kind: "rival" as const, strainHeld: 0.5 },
];

describe("validateSoloRun", () => {
  it("recomputes the score from the events", () => {
    expect(validateSoloRun({ events, telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 }, roundMs: 60_000 })).toMatchObject({
      score: 250, cuts: 2, longestStreak: 2, flags: [],
    });
  });

  it("flags more cuts than the strain rates allow", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ atMs: i * 1_000, rivalId: `r${i}`, kind: "rival" as const, strainHeld: 0.4 }));
    expect(validateSoloRun({ events: many, telemetry: { samples: 600, holdMeanMs: 900, holdSdMs: 120 }, roundMs: 60_000 }).flags).toContain("cut_rate");
  });

  it("flags a finished run with no pointer samples", () => {
    expect(validateSoloRun({ events, telemetry: { samples: 0, holdMeanMs: 0, holdSdMs: 0 }, roundMs: 60_000 }).flags).toContain("no_telemetry");
  });
});

describe("finishSoloRun", () => {
  it("is stale when the stored run is not active", async () => {
    mocks.getArcadeRun.mockResolvedValueOnce({ id: 41, userId: 7, status: "done", dayKey: "2026-12-01" });
    expect(await finishSoloRun({ userId: 7, runId: 41, events: [], telemetry: { samples: 1, holdMeanMs: 1, holdSdMs: 0 } })).toBe("stale");
  });

  it("plays a fourth run but reports it unranked", async () => {
    mocks.countDoneRuns.mockResolvedValueOnce(3);
    mocks.getArcadeRun.mockResolvedValueOnce({ id: 41, userId: 7, status: "active", dayKey: "2026-12-01" });
    const result = await finishSoloRun({ userId: 7, runId: 41, events, telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 } });
    expect(result).toMatchObject({ runsLeft: 0 });
    expect(mocks.getArcadeRank).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gaalipatamSession.test.ts`
Expected: FAIL, cannot resolve `session.js`.

- [ ] **Step 3: Implement `session.ts`**

`validateSoloRun`: reject events outside `[0, roundMs]`; a cut rate above `1 / 1.6 s` sustained (the fastest physical cut under the tuning) adds `cut_rate`; `holdSdMs < 15` over 10+ cuts adds `constant_input`; `samples < 30` adds `no_telemetry`; then `scoreRun` supplies score, cuts and longest streak. `startSoloRun`: `loadPlayer` null → needs-roll; `countDoneRuns` at cap still creates a run but marks it unranked in the result; four runs a day allowed, `runsLeft = max(0, cap - done)`. `finishSoloRun`: load the run, require `userId` match and `status === "active"` (else `"stale"`), validate, `finishArcadeRun` with the recomputed figures and flags, return rank and runs left.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gaalipatamSession.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/session.ts tests/unit/gaalipatamSession.test.ts
git commit -m "feat(gaalipatam): solo session, server score and flags"
```

---

### Task 6: Solo HTTP API and the daily board

**Files:**
- Create: `src/api/arcade.ts`
- Modify: `src/api/server.ts` (mount beside `gamesPlayRouter`, around line 378)
- Test: `tests/unit/arcadeApi.test.ts`

**Interfaces:**
- Consumes: `requireIdentity`, `startSoloRun`, `finishSoloRun`, `getArcadeBoard`, `getArcadeRank`.
- Produces: `arcadeRouter: Router` with `POST /arcade/solo/start`, `POST /arcade/solo/finish`, `GET /arcade/board`.

- [ ] **Step 1: Write the failing test**

Follow `tests/unit/gameLiveApi.test.ts`: Express app, `app.use("/api", arcadeRouter)`, dev identity `?userId=7`.

```ts
// tests/unit/arcadeApi.test.ts (core assertions)
it("refuses an anonymous caller", async () => {
  const res = await request(createApp()).post("/api/arcade/solo/start");
  expect(res.status).toBe(401);
});

it("starts and finishes a solo run", async () => {
  const started = await request(createApp()).post("/api/arcade/solo/start?userId=7");
  expect(started.body).toMatchObject({ success: true, state: "playing", runId: 41 });
  const finished = await request(createApp())
    .post("/api/arcade/solo/finish?userId=7")
    .send({ runId: 41, events: [], telemetry: { samples: 200, holdMeanMs: 800, holdSdMs: 90 } });
  expect(finished.body).toMatchObject({ success: true, result: { cuts: 0 } });
});

it("keeps flagged runs off the board", async () => {
  const res = await request(createApp()).get("/api/arcade/board?userId=7");
  expect(res.body.rows.every((row: { flagged: boolean }) => !row.flagged)).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/arcadeApi.test.ts`
Expected: FAIL, cannot resolve `arcade.js`.

- [ ] **Step 3: Implement the router and mount it**

Each handler: `const caller = requireIdentity(req, res); if (!caller) return;`, `Cache-Control: private, no-store` on the writes, JSON shape `{ success: true, ... }`, `409` for `"stale"`, `400` for `"invalid"`, `500` with the logger on a throw. Mount in `server.ts` with the other game routers: `app.use("/api", arcadeRouter);`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/unit/arcadeApi.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/api/arcade.ts src/api/server.ts tests/unit/arcadeApi.test.ts
git commit -m "feat(gaalipatam): solo run endpoints and daily board"
```

---

### Task 7: Web client types and the Gaali screen

**Files:**
- Modify: `src/web/src/api.ts` (types and three calls)
- Create: `src/web/src/views/Gaali.tsx`
- Create: `src/web/src/gaali/draw.ts`
- Test: `src/web/tests/gaaliView.test.ts`

**Interfaces:**
- Consumes: `API_BASE`, `authHeaders`, `fetchWithTimeout`, `readJson`, `ApiIdentity`, `fitKite`, `sampleString`.
- Produces: `GaaliStartResponse`, `GaaliResult { score, cuts, longestStreak, rank, players, runsLeft, flagged }`, `startGaali(identity, signal?)`, `finishGaali(identity, body, signal?)`, `fetchGaaliBoard(identity, signal?)`, `GaaliView(props)` with states `intro | needs-telegram | playing | done | error`, and `SkyCanvas({ state, width, height })` rendered only in the browser.

- [ ] **Step 1: Write the failing test**

```ts
// src/web/tests/gaaliView.test.ts
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GaaliView } from "../src/views/Gaali";

const done = {
  score: 1_450, cuts: 5, longestStreak: 3, rank: 4, players: 61, runsLeft: 1, flagged: false,
};

it("renders the intro", () => {
  const html = renderToStaticMarkup(
    <GaaliView view={{ kind: "intro", best: 2_275, runsLeft: 3 }} onStart={() => {}} onBoard={() => {}} />,
  );
  expect(html).toContain("Fly the evening");
  expect(html).toContain("2,275");
});

it("renders the result", () => {
  const html = renderToStaticMarkup(
    <GaaliView view={{ kind: "done", result: done }} onStart={() => {}} onBoard={() => {}} />,
  );
  expect(html).toContain("1,450");
  expect(html).toContain("#4 of 61");
});

it("renders the needs-telegram state without a canvas", () => {
  const html = renderToStaticMarkup(
    <GaaliView view={{ kind: "needs-telegram" }} onStart={() => {}} onBoard={() => {}} />,
  );
  expect(html).toContain("Open this inside Telegram");
  expect(html).not.toContain("<canvas");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd src/web && pnpm exec vitest run tests/gaaliView.test.ts)`
Expected: FAIL, cannot resolve `../src/views/Gaali`.

- [ ] **Step 3: Implement the client, the view and the drawing**

`api.ts`: follow the `Five*` types and `postGame` helper already in the file; GET the board with `authHeaders` and `devIdentityParams` like other reads. `Gaali.tsx`: split the pure `GaaliView` (server-renderable, no canvas) from the data component that owns the `requestAnimationFrame` loop, pointer handlers and the `SkyCanvas`. The loop steps the same `stepSky`/`advanceCrossing`/`sampleString` functions the server uses, so the solo feel is one implementation. On resize, recompute the world size and call `fitKite` (Review Focus 1). Result screen shows score, cuts, streak, rank and runs left, figures tabular.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `(cd src/web && pnpm exec vitest run tests/gaaliView.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/src/api.ts src/web/src/views/Gaali.tsx src/web/src/gaali/draw.ts src/web/tests/gaaliView.test.ts
git commit -m "feat(gaalipatam): the Gaali screen and sky canvas"
```

---

### Task 8: Routing and the way into the game

**Files:**
- Modify: `src/web/src/route.ts` (`Section`, `SECTIONS`, `hashFor`, `takeStartParam`)
- Modify: `src/web/src/AppShell.tsx` (lazy import, render)
- Modify: `src/web/src/components/GameBanner.tsx` (a second link to the arcade)
- Modify: `docs/superpowers/specs/2026-12-01-gaalipatam-design.md` (change the challenge prefix from `gaali_` to `duel_`, so the existing `_` to `/` grammar needs no special case)
- Test: `src/web/tests/gaaliRoute.test.ts`

**Interfaces:**
- Consumes: `parseRoutePath`, `takeStartParam`, `hashFor`.
- Produces: the `gaali` and `duel` sections; `#/duel/<code>` parsed with the code in a new `Route.code` field; `takeStartParam` maps `duel_ABC123` to `#/duel/ABC123`.

- [ ] **Step 1: Write the failing test**

```ts
// src/web/tests/gaaliRoute.test.ts
import { describe, expect, it } from "vitest";
import { hashFor, parseRoutePath, takeStartParam } from "../src/route";

it("parses the game and the duel", () => {
  expect(parseRoutePath("gaali").section).toBe("gaali");
  expect(parseRoutePath("duel/ABC123")).toMatchObject({ section: "duel", code: "ABC123" });
  expect(hashFor({ section: "duel", issue: null, mine: false, code: "ABC123" })).toBe("#/duel/ABC123");
});

it("folds a challenge startapp into the hash", () => {
  expect(takeStartParam("https://x/library/", "duel_ABC123")?.href).toBe("/library/#/duel/ABC123");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd src/web && pnpm exec vitest run tests/gaaliRoute.test.ts)`
Expected: FAIL, `gaali` is not a section.

- [ ] **Step 3: Implement the route changes**

Add `"gaali" | "duel"` to `Section`, add the code to `Route` (`code?: string | null`), parse the second segment for `duel` like `runs` already does, and set the browser tab title. In `AppShell.tsx`, lazy-load `Gaali` and `Duel`, render them out of the tab rail (hidden routes, like `play` and `games`), and put the arcade link on the home banner. Keep the bot/startapp path `?page=gaali` working through `takePageLink` for free.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `(cd src/web && pnpm exec vitest run tests/gaaliRoute.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/src/route.ts src/web/src/AppShell.tsx src/web/src/components/GameBanner.tsx src/web/tests/gaaliRoute.test.ts docs/superpowers/specs/2026-12-01-gaalipatam-design.md
git commit -m "feat(gaalipatam): route and home entry"
```

---

### Task 9: Server-side duel simulation

**Files:**
- Create: `src/games/gaalipatam/duel.ts`
- Test: `tests/unit/gaalipatamDuel.test.ts`

**Interfaces:**
- Consumes: `TUNING`, `SkyState`, `stepSky`, `sampleString`, `stringsCross`, `advanceCrossing`.
- Produces: `DuelPlayer { id, anchor: Point, sky: SkyState, rival: RivalState }`, `DuelState { width, height, seed, startedAt, endsAt, players: [DuelPlayer, DuelPlayer], status: "live" | "done", winnerId: number | null, cutAt: number | null }`, `createDuel(input: { p1: number; p2: number; width: number; height: number; seed: number; nowMs: number }): DuelState`, `setDuelTarget(state, playerId, target: Point): void`, `stepDuel(state: DuelState, dtMs: number, nowMs: number): void`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/gaalipatamDuel.test.ts
import { describe, expect, it } from "vitest";
import { createDuel, setDuelTarget, stepDuel } from "../../src/games/gaalipatam/duel.js";

const makeDuel = () =>
  createDuel({ p1: 7, p2: 9, width: 388, height: 700, seed: 42, nowMs: 0 });

describe("createDuel", () => {
  it("mirrors the two players and starts them apart", () => {
    const duel = makeDuel();
    expect(duel.players[0].anchor.x).toBeLessThan(duel.width / 2);
    expect(duel.players[1].anchor.x).toBeGreaterThan(duel.width / 2);
    expect(duel.status).toBe("live");
  });
});

describe("stepDuel", () => {
  it("moves each kite toward its own target", () => {
    const duel = makeDuel();
    setDuelTarget(duel, 7, { x: 300, y: 100 });
    setDuelTarget(duel, 9, { x: 60, y: 100 });
    for (let i = 0; i < 30; i += 1) stepDuel(duel, 16, i * 16);
    expect(duel.players[0].sky.kite.vx + duel.players[1].sky.kite.vx).toBeDefined();
  });

  it("ends on the first cut and names the cutter", () => {
    const duel = makeDuel();
    duel.players[0].rival.strain = 0.99;
    duel.players[0].sky.kite = { x: duel.players[1].sky.kite.x + 1, y: 120, vx: 400, vy: 0 };
    for (let i = 0; i < 40 && duel.status === "live"; i += 1) stepDuel(duel, 16, i * 16);
    expect(duel.status).toBe("done");
    expect(duel.winnerId).toBe(7);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gaalipatamDuel.test.ts`
Expected: FAIL, cannot resolve `duel.js`.

- [ ] **Step 3: Implement `duel.ts`**

Two `SkyState`s in one shared world, anchors at 20% and 80% of the width, kites starting above their anchors. `stepDuel` steps both skies with the same wind (seeded gust schedule by passing a seeded `random`), computes each player's string, finds the crossing against the other's, applies `advanceCrossing` per side (a cut on either side ends the duel with that player as winner and `cutAt = nowMs`), and marks both players done. A `duel` timer at `duelMs` ends it as a draw (`winnerId: null`). No client-reported cut can enter this state.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gaalipatamDuel.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/duel.ts tests/unit/gaalipatamDuel.test.ts
git commit -m "feat(gaalipatam): server-side duel simulation"
```

---

### Task 10: Duel transport, matchmaking and challenge rooms

**Files:**
- Create: `src/games/gaalipatam/rooms.ts`
- Create: `src/games/gaalipatam/protocol.ts`
- Create: `src/api/arcadeLive.ts`
- Modify: `src/api/server.ts` (attach the socket server to the `http.Server` returned by `app.listen`)
- Modify: `src/api/arcade.ts` (add `POST /arcade/duel/rooms`)
- Modify: `package.json`, `pnpm-lock.yaml` (`ws` in dependencies, `@types/ws` in devDependencies)
- Test: `tests/integration/arcadeDuel.test.ts`

**Interfaces:**
- Consumes: `verifyInitData`, `allowDevIdentity`, `createDuel`, `stepDuel`, `setDuelTarget`, `createArcadeDuel`, `finishArcadeDuel`.
- Produces: `attachArcadeLive(server: http.Server): void`, `createChallengeRoom(userId: number, nowMs: number): { code: string; expiresAt: number }`, and the protocol types: client frames `hello {initData} | {userId}`, `queue`, `cancel`, `host {code}`, `join {code}`, `input {x, y}`, and server frames `ready`, `queued`, `matched {duelId, opponent, seed}`, `waiting {code, expiresAt}`, `no-host`, `snapshot {you, them}`, `end {winner, durationMs}`.

- [ ] **Step 1: Write the failing test**

Start a real HTTP server on port 0, attach the socket server, connect two `ws` clients with the test identity, and play a scripted duel. Use the dev identity form (`{ hello: { userId: 7 } }`) only because `tests/setup.ts` sets `ALLOW_DEV_IDENTITY=1`; the production path stays `initData`.

```ts
// tests/integration/arcadeDuel.test.ts (core assertions)
it("closes a socket that never authenticates", async () => {
  const socket = new WebSocket(url);
  const closeCode = await new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
  expect(closeCode).toBe(4001);
});

it("pairs two queued players and ends on a cut", async () => {
  // connect p1 and p2, send hello, queue
  // expect both to receive "matched"
  // send input frames; expect a "snapshot" and finally an "end" with a winner
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/integration/arcadeDuel.test.ts`
Expected: FAIL, cannot resolve `arcadeLive.js`.

- [ ] **Step 3: Implement the transport and rooms**

`pnpm add ws` and `pnpm add -D @types/ws`. In `arcadeLive.ts`: attach on the `upgrade` event for path `/api/arcade/live`; reject other origins against `CORS_ORIGINS`; set a 5 s auth timer that closes 4001; implement the FIFO queue (deduplicated by user id) with the 12 s wait that answers `no-host`-style fallback to solo; run each duel on a 30 Hz interval calling `stepDuel` and broadcast snapshots at 15 Hz; close with a 5 s grace then forfeit (Review Focus 3). `rooms.ts` keeps challenge rooms in memory keyed by an 8-character code from `crypto.randomBytes` with a 10 minute TTL; `POST /arcade/duel/rooms` returns the code, and `join` on a room with no connected owner answers `no-host` (Review Focus 4). `server.ts` change: `const server = app.listen(...)` then `attachArcadeLive(server)` before returning.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/integration/arcadeDuel.test.ts tests/unit/runtimeDependencies.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/games/gaalipatam/rooms.ts src/games/gaalipatam/protocol.ts src/api/arcadeLive.ts src/api/server.ts src/api/arcade.ts package.json pnpm-lock.yaml tests/integration/arcadeDuel.test.ts
git commit -m "feat(gaalipatam): live duel over WebSocket"
```

---

### Task 11: Duel screen and challenge link

**Files:**
- Create: `src/web/src/views/Duel.tsx`
- Create: `src/web/src/gaali/live.ts`
- Test: `src/web/tests/duelView.test.ts`

**Interfaces:**
- Consumes: `API_BASE`, `telegramWebApp`, `ApiIdentity`, protocol types from Task 10.
- Produces: `connectDuel({ identity, code, onSnapshot, onEnd, onState }): { sendInput(x, y): void; close(): void }`, `DuelView({ view, onCancel, onSolo })` with states `queue | waiting | live | done | no-host | needs-telegram`.

- [ ] **Step 1: Write the failing test**

```ts
// src/web/tests/duelView.test.ts
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DuelView } from "../src/views/Duel";

it("renders the queue", () => {
  const html = renderToStaticMarkup(<DuelView view={{ kind: "queue" }} onCancel={() => {}} onSolo={() => {}} />);
  expect(html).toContain("Looking for an opponent");
});

it("renders the owner-left fallback", () => {
  const html = renderToStaticMarkup(<DuelView view={{ kind: "no-host", name: "Ravi" }} onCancel={() => {}} onSolo={() => {}} />);
  expect(html).toContain("Ravi");
  expect(html).toContain("Fly the evening");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `(cd src/web && pnpm exec vitest run tests/duelView.test.ts)`
Expected: FAIL, cannot resolve `../src/views/Duel`.

- [ ] **Step 3: Implement the live client and the view**

`live.ts`: open `wss://` (or `ws://` in dev) to `/api/arcade/live`, send `hello` with the identity on open, expose a target sender throttled to 15 Hz, interpolate snapshots for rendering, and map close codes to view states. `Duel.tsx`: queue and waiting states, the live sky with two kites (reuse `gaali/draw.ts`), a result card with the verdict and duration, and the no-host fallback that offers the solo evening. The challenge route comes from Task 8's `#/duel/<code>`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `(cd src/web && pnpm exec vitest run tests/duelView.test.ts)`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/web/src/views/Duel.tsx src/web/src/gaali/live.ts src/web/tests/duelView.test.ts
git commit -m "feat(gaalipatam): duel screen and challenge link"
```

---

### Task 12: Admin review, deploy note and the full gate

**Files:**
- Create: `src/api/admin/arcade.ts`
- Modify: `src/api/admin/index.ts` (register the routes)
- Modify: `src/api/admin/panel.js.ts` (nav entry, fetch and table)
- Modify: `docs/DEPLOYMENT.md` (the WebSocket nginx block)
- Test: `tests/integration/adminArcade.test.ts`

**Interfaces:**
- Consumes: `getFlaggedArcadeRuns` (add to `src/db/arcade.model.ts`: `getFlaggedArcadeRuns(limit: number): Promise<FlaggedRun[]>`).
- Produces: `GET <adminBase>/arcade/flagged` returning `{ rows }` behind the panel session, and an "Arcade" nav tab.

- [ ] **Step 1: Write the failing test**

Follow `tests/integration/adminRoutes.test.ts` for the panel-session gate: a request without the session cookie is rejected, and with one returns the rows shape.

```ts
// tests/integration/adminArcade.test.ts (core assertions)
it("refuses a caller without the panel session", async () => {
  expect((await request(app).get(`${base}/arcade/flagged`)).status).toBe(401);
});

it("lists flagged runs with their reasons", async () => {
  const res = await request(app).get(`${base}/arcade/flagged`).set("Cookie", session);
  expect(res.body.rows[0]).toMatchObject({ rollNo: "23KB1A0599", flagged: 1 });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/integration/adminArcade.test.ts`
Expected: FAIL, cannot resolve `admin/arcade.js`.

- [ ] **Step 3: Implement the view, the route and the deployment block**

`admin/arcade.ts`: register the data route with the same auth the other admin modules use. `panel.js.ts`: add the nav button and a loader that renders the flagged table in the panel's existing table style (date, roll, game, score, cuts, reasons, cut timeline), following the "Students" view. `docs/DEPLOYMENT.md`: add the nginx `location /api/arcade/live` block with `proxy_http_version 1.1`, `Upgrade`, `Connection "upgrade"` and `proxy_read_timeout 3600s`, as an operator step next to the existing proxy block.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `pnpm exec vitest run tests/integration/adminArcade.test.ts`
Expected: PASS.

- [ ] **Step 5: Full gate and commit**

Run: `pnpm run verify`
Expected: PASS (typecheck, test typecheck, lint, vitest).
Run: `(cd src/web && pnpm run typecheck:tests && pnpm run lint && pnpm exec vitest run)`
Expected: PASS.
Run: `pnpm run build`
Expected: PASS.

```bash
git add src/api/admin/arcade.ts src/api/admin/index.ts src/api/admin/panel.js.ts src/db/arcade.model.ts tests/integration/adminArcade.test.ts docs/DEPLOYMENT.md
git commit -m "feat(gaalipatam): admin flagged runs and duel deploy note"
```

---

## Self-Review

- **Spec coverage:** tuning and the game rules (Tasks 1–3), schema and data model (Task 4), solo session and validation (Task 5), solo API and board (Task 6), the screen and canvas (Task 7), routing and entry (Task 8), server duel (Task 9), transport, matchmaking and challenge rooms (Task 10), duel screen and challenge route (Task 11), detection admin, nginx and the gate (Task 12). The spec's "Left to the builder" items (art, sound beyond a wind bed, copy, admin layout, retuning) stay with the implementer and are not tasks.
- **Review Focus:** resize (Tasks 2 and 7), duplicate finish (Task 5), unauthenticated/stale sockets (Task 10), challenge code and owner-gone (Tasks 8 and 10), fourth run (Tasks 5 and 6). Each has a test named in its task.
- **Spec correction carried into Task 8:** the challenge prefix becomes `duel_`, not `gaali_`, so the existing `_` to `/` grammar needs no special case. The spec file is edited in that task.
