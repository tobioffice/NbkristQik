import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { initDatabase } from "../../src/db/init.js";
import { turso } from "../../src/db/db.js";
import { upsertRegistration } from "../../src/db/registration.model.js";
import { getDuelRecord } from "../../src/db/arcade.model.js";
import { app } from "../../src/api/server.js";
import { attachArcadeLive } from "../../src/api/arcadeLive.js";
import {
  createChallengeRoom,
  getChallengeRoom,
} from "../../src/games/gaalipatam/rooms.js";
import { DUEL_WORLD } from "../../src/games/gaalipatam/protocol.js";
import { TUNING } from "../../src/games/gaalipatam/tuning.js";

/**
 * The live duel over a real socket.
 *
 * A real HTTP server on an ephemeral port carries the app, the socket adapter
 * rides its `upgrade` event, and two `ws` clients play a scripted duel. The
 * dev identity form is the one the suite opts into (`ALLOW_DEV_IDENTITY=1`);
 * the production path stays signed `initData`.
 */

interface Frame {
  t: string;
  [field: string]: unknown;
}

interface Side {
  anchor: { x: number; y: number };
  kite: { x: number; y: number };
  strain: number;
}

interface TestSocket {
  socket: WebSocket;
  next: (type: string, timeoutMs?: number) => Promise<Frame>;
}

let server: Server;
let socketUrl: string;
let httpUrl: string;

const sockets: WebSocket[] = [];

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const field = <T>(frame: Frame, name: string): T => frame[name] as T;

const send = (client: TestSocket, frame: Record<string, unknown>): void => {
  client.socket.send(JSON.stringify(frame));
};

const closeCode = (socket: WebSocket): Promise<number> =>
  new Promise((resolve) => socket.once("close", (code) => resolve(code)));

