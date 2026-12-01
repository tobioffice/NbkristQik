import {
  sampleString,
  type Point,
} from "../../../games/gaalipatam/geometry.js";
import {
  lineTension,
  type SkyState,
} from "../../../games/gaalipatam/physics.js";
import type { RivalState } from "../../../games/gaalipatam/rules.js";
import { TUNING } from "../../../games/gaalipatam/tuning.js";

/**
 * The evening sky, painted on a 2D canvas.
 *
 * One frame is a `SkyScene`: the player's kite, the rivals, the hunter, the
 * weather and the clock. The solo evening and the duel feed the same scene, so
 * the two surfaces look like one evening. Nothing here reads the clock or the
 * DOM — the caller owns both — which is what keeps the view server-renderable
 * and the drawing replaceable.
 */

/** A kite on the sky: its fixed anchor on the terrace, its flight and its race. */
export interface SkyKite {
  anchor: Point;
  sky: SkyState;
  /** The strain race, while the player's line has this kite's string crossed. */
  rival?: RivalState;
  /**
   * The sway phase of this kite's string, already computed for the frame.
   *
   * The solo loop stamps it where the crossing is tested, so the rules and the
   * canvas read one number: a grazing cross the rules score is the same cross
   * the player sees, never a second sway computed here.
   */
  phase: number;
  /**
   * The kite's label when it is drawn as an outline. The duel's opponent is
   * the hunter's tone with its own name, never a filled red field.
   */
  label?: string;
}

/** Everything one frame of the sky draws. */
export interface SkyScene {
  player: SkyKite;
  rivals: readonly SkyKite[];
  hunter: SkyKite | null;
  /** The hunter's own saw on the player's line, 0 to 1; null before it goes up. */
  hunterStrain: number | null;
  /** The evening's clock, in milliseconds: string sway and starlight read it. */
  nowMs: number;
  /** Whether the wind is gusting this moment. */
  gusting: boolean;
  /** Milliseconds until the next gust, for the telegraph. */
  gustInMs: number;
}

/**
 * The sway phase each string is painted at, in draw order.
 *
 * The crossing is tested at exactly these phases (`SkyKite.phase`); this is
 * the renderer's read of the same field, exported so a test can pin the two
 * together. Nothing here recomputes a phase from the clock.
 */
export const sceneStringPhases = (
  scene: SkyScene,
): { player: number; rivals: number[]; hunter: number | null } => ({
  player: scene.player.phase,
  rivals: scene.rivals.map((kite) => kite.phase),
  hunter: scene.hunter ? scene.hunter.phase : null,
});

// The design system's palette, in the sky's own roles.
const SKY = "#111417"; // the outer ground: darker than the page, so stars read
const TERRACE_FILL = "#1a2026"; // the ground tone: the skyline silhouette
const PLAYER = "#4cb2ff"; // the pointer's blue: the player's kite and string
const RIVAL = "#8794a1"; // secondary: rival kites and their strings
const HUNTER = "#f88277"; // danger: the hunter's outline, gauge and label
const MOON = "rgba(255, 255, 255, 0.7)";
const STAR = "rgba(255, 255, 255, 0.55)";
const LINE = "rgba(255, 255, 255, 0.22)";
const PLAYER_STRING = "rgba(76, 178, 255, 0.6)";
const HUNTER_STRING = "rgba(248, 130, 119, 0.55)";
const GAUGE_TRACK = "rgba(255, 255, 255, 0.12)";
const LABEL_FONT = '600 10px "Figtree", system-ui, sans-serif';
const NOTE_FONT = '500 11px "Figtree", system-ui, sans-serif';

/** The wind is telegraphed this long before it lands. */
const GUST_WARNING_MS = 1_500;

/** A fixed linear-congruential seed: the same night on every load. */
const starField = (): { x: number; y: number; size: number }[] => {
  let seed = 0x2545f491;
  const next = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x1_0000_0000;
  };
  return Array.from({ length: 34 }, () => ({
    x: next(),
    y: next(),
    size: 0.6 + next() * 0.9,
  }));
};

const STARS = starField();

/** The terrace along the bottom: fractions of the sky's width and height. */
const TERRACE: readonly { x: number; width: number; height: number }[] = [
  { x: 0, width: 0.09, height: 0.06 },
  { x: 0.09, width: 0.07, height: 0.11 },
  { x: 0.16, width: 0.1, height: 0.05 },
  { x: 0.26, width: 0.08, height: 0.09 },
  { x: 0.34, width: 0.12, height: 0.04 },
  { x: 0.46, width: 0.1, height: 0.08 },
  { x: 0.56, width: 0.12, height: 0.05 },
  { x: 0.68, width: 0.08, height: 0.1 },
  { x: 0.76, width: 0.11, height: 0.06 },
  { x: 0.87, width: 0.13, height: 0.09 },
];

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

