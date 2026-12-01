import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GaaliCutEvent } from "../src/api";
import type { SkyState } from "../../games/gaalipatam/physics.js";
import { TUNING } from "../../games/gaalipatam/tuning.js";
import { sceneStringPhases, type SkyScene } from "../src/gaali/draw";
import {
  canSpawnReplacement,
  GaaliView,
  resizeSky,
  RIVAL_RETURN_MS,
  stringPhases,
} from "../src/views/Gaali";

/**
 * The Gaali screen's markup, server-rendered.
 *
 * The view is a pure component: the canvas, the animation loop and the
 * pointer live in the browser wrapper around it, so every state here renders
 * without a DOM — and no state may put a canvas in the markup.
 */

const done = {
  score: 1_450,
  cuts: 5,
  longestStreak: 3,
  rank: 4,
  players: 61,
  runsLeft: 1,
  flagged: false,
};

/** Two rival cuts inside the streak window: 100 + 100 x 1.5 = 250. */
const cuts: GaaliCutEvent[] = [
  { atMs: 2_000, rivalId: "rival-1", kind: "rival", strainHeld: 0.98 },
  { atMs: 4_000, rivalId: "rival-2", kind: "rival", strainHeld: 0.96 },
];

const noop = (): void => undefined;

const render = (
  view: React.ComponentProps<typeof GaaliView>["view"],
  extra: Partial<React.ComponentProps<typeof GaaliView>> = {},
): string =>
  renderToStaticMarkup(
    React.createElement(GaaliView, {
      view,
      onStart: noop,
      onBoard: noop,
      ...extra,
    }),
  );

describe("GaaliView", () => {
  it("renders the intro", () => {
    const html = render({ kind: "intro", best: 2_275, runsLeft: 3 });
    expect(html).toContain("Fly the evening");
    expect(html).toContain("2,275");
  });

  it("renders the result", () => {
    const html = render({ kind: "done", result: done });
    expect(html).toContain("1,450");
    expect(html).toContain("#4 of 61");
  });

  it("renders the needs-telegram state without a canvas", () => {
    const html = render({ kind: "needs-telegram" });
    expect(html).toContain("Open this inside Telegram");
    expect(html).not.toContain("<canvas");
  });

  it("renders the play HUD with the shared rules' score", () => {
    const html = render({ kind: "playing", events: cuts, remainingMs: 42_000 });
    expect(html).toContain("Cuts");
    expect(html).toContain("Score");
    expect(html).toContain("250");
    expect(html).toContain("0:42");
    expect(html).not.toContain("<canvas");
  });

  it("sends a player with no roll to the profile, not a retry", () => {
    const noRoll = render(
      {
        kind: "error",
        title: "Save your roll to play",
        message: "The evening needs your saved roll number and section.",
        action: "profile",
      },
      { onProfile: noop, onRetry: noop },
    );
    expect(noRoll).toContain("Open profile");
    expect(noRoll).not.toContain("Try again");

    const retry = render(
      {
        kind: "error",
        title: "The evening didn't load",
        message: null,
        action: "retry",
      },
      { onProfile: noop, onRetry: noop },
    );
    expect(retry).toContain("Try again");
    expect(retry).not.toContain("Open profile");
  });

  it("does not print a place for a flagged run", () => {
    // The flagged run is off the board; the rank read belonged to another run.
    const html = render({
      kind: "done",
      result: { ...done, flagged: true, rank: 4 },
    });
    expect(html).toContain("Flagged for review");
    expect(html).toContain("Not on the board");
    expect(html).not.toContain("#4 of 61");
    expect(html).not.toContain("best three evenings");
  });

  it("does not print a place for an unranked run", () => {
    const html = render({
      kind: "done",
      result: { ...done, rank: 0, players: 0 },
    });
    expect(html).toContain("Not on the board");
    expect(html).not.toContain("#0 of 0");
  });
});

describe("string phases", () => {
  it("draws each string at the phase the crossing tested it at", () => {
    const elapsedMs = 12_345;
    const slots = [0.2, 0.8];
    const phases = stringPhases(elapsedMs, slots, true);
    const anchor = { x: 194, y: 616 };
    const sky = (): SkyState => ({
      width: 388,
      height: 620,
      kite: { x: 194, y: 300, vx: 0, vy: 0 },
      target: { x: 194, y: 300 },
      wind: 0,
      gustDir: 1,
      nextGustAt: 7_000,
      gustUntil: 0,
    });
    const scene: SkyScene = {
      player: { anchor, sky: sky(), phase: phases.player },
      rivals: phases.rivals.map((phase) => ({ anchor, sky: sky(), phase })),
      hunter: { anchor, sky: sky(), phase: phases.hunter ?? 0 },
      hunterStrain: 0,
      // Deliberately not the frame's clock: a renderer that recomputed the
      // phase from the clock instead of reading the tested one would fail.
      nowMs: 0,
      gusting: false,
      gustInMs: 900,
    };

    expect(sceneStringPhases(scene)).toEqual(phases);
  });
});

describe("resizeSky", () => {
  it("keeps the kite in the sky when the world shrinks mid-run", () => {
    const sky: SkyState = {
      width: 388,
      height: 700,
      kite: { x: 420, y: 680, vx: 240, vy: -180 },
      target: { x: 500, y: 640 },
      wind: 0,
      gustDir: 1,
      nextGustAt: 7_000,
      gustUntil: 0,
    };

    resizeSky(sky, 320, 560);

    expect(sky.width).toBe(320);
    expect(sky.height).toBe(560);
    expect(sky.kite.x).toBeLessThanOrEqual(320 - TUNING.bounds.margin);
    expect(sky.kite.y).toBeLessThanOrEqual(560 * TUNING.bounds.floorRatio);
    expect(sky.target.x).toBeLessThanOrEqual(320 - TUNING.bounds.margin);
    expect(sky.target.y).toBeLessThanOrEqual(560 * TUNING.bounds.floorRatio);
    // The flight is re-fitted, not reset: a resize never loses the run.
    expect(sky.kite.vx).toBe(240);
  });
});

describe("the rival pacing", () => {
  it("fills the sky up to rivalsMax but never past it", () => {
    expect(canSpawnReplacement(TUNING.rivalsStart)).toBe(true);
    expect(canSpawnReplacement(TUNING.rivalsMax - 1)).toBe(true);
    expect(canSpawnReplacement(TUNING.rivalsMax)).toBe(false);
  });

  it("keeps three perfect lines under the server's cut-rate flag", () => {
    // Two lines at the start, the third on the first snap; each pays a cut
    // plus the replacement wait per cycle. Even cutting at the engine's
    // physical minimum, the round must stay under the server's cut_rate bound
    // (one cut per 1 600 ms over the minute).
    const cutMs = 550;
    const cycle = RIVAL_RETURN_MS + cutMs;
    const cutsFrom = (startMs: number): number =>
      Math.floor((TUNING.roundMs - startMs) / cycle) + 1;
    const total = [0, cutMs, cutMs + RIVAL_RETURN_MS].reduce(
      (sum, startMs) => sum + cutsFrom(startMs),
      0,
    );
    expect(total).toBeLessThanOrEqual(Math.floor(TUNING.roundMs / 1_600));
  });
});
