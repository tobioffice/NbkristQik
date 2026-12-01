import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SnapshotFrame } from "../../games/gaalipatam/protocol.js";
import { TUNING } from "../../games/gaalipatam/tuning.js";
import { gustSchedule } from "../../games/gaalipatam/weather.js";
import { drawSky, rivalTone } from "../src/gaali/draw";
import {
  connectDuel,
  createChallengeRoom,
  createDuelMotion,
  duelPhase,
  socketUrl,
} from "../src/gaali/live";
import { DuelView, duelScene } from "../src/views/Duel";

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

  it("renders a lost connection as a forfeit, not an empty queue", () => {
    const html = render({ kind: "lost", opponent: "Meera" });
    expect(html).toContain("Connection lost");
    expect(html).toContain("forfeited");
    expect(html).toContain("Meera");
    expect(html).not.toContain("Looking for an opponent");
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

// ---------- the duel sky ----------

/** A recording 2D context: every method is a no-op and paint calls are read. */
const recordingContext = (): {
  ctx: CanvasRenderingContext2D;
  texts: string[];
  paints: string[];
} => {
  const texts: string[] = [];
  const paints: string[] = [];
  const target: Record<string, unknown> = {};
  const ctx = new Proxy(target, {
    get(store, property: string) {
      if (property in store) return store[property];
      if (property === "fillText") {
        return (text: string) => texts.push(text);
      }
      return () => undefined;
    },
    set(store, property: string, value: unknown) {
      if (property === "fillStyle" || property === "strokeStyle") {
        paints.push(String(value));
      }
      store[property] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, texts, paints };
};

describe("the duel sky", () => {
  const pair = () => {
    const frame = snapshot(100, 360);
    return { you: frame.you, them: frame.them };
  };

  it("takes its gust from the match's seed, on the schedule's edge", () => {
    const startedAt = 1_000;
    const seed = 42;
    const first = gustSchedule(seed)[0];

    const before = duelScene(
      pair(),
      startedAt + first.fromMs - 1_000,
      startedAt,
      seed,
    );
    // One second before the window: calm, and inside the telegraph's window.
    expect(before.gusting).toBe(false);
    expect(before.gustInMs).toBe(1_000);

    const during = duelScene(
      pair(),
      startedAt + first.fromMs + 100,
      startedAt,
      seed,
    );
    expect(during.gusting).toBe(true);
    // The streaks point the way the schedule's gust blows.
    expect(Math.sign(during.player.sky.wind)).toBe(first.dir);
  });

  it("draws the opponent as the red outline with a label, not a grey rival", () => {
    const seed = 42;
    const scene = duelScene(
      pair(),
      1_000 + gustSchedule(seed)[0].fromMs + 100,
      1_000,
      seed,
    );
    const opponent = scene.rivals[0];
    expect(rivalTone(opponent)).toBe("hunter");
    expect(opponent.label).toBe("Opponent");

    const { ctx, texts, paints } = recordingContext();
    drawSky(ctx, scene, 480, 800);
    expect(texts).toContain("Opponent");
    expect(texts).not.toContain("Hunter");
    // The opponent's outline and label use the design's danger tone.
    expect(paints).toContain("#f88277");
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

// ---------- the socket state machine ----------

/**
 * A stand-in for the browser's WebSocket: the tests drive the frames the
 * server would send and read the frames the client would send. Node has no
 * browser socket, and the state machine is what matters here, not the network.
 */
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly url: string;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** The test's end of the wire. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  serverClose(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }

  sentOf(type: string): Record<string, unknown>[] {
    return this.frames().filter((frame) => frame.t === type);
  }
}

describe("the duel client's socket state machine", () => {
  const noopMessage = (): void => undefined;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Open a challenge socket and get it past `hello`/`ready`. */
  const joinRoom = (onState: (session: unknown) => void) => {
    connectDuel({
      identity: { userId: "7" },
      code: "a1b2c3d4",
      onSnapshot: noopMessage,
      onEnd: noopMessage,
      onState,
    });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    expect(socket.sentOf("hello")).toHaveLength(1);
    socket.receive({ t: "ready" });
    return socket;
  };

  it("retries a hostless join once, then pairs the friend", () => {
    const onState = vi.fn();
    const socket = joinRoom(onState);

    // The host claim is refused (the room was minted for another account), so
    // the friend joins; the owner has not hosted yet, so that join is refused
    // too.
    socket.receive({ t: "no-host", code: "a1b2c3d4" });
    expect(socket.sentOf("join")).toHaveLength(1);
    socket.receive({ t: "no-host", code: "a1b2c3d4" });
    expect(socket.sentOf("join")).toHaveLength(1);

    // One retry after the delay, not a burst.
    vi.advanceTimersByTime(1_499);
    expect(socket.sentOf("join")).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(socket.sentOf("join")).toHaveLength(2);

    // The owner has hosted by now; the retry opens the match and the seed
    // travels with it.
    socket.receive({
      t: "matched",
      duelId: 12,
      opponent: { id: 8, name: "Meera" },
      seed: 4_242,
    });
    expect(onState).toHaveBeenLastCalledWith({
      kind: "live",
      opponent: "Meera",
      seed: 4_242,
    });
  });

  it("falls back to no-host after the one retry fails", () => {
    const onState = vi.fn();
    const socket = joinRoom(onState);

    socket.receive({ t: "no-host", code: "a1b2c3d4" });
    socket.receive({ t: "no-host", code: "a1b2c3d4" });
    vi.advanceTimersByTime(1_500);
    socket.receive({ t: "no-host", code: "a1b2c3d4" });

    expect(onState).toHaveBeenLastCalledWith({
      kind: "no-host",
      code: "a1b2c3d4",
      note: null,
    });
    vi.advanceTimersByTime(5_000);
    expect(socket.sentOf("join")).toHaveLength(2);
  });

  it("reports a lost connection when a live match's socket closes", () => {
    const onState = vi.fn();
    connectDuel({
      identity: { userId: "7" },
      code: null,
      onSnapshot: noopMessage,
      onEnd: noopMessage,
      onState,
    });
    const socket = FakeWebSocket.instances[0];
    socket.open();
    socket.receive({ t: "ready" });
    socket.receive({ t: "queued" });
    socket.receive({
      t: "matched",
      duelId: 12,
      opponent: { id: 8, name: "Meera" },
      seed: 7,
    });
    expect(onState).toHaveBeenLastCalledWith({
      kind: "live",
      opponent: "Meera",
      seed: 7,
    });

    // A half-open or dropped socket mid-match is a forfeit, not a silent
    // return to the queue.
    socket.serverClose(1_006);
    expect(onState).toHaveBeenLastCalledWith({ kind: "lost" });
  });
});