/** Paint one frame of the sky. */
export const drawSky = (
  ctx: CanvasRenderingContext2D,
  scene: SkyScene,
  width: number,
  height: number,
): void => {
  if (width <= 0 || height <= 0) return;

  drawNight(ctx, scene.nowMs, width, height);
  drawWeather(ctx, scene, width, height);
  drawTerrace(ctx, width, height);
  drawAnchors(ctx, scene);
  drawStrings(ctx, scene, height);
  drawKites(ctx, scene);
};

/** The ground, the stars and a crescent moon. */
const drawNight = (
  ctx: CanvasRenderingContext2D,
  nowMs: number,
  width: number,
  height: number,
): void => {
  ctx.fillStyle = SKY;
  ctx.fillRect(0, 0, width, height);

  const scale = Math.min(width, height) / 390;
  for (let index = 0; index < STARS.length; index += 1) {
    const star = STARS[index];
    const twinkle = 0.5 + 0.5 * Math.sin(nowMs * 0.0011 + index * 1.7);
    ctx.globalAlpha = 0.24 + twinkle * 0.36;
    ctx.fillStyle = STAR;
    ctx.beginPath();
    ctx.arc(
      star.x * width,
      star.y * height * 0.72,
      star.size * scale * 0.9,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  ctx.globalAlpha = 1;

  const moonX = width * 0.8;
  const moonY = height * 0.14;
  const moonR = Math.min(width, height) * 0.052;
  ctx.fillStyle = MOON;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR, 0, Math.PI * 2);
  ctx.fill();
  // The dark half: the sky itself, offset a little, makes a crescent.
  ctx.fillStyle = SKY;
  ctx.beginPath();
  ctx.arc(moonX + moonR * 0.55, moonY - moonR * 0.15, moonR, 0, Math.PI * 2);
  ctx.fill();
};

/** Wind streaks while a gust is on, and a quiet warning the moment before. */
const drawWeather = (
  ctx: CanvasRenderingContext2D,
  scene: SkyScene,
  width: number,
  height: number,
): void => {
  if (scene.gusting) {
    const direction = scene.player.sky.wind >= 0 ? 1 : -1;
    ctx.strokeStyle = LINE;
    ctx.lineWidth = 1;
    for (let index = 0; index < 5; index += 1) {
      const y = height * (0.16 + index * 0.13);
      const length = width * (index % 2 === 0 ? 0.34 : 0.22);
      const start = width * (0.08 + ((index * 0.31) % 0.42));
      ctx.beginPath();
      ctx.moveTo(start, y);
      ctx.lineTo(start + direction * length, y);
      ctx.stroke();
    }
    return;
  }

  if (scene.gustInMs > GUST_WARNING_MS) return;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 6]);
  ctx.beginPath();
  ctx.moveTo(width * 0.3, height * 0.1);
  ctx.lineTo(width * 0.7, height * 0.1);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.font = NOTE_FONT;
  ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
  ctx.textAlign = "center";
  ctx.fillText("Gust", width / 2, height * 0.1 - 7);
};

/** The terraces the strings are tied to. */
const drawTerrace = (
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
): void => {
  ctx.fillStyle = TERRACE_FILL;
  for (const building of TERRACE) {
    ctx.fillRect(
      building.x * width,
      height - building.height * height,
      building.width * width + 0.5,
      building.height * height,
    );
  }
};

/**
 * How a rival is drawn: the ordinary grey kite, or the hunter's red outline.
 *
 * A duel opponent is flown as a rival with the hunter's kind, so it gets the
 * outline and label instead of the grey fill the other rivals wear.
 */
export const rivalTone = (rival: SkyKite): "rival" | "hunter" =>
  rival.rival?.kind === "hunter" ? "hunter" : "rival";

/** A spool dot where each string meets the terrace. */
const drawAnchors = (ctx: CanvasRenderingContext2D, scene: SkyScene): void => {
  drawAnchor(ctx, scene.player.anchor, PLAYER);
  for (const rival of scene.rivals) {
    drawAnchor(
      ctx,
      rival.anchor,
      rivalTone(rival) === "hunter" ? HUNTER : RIVAL,
    );
  }
  if (scene.hunter) drawAnchor(ctx, scene.hunter.anchor, HUNTER);
};

const drawAnchor = (
  ctx: CanvasRenderingContext2D,
  anchor: Point,
  color: string,
): void => {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(anchor.x, anchor.y, 2.5, 0, Math.PI * 2);
  ctx.fill();
};