/** Open one socket and buffer its frames until a test asks for them. */
const connect = async (address = socketUrl): Promise<TestSocket> => {
  const socket = new WebSocket(address);
  sockets.push(socket);

  const frames: Frame[] = [];
  const waiters: { type: string; resolve: (frame: Frame) => void }[] = [];

  socket.on("message", (data) => {
    const frame = JSON.parse(String(data)) as Frame;
    const at = waiters.findIndex((waiter) => waiter.type === frame.t);
    if (at === -1) {
      frames.push(frame);
      return;
    }
    const [waiter] = waiters.splice(at, 1);
    waiter.resolve(frame);
  });

  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });

  const next = (type: string, timeoutMs = 5_000): Promise<Frame> => {
    const at = frames.findIndex((frame) => frame.t === type);
    if (at !== -1) return Promise.resolve(frames.splice(at, 1)[0]);

    return new Promise<Frame>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const waiter = {
        type,
        resolve: (frame: Frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      timer = setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for a "${type}" frame`));
      }, timeoutMs);
      waiters.push(waiter);
    });
  };

  return { socket, next };
};

/** Connect, authenticate with the dev identity, and read the ready frame. */
const signIn = async (userId: number): Promise<TestSocket> => {
  const client = await connect();
  send(client, { t: "hello", userId });
  expect(await client.next("ready")).toMatchObject({ t: "ready" });
  return client;
};

const waitSnapshot = async (
  client: TestSocket,
  predicate: (frame: Frame) => boolean,
  timeoutMs = 5_000,
): Promise<Frame> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("no snapshot matched the expectation");
    const frame = await client.next("snapshot", remaining);
    if (predicate(frame)) return frame;
  }
};

/** Queue two players and return their matched frames. */
const queuePair = async (
  firstId: number,
  secondId: number,
): Promise<{
  first: TestSocket;
  second: TestSocket;
  firstMatched: Frame;
  secondMatched: Frame;
}> => {
  const first = await signIn(firstId);
  const second = await signIn(secondId);

  send(first, { t: "queue" });
  expect(await first.next("queued")).toMatchObject({ t: "queued" });

  send(second, { t: "queue" });
  const firstMatched = await first.next("matched");
  const secondMatched = await second.next("matched");

  return { first, second, firstMatched, secondMatched };
};

/** Steer the two kites across each other's line: the first cut ends the duel. */
const steerToCut = (client: TestSocket, direction: "left" | "right"): void => {
  send(client, {
    t: "input",
    x:
      direction === "right"
        ? DUEL_WORLD.width - TUNING.bounds.margin
        : TUNING.bounds.margin,
    y: DUEL_WORLD.height * 0.25,
  });
};

const duelRow = async (
  duelId: number,
): Promise<Record<string, unknown> | undefined> => {
  const result = await turso.execute({
    sql: "SELECT mode, code, status, winner_id FROM arcade_duels WHERE id = ?",
    args: [duelId],
  });
  return result.rows[0];
};

const waitForRow = async (
  duelId: number,
  predicate: (row: Record<string, unknown>) => boolean,
  timeoutMs = 3_000,
): Promise<Record<string, unknown>> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await duelRow(duelId);
    if (row && predicate(row)) return row;
    if (Date.now() > deadline) {
      throw new Error(`duel ${duelId} never reached the expected state`);
    }
    await delay(25);
  }
};

const postRoom = async (
  userId: number,
): Promise<{ code: string; expiresAt: number }> => {
  const response = await fetch(
    `${httpUrl}/api/arcade/duel/rooms?userId=${userId}`,
    { method: "POST" },
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    success: boolean;
    code: string;
    expiresAt: number;
  };
  expect(body.success).toBe(true);
  return body;
};

beforeAll(async () => {
  await initDatabase();
  await upsertRegistration("7", "23KB1A0701", "Ravi");
  await upsertRegistration("8", "23KB1A0702", "Meera");

  server = createServer(app);
  attachArcadeLive(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address() as AddressInfo;
  httpUrl = `http://127.0.0.1:${address.port}`;
  socketUrl = `ws://127.0.0.1:${address.port}/api/arcade/live`;
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.terminate();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("the duel socket", () => {
  it(
    "closes a socket that never authenticates",
    { timeout: 10_000 },
    async () => {
      const startedAt = Date.now();
      const socket = new WebSocket(socketUrl);
      sockets.push(socket);
      expect(await closeCode(socket)).toBe(4001);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_500);
    },
  );

  it("never takes identity from the URL", async () => {
    // The dev id shortcut is open in this suite, so a query string that
    // authenticated would make this test pass; the socket must close instead.
    const client = await connect(`${socketUrl}?userId=7`);
    const closed = closeCode(client.socket);
    send(client, { t: "queue" });
    expect(await closed).toBe(4001);
  });

  it("refuses a hello it cannot verify", async () => {
    const badSignature = await connect();
    const badSignatureClosed = closeCode(badSignature.socket);
    send(badSignature, {
      t: "hello",
      initData: "auth_date=1&hash=0000000000000000",
    });
    expect(await badSignatureClosed).toBe(4001);

    const notFirst = await connect();
    const notFirstClosed = closeCode(notFirst.socket);
    send(notFirst, { t: "queue" });
    expect(await notFirstClosed).toBe(4001);
  });

  it("refuses an upgrade from an origin outside the allowlist", async () => {
    const socket = new WebSocket(socketUrl, {
      origin: "https://not-checker.example",
    });
    sockets.push(socket);

    const status = await new Promise<number>((resolve, reject) => {
      socket.once("unexpected-response", (_request, response) => {
        resolve(response.statusCode ?? 0);
      });
      socket.once("error", reject);
    });
    expect(status).toBe(403);
  });

  it("closes a connection that sends a frame over the size cap", async () => {
    const client = await connect();
    const closed = closeCode(client.socket);
    client.socket.send("x".repeat(5_000));
    expect(await closed).toBe(1009);
  });

  it(
    "pairs two queued players and ends on a cut",
    { timeout: 15_000 },
    async () => {
      const firstId = 7;
      const secondId = 8;
      const { first, second, firstMatched } = await queuePair(
        firstId,
        secondId,
      );

      expect(field<{ id: number }>(firstMatched, "opponent").id).toBe(secondId);
      expect(field<number>(firstMatched, "duelId")).toBeGreaterThan(0);
      expect(Number.isInteger(field<number>(firstMatched, "seed"))).toBe(true);

      steerToCut(first, "right");
      steerToCut(second, "left");

      // The first player's side of the snapshot is their own kite and anchor;
      // the frame is self-describing enough to draw both strings.
      const firstSnapshot = await waitSnapshot(
        first,
        (frame) =>
          field<Side>(frame, "you").kite.x > DUEL_WORLD.width * 0.2 + 40,
      );
      const firstSide = field<Side>(firstSnapshot, "you");
      const otherSide = field<Side>(firstSnapshot, "them");
      expect(firstSide.anchor.x).toBeCloseTo(DUEL_WORLD.width * 0.2);
      expect(otherSide.anchor.x).toBeCloseTo(DUEL_WORLD.width * 0.8);
      expect(firstSide.strain).toBeGreaterThanOrEqual(0);

      const secondSnapshot = await waitSnapshot(second, () => true);
      expect(field<Side>(secondSnapshot, "you").anchor.x).toBeCloseTo(
        DUEL_WORLD.width * 0.8,
      );

      const firstEnd = await first.next("end", 10_000);
      const secondEnd = await second.next("end", 10_000);
      const winner = field<number | null>(firstEnd, "winner");
      expect([firstId, secondId]).toContain(winner);
      expect(field<number | null>(secondEnd, "winner")).toBe(winner);
      expect(field<number>(firstEnd, "durationMs")).toBeGreaterThan(0);
      expect(field<number>(firstEnd, "durationMs")).toBeLessThanOrEqual(
        TUNING.duelMs,
      );

      const loserId = winner === firstId ? secondId : firstId;
      expect(await getDuelRecord(winner as number)).toMatchObject({ wins: 1 });
      expect(await getDuelRecord(loserId)).toMatchObject({ losses: 1 });

      const row = await waitForRow(
        field<number>(firstMatched, "duelId"),
        (candidate) => String(candidate.status) === "done",
      );
      expect(row.winner_id).toBe(winner);
      expect(row.mode).toBe("queue");
    },
  );

  it(
    "forfeits a duel five seconds after a player disconnects",
    { timeout: 20_000 },
    async () => {
      const firstId = 11;
      const secondId = 12;
      const { first, second, firstMatched } = await queuePair(
        firstId,
        secondId,
      );
      await waitSnapshot(first, () => true);

      first.socket.close();

      const end = await second.next("end", TUNING.disconnectGraceMs + 6_000);
      expect(field<number | null>(end, "winner")).toBe(secondId);
      expect(field<number>(end, "durationMs")).toBeGreaterThanOrEqual(
        TUNING.disconnectGraceMs - 500,
      );
      expect(await getDuelRecord(secondId)).toMatchObject({ wins: 1 });

      await waitForRow(
        field<number>(firstMatched, "duelId"),
        (candidate) => String(candidate.status) === "done",
      );
    },
  );

  it("voids a duel when both players leave", { timeout: 15_000 }, async () => {
    const { first, second, firstMatched } = await queuePair(13, 14);
    await waitSnapshot(first, () => true);

    first.socket.close();
    second.socket.close();

    const row = await waitForRow(
      field<number>(firstMatched, "duelId"),
      (candidate) => String(candidate.status) === "void",
      5_000,
    );
    expect(row.winner_id).toBeNull();
  });

  it(
    "offers the solo evening after the queue's long wait",
    { timeout: 25_000 },
    async () => {
      const client = await signIn(17);
      send(client, { t: "queue" });
      expect(await client.next("queued")).toMatchObject({ t: "queued" });

      const queuedAt = Date.now();
      const fallback = await client.next("no-host", TUNING.queueWaitMs + 5_000);
      expect(fallback.code).toBeNull();
      expect(Date.now() - queuedAt).toBeGreaterThanOrEqual(
        TUNING.queueWaitMs - 500,
      );
    },
  );

  it("keeps one place in the queue per account", async () => {
    const superseded = await signIn(19);
    const newest = await signIn(19);
    const other = await signIn(20);

    send(superseded, { t: "queue" });
    expect(await superseded.next("queued")).toMatchObject({ t: "queued" });
    send(newest, { t: "queue" });
    expect(await newest.next("queued")).toMatchObject({ t: "queued" });

    send(other, { t: "queue" });
    expect(
      field<{ id: number }>(await newest.next("matched"), "opponent").id,
    ).toBe(20);
    expect(
      field<{ id: number }>(await other.next("matched"), "opponent").id,
    ).toBe(19);
    await expect(superseded.next("matched", 500)).rejects.toThrow();
  });

  it("leaves the queue on cancel", async () => {
    const quitter = await signIn(21);
    send(quitter, { t: "queue" });
    expect(await quitter.next("queued")).toMatchObject({ t: "queued" });
    send(quitter, { t: "cancel" });
    expect(await quitter.next("ready")).toMatchObject({ t: "ready" });

    const other = await signIn(22);
    send(other, { t: "queue" });
    expect(await other.next("queued")).toMatchObject({ t: "queued" });
    await expect(quitter.next("matched", 500)).rejects.toThrow();
  });
});

describe("challenge rooms", () => {
  it("mints a room for an identified caller only", async () => {
    const anonymous = await fetch(`${httpUrl}/api/arcade/duel/rooms`, {
      method: "POST",
    });
    expect(anonymous.status).toBe(401);

    const room = await postRoom(15);
    expect(room.code).toMatch(/^[0-9a-f]{8}$/);
    expect(room.expiresAt).toBeGreaterThan(Date.now());
  });

  it("answers no-host for an unknown, expired or unhosted room", async () => {
    const now = 1_700_000_000_000;
    const room = createChallengeRoom(7, now);
    expect(room.code).toMatch(/^[0-9a-f]{8}$/);
    expect(
      getChallengeRoom(room.code, now + TUNING.challengeTtlMs - 1),
    ).not.toBeNull();
    expect(getChallengeRoom(room.code, now + TUNING.challengeTtlMs)).toBeNull();

    const unhosted = await postRoom(18);
    const friend = await signIn(16);
    send(friend, { t: "join", code: unhosted.code });
    expect((await friend.next("no-host")).code).toBe(unhosted.code);

    send(friend, { t: "join", code: "deadbeef" });
    expect((await friend.next("no-host")).code).toBe("deadbeef");

    send(friend, { t: "join", code: "not-a-code" });
    expect((await friend.next("no-host")).code).toBe("not-a-code");
  });

  it(
    "hosts a room, pairs the friend and settles a link duel",
    { timeout: 15_000 },
    async () => {
      const ownerId = 15;
      const friendId = 16;
      const room = await postRoom(ownerId);

      const owner = await signIn(ownerId);
      send(owner, { t: "host", code: room.code });
      const waiting = await owner.next("waiting");
      expect(waiting.code).toBe(room.code);
      expect(waiting.expiresAt).toBe(room.expiresAt);

      const friend = await signIn(friendId);
      send(friend, { t: "join", code: room.code });
      const ownerMatched = await owner.next("matched");
      const friendMatched = await friend.next("matched");
      expect(field<{ id: number }>(ownerMatched, "opponent").id).toBe(friendId);
      expect(field<{ id: number }>(friendMatched, "opponent").id).toBe(ownerId);

      steerToCut(owner, "right");
      steerToCut(friend, "left");
      const end = await owner.next("end", 10_000);
      await friend.next("end", 10_000);
      expect([ownerId, friendId]).toContain(
        field<number | null>(end, "winner"),
      );

      const row = await waitForRow(
        field<number>(ownerMatched, "duelId"),
        (candidate) => String(candidate.status) === "done",
      );
      expect(row.mode).toBe("link");
      expect(row.code).toBe(room.code);
    },
  );
});
