import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SnapshotFrame } from "../../games/gaalipatam/protocol.js";
import { TUNING } from "../../games/gaalipatam/tuning.js";
import {
  createChallengeRoom,
  createDuelMotion,
  duelPhase,
  socketUrl,
} from "../src/gaali/live";
import { DuelView } from "../src/views/Duel";

/**
 * The duel screen's markup, server-rendered.
 *
 * The view is a pure component: the socket, the interpolation loop and the
 * canvas live in the browser wrapper around it, so every state renders
 * without a DOM — and no state may put a canvas in the markup. The first two
 * tests are the brief's states, pinned by their wording; the rest are the
 * states the route can land in.
 */

const noop = (): void => undefined;

const render = (
  view: React.ComponentProps<typeof DuelView>["view"],
  extra: Partial<React.ComponentProps<typeof DuelView>> = {},
): string =>
  renderToStaticMarkup(
    React.createElement(DuelView, {
      view,
      onCancel: noop,
      onSolo: noop,
      ...extra,
    }),
  );

describe("DuelView", () => {
  it("renders the queue", () => {
    const html = render({ kind: "queue" });
    expect(html).toContain("Looking for an opponent");
  });

  it("renders the owner-left fallback", () => {
    const html = render({ kind: "no-host", name: "Ravi" });
    expect(html).toContain("Ravi");
    expect(html).toContain("Fly the evening");
  });

  it("renders the needs-telegram state", () => {
    const html = render({ kind: "needs-telegram" });
    expect(html).toContain("Open this inside Telegram");
  });

  it("renders the waiting room with its code and no canvas", () => {
    const html = render({ kind: "waiting", code: "a1b2c3d4", expiresAt: 0 });
    expect(html).toContain("a1b2c3d4");
    expect(html).toContain("Waiting for a friend");
    expect(html).not.toContain("<canvas");
  });

  it("lets the owner share or copy the waiting room's link again", () => {
    const link = "https://t.me/NbkristQik_bot?startapp=duel_a1b2c3d4";
    const html = render(
      { kind: "waiting", code: "a1b2c3d4", expiresAt: 0, link },
      { onShare: noop, onCopy: noop },
    );
    expect(html).toContain(link);
    expect(html).toContain("Share the link");
    expect(html).toContain("Copy link");
    expect(html).toContain("Close the room");
  });

  it("answers a share attempt on the waiting room", () => {
    const html = render(
      {
        kind: "waiting",
        code: "a1b2c3d4",
        expiresAt: 0,
        link: "https://t.me/NbkristQik_bot?startapp=duel_a1b2c3d4",
        shareNote: "copied",
      },
      { onShare: noop, onCopy: noop },
    );
    expect(html).toContain("Link copied.");

    const failed = render(
      {
        kind: "waiting",
        code: "a1b2c3d4",
        expiresAt: 0,
        link: "https://t.me/NbkristQik_bot?startapp=duel_a1b2c3d4",
        shareNote: "share-failed",
      },
      { onShare: noop, onCopy: noop },
    );
    expect(failed).toContain("Sharing isn");
  });

  it("offers no share buttons when the link is unknown", () => {
    const html = render({ kind: "waiting", code: "a1b2c3d4", expiresAt: 0 });
    expect(html).not.toContain("Share the link");
    expect(html).not.toContain("Copy link");
  });

  it("renders the live sky through its slot", () => {
    const html = render(
      { kind: "live", opponent: "Meera" },
      { sky: React.createElement("canvas", { "data-testid": "duel-sky" }) },
    );
    expect(html).toContain("Meera");
    expect(html).toContain("<canvas");
    expect(html).not.toContain("Looking for an opponent");
  });

  it("renders the verdict and the duration", () => {
    const html = render({
      kind: "done",
      outcome: "win",
      opponent: "Meera",
      durationMs: 34_200,
    });
    expect(html).toContain("You won");
    expect(html).toContain("Meera");
    expect(html).toContain("0:34");
  });

  it("renders a draw without naming a winner", () => {
    const html = render({
      kind: "done",
      outcome: "draw",
      opponent: "Meera",
      durationMs: 45_000,
    });
    expect(html).toContain("A draw");
    expect(html).not.toContain("You won");
    expect(html).not.toContain("You lost");
  });

  it("offers the solo evening when the room has nobody in it", () => {
    const html = render({
      kind: "no-host",
      note: "That room has closed.",
    });
    expect(html).toContain("That room has closed.");
    expect(html).toContain("Fly the evening");
  });
});

// ---------- the live client's pure pieces ----------

const snapshot = (youX: number, themX: number): SnapshotFrame => ({
  t: "snapshot",
  you: {
    anchor: { x: 96, y: 796 },
    kite: { x: youX, y: 400 },
    strain: 0.2,
  },
  them: {
    anchor: { x: 384, y: 796 },
    kite: { x: themX, y: 420 },
    strain: 0.4,
  },
});

describe("the duel client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("speaks the socket's scheme for the API's origin", () => {
    expect(socketUrl("https://checker.example/")).toBe(
      "wss://checker.example/api/arcade/live",
    );
    expect(socketUrl("http://localhost:3000")).toBe(
      "ws://localhost:3000/api/arcade/live",
    );
  });

  it("sways the strings at the shared tuning rate", () => {
    const start = 1_000;
    expect(duelPhase(start, start)).toBe(0);
    expect(duelPhase(start + TUNING.playerSwayMs * 3, start)).toBe(3);
  });

  it("interpolates between the last two snapshots", () => {
    const motion = createDuelMotion();
    expect(motion.sample(0)).toBeNull();

    const first = snapshot(10, 20);
    motion.push(first, 1_000);
    // A lone snapshot is drawn as it arrived.
    expect(motion.sample(1_000)?.you.kite.x).toBe(10);

    motion.push(snapshot(110, 220), 1_066);
    // The renderer runs one snapshot behind, so the pair is drawn in order.
    expect(motion.sample(1_066)?.you.kite.x).toBe(10);
    expect(motion.sample(1_099)?.you.kite.x).toBeCloseTo(60, 0);
    // With no newer snapshot the last one holds instead of running past it.
    expect(motion.sample(2_000)?.you.kite.x).toBe(110);
    expect(motion.sample(2_000)?.them.kite.x).toBe(220);
  });

  it("opens a challenge room through the API and keeps the server's link", async () => {
    const fetchMock = vi.fn(async () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            code: "a1b2c3d4",
            expiresAt: 1_700_000_600_000,
            link: "https://t.me/NbkristQik_bot?startapp=duel_a1b2c3d4",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const room = await createChallengeRoom({ initData: "signed-init-data" });

    expect(room).toEqual({
      code: "a1b2c3d4",
      expiresAt: 1_700_000_600_000,
      link: "https://t.me/NbkristQik_bot?startapp=duel_a1b2c3d4",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/arcade/duel/rooms");
    expect(init.method).toBe("POST");
    expect(
      (init.headers as Record<string, string>)["X-Telegram-Init-Data"],
    ).toBe("signed-init-data");
  });
});