/** The strings, sagging with the tension the rules measured. */
const drawStrings = (
  ctx: CanvasRenderingContext2D,
  scene: SkyScene,
  height: number,
): void => {
  const phases = sceneStringPhases(scene);
  const player = scene.player;
  drawString(
    ctx,
    player.anchor,
    player.sky,
    phases.player,
    PLAYER_STRING,
    2,
    height,
  );
  for (let index = 0; index < scene.rivals.length; index += 1) {
    const rival = scene.rivals[index];
    const hunter = rivalTone(rival) === "hunter";
    drawString(
      ctx,
      rival.anchor,
      rival.sky,
      phases.rivals[index],
      hunter ? HUNTER_STRING : LINE,
      hunter ? 1.5 : 1.2,
      height,
    );
  }
  if (scene.hunter) {
    drawString(
      ctx,
      scene.hunter.anchor,
      scene.hunter.sky,
      phases.hunter ?? 0,
      HUNTER_STRING,
      1.5,
      height,
    );
  }
};

const drawString = (
  ctx: CanvasRenderingContext2D,
  anchor: Point,
  sky: SkyState,
  phase: number,
  color: string,
  lineWidth: number,
  height: number,
): void => {
  const tension = lineTension(anchor, sky.kite, sky.wind, height);
  const points = sampleString(
    anchor,
    sky.kite,
    tension,
    phase,
    TUNING.stringSamples,
  );
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (let index = 1; index < points.length; index += 1) {
    ctx.lineTo(points[index].x, points[index].y);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = "round";
  ctx.stroke();
};

/** The kites, their tails and the gauges of any crossing in progress. */
const drawKites = (ctx: CanvasRenderingContext2D, scene: SkyScene): void => {
  for (const rival of scene.rivals) {
    const tone = rivalTone(rival);
    drawKite(ctx, rival.sky.kite.x, rival.sky.kite.y, tone, rival.label);
    if (rival.rival) {
      drawGauges(
        ctx,
        rival.sky.kite.x,
        rival.sky.kite.y,
        rival.rival.strain,
        PLAYER,
        rival.rival.escape,
        tone === "hunter" ? HUNTER : RIVAL,
      );
    }
  }

  if (scene.hunter) {
    const hunter = scene.hunter;
    drawKite(ctx, hunter.sky.kite.x, hunter.sky.kite.y, "hunter");
    drawGauges(
      ctx,
      hunter.sky.kite.x,
      hunter.sky.kite.y,
      hunter.rival?.strain ?? 0,
      PLAYER,
      scene.hunterStrain,
      HUNTER,
    );
  }

  drawKite(ctx, scene.player.sky.kite.x, scene.player.sky.kite.y, "player");
};

const drawKite = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  tone: "player" | "rival" | "hunter",
  label?: string,
): void => {
  const fill = tone === "player" ? PLAYER : tone === "rival" ? RIVAL : null;
  ctx.beginPath();
  ctx.moveTo(x, y - 12);
  ctx.lineTo(x + 8, y);
  ctx.lineTo(x, y + 12);
  ctx.lineTo(x - 8, y);
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  } else {
    // The hunter is an outline and a label, never a filled red field.
    ctx.strokeStyle = HUNTER;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.moveTo(x, y + 12);
  ctx.quadraticCurveTo(x + 7, y + 20, x + 3, y + 28);
  ctx.strokeStyle = fill ?? HUNTER;
  ctx.lineWidth = 1;
  ctx.stroke();

  if (tone === "hunter") {
    ctx.font = LABEL_FONT;
    ctx.fillStyle = HUNTER;
    ctx.textAlign = "left";
    ctx.fillText(label ?? "Hunter", x + 13, y + 4);
  }
};

/**
 * Two thin rules over a kite: the strain the player is sawing into it, and the
 * escape building in the other direction (or the hunter's saw on the player).
 */
const drawGauges = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  strain: number,
  strainColor: string,
  other: number | null,
  otherColor: string,
): void => {
  if (strain <= 0.01 && (other ?? 0) <= 0.01) return;

  const left = x - 13;
  const top = y - 26;
  ctx.fillStyle = GAUGE_TRACK;
  ctx.fillRect(left, top, 26, 2);
  if (other !== null) ctx.fillRect(left, top + 5, 26, 2);

  ctx.fillStyle = strainColor;
  ctx.fillRect(left, top, 26 * clamp01(strain), 2);
  if (other !== null) {
    ctx.fillStyle = otherColor;
    ctx.fillRect(left, top + 5, 26 * clamp01(other), 2);
  }
};
