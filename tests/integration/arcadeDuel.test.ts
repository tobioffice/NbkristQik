import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import WebSocket from "ws";
import { initDatabase } from "../../src/db/init.js";
import { turso } from "../../src/db/db.js";
import { upsertRegistration } from "../../src/db/registration.model.js";
import { getDuelRecord } from "../../src/db/arcade.model.js";
import { app } from "../../src/api/server.js";
import { attachArcadeLive } from "../../src/api/arcadeLive.js";
import { appDirectLink } from "../../src/constants/webapp.js";
import {
  createChallengeRoom,
  getChallengeRoom,
} from "../../src/games/gaalipatam/rooms.js";
import {
  CLOSE_IDLE_TIMEOUT,
  CLOSE_TOO_MANY_CONNECTIONS,
  DUEL_WORLD,
} from "../../src/games/gaalipatam/protocol.js";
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
let port: number;
let socketUrl: string;
let httpUrl: string;

const sockets: WebSocket[] = [];
const rawSockets: Socket[] = [];

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const field = <T>(frame: Frame, name: string): T => frame[name] as T;

const send = (client: TestSocket, frame: Record<string, unknown>): void => {
  client.socket.send(JSON.stringify(frame));
};

const closeCode = (socket: WebSocket): Promise<number> =>
  new Promise((resolve) => socket.once("close", (code) => resolve(code)));

/** Wait until a socket is closed, whether or not the close event was caught. */
const waitClosed = async (
  socket: WebSocket,
  timeoutMs = 3_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (socket.readyState !== WebSocket.CLOSED) {
    if (Date.now() > deadline) throw new Error("socket never closed");
    await delay(10);
  }
};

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
): Promise<{ code: string; expiresAt: number; link: string }> => {
  const response = await fetch(
    `${httpUrl}/api/arcade/duel/rooms?userId=${userId}`,
    { method: "POST" },
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    success: boolean;
    code: string;
    expiresAt: number;
    link: string;
  };
  expect(body.success).toBe(true);
  // The link is built server-side from the bot username (R24): the browser is
  // handed it, never composed it. Pin the exact direct link the code would open.
  expect(body.link).toBe(appDirectLink(`duel/${body.code}`));
  return body;
};

beforeAll(async () => {
  await initDatabase();
  await upsertRegistration("7", "23KB1A0701", "Ravi");
  await upsertRegistration("8", "23KB1A0702", "Meera");

  server = createServer(app);
  // The production defaults are 3 s heartbeats and a 2-minute idle window;
  // the suite shrinks both so the bounds are observable in test time.
  attachArcadeLive(server, { heartbeatMs: 150, idleTimeoutMs: 2_000 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address() as AddressInfo;
  port = address.port;
  httpUrl = `http://127.0.0.1:${port}`;
  socketUrl = `ws://127.0.0.1:${port}/api/arcade/live`;
});

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const socket of rawSockets.splice(0)) socket.destroy();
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

      // The verdict is the last frame: the server closes the finished duel's
      // socket instead of leaving it open.
      await waitClosed(first.socket);
      await waitClosed(second.socket);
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

  it("survives a malformed upgrade target", { timeout: 10_000 }, async () => {
    const raw = netConnect(port, "127.0.0.1");
    rawSockets.push(raw);
    await new Promise<void>((resolve) => raw.once("connect", resolve));

    const response = new Promise<string>((resolve) => {
      let text = "";
      raw.on("data", (chunk) => {
        text += chunk.toString();
      });
      raw.on("close", () => resolve(text));
    });

    // Node hands this target to the `upgrade` listener even though `new URL`
    // cannot parse it; an unguarded parse there would throw out of the
    // listener and take the process down.
    raw.write(
      [
        "GET //[::1 HTTP/1.1",
        "Host: localhost",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n"),
    );

    expect(await response).toContain("400");

    // The listener threw nowhere: a normal request still works afterwards.
    const health = await fetch(`${httpUrl}/health`);
    expect(health.status).toBe(200);
  });
});

describe("account exclusivity", () => {
  it(
    "refuses a second socket's duel while the account is matched",
    { timeout: 15_000 },
    async () => {
      const firstSocket = await signIn(30);
      const secondSocket = await signIn(30);
      const partner = await signIn(31);

      send(firstSocket, { t: "queue" });
      expect(await firstSocket.next("queued")).toMatchObject({ t: "queued" });
      send(partner, { t: "queue" });
      expect(
        field<{ id: number }>(await firstSocket.next("matched"), "opponent").id,
      ).toBe(31);
      await partner.next("matched");

      // The account is in a duel: a second tab must not open another one.
      send(secondSocket, { t: "queue" });
      await expect(secondSocket.next("queued", 500)).rejects.toThrow();

      const lateComer = await signIn(32);
      send(lateComer, { t: "queue" });
      expect(await lateComer.next("queued")).toMatchObject({ t: "queued" });
      await expect(secondSocket.next("matched", 500)).rejects.toThrow();

      // Leave the live duel so it settles as void instead of a dangling clock.
      firstSocket.socket.close();
      partner.socket.close();
    },
  );

  it(
    "refuses to move a busy account between the queue and a room",
    { timeout: 15_000 },
    async () => {
      // Hosting first: the queue command must not silently drop the room.
      const ownerRoom = await postRoom(33);
      const owner = await signIn(33);
      send(owner, { t: "host", code: ownerRoom.code });
      await owner.next("waiting");

      send(owner, { t: "queue" });
      await expect(owner.next("queued", 500)).rejects.toThrow();

      const friend = await signIn(34);
      send(friend, { t: "join", code: ownerRoom.code });
      await owner.next("matched");
      await friend.next("matched");
      owner.socket.close();
      friend.socket.close();

      // Queued first: the host command must not silently drop the queue place.
      const queued = await signIn(35);
      send(queued, { t: "queue" });
      await queued.next("queued");
      const queuedRoom = await postRoom(35);
      send(queued, { t: "host", code: queuedRoom.code });
      await expect(queued.next("waiting", 500)).rejects.toThrow();

      const partner = await signIn(36);
      send(partner, { t: "queue" });
      expect(await queued.next("matched")).toBeDefined();
      await partner.next("matched");
      queued.socket.close();
      partner.socket.close();
    },
  );

  it("re-hosting retires the earlier room", { timeout: 15_000 }, async () => {
    const firstRoom = await postRoom(37);
    const secondRoom = await postRoom(37);
    const rejectedRoom = await postRoom(37);

    const owner = await signIn(37);
    send(owner, { t: "host", code: firstRoom.code });
    expect((await owner.next("waiting")).code).toBe(firstRoom.code);

    // The same socket moving rooms retires the old one instead of leaving an
    // unreachable room whose expiry timer can no longer find it.
    send(owner, { t: "host", code: secondRoom.code });
    expect((await owner.next("waiting")).code).toBe(secondRoom.code);
    expect(getChallengeRoom(firstRoom.code, Date.now())).toBeNull();

    // A second socket of the same account cannot host over the first.
    const secondSocket = await signIn(37);
    send(secondSocket, { t: "host", code: rejectedRoom.code });
    await expect(secondSocket.next("waiting", 500)).rejects.toThrow();

    const friend = await signIn(38);
    send(friend, { t: "join", code: secondRoom.code });
    await owner.next("matched");
    await friend.next("matched");
    owner.socket.close();
    friend.socket.close();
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

describe("connection bounds", () => {
  it(
    "closes an authenticated socket that stays idle",
    { timeout: 10_000 },
    async () => {
      const idle = await signIn(40);
      const closed = closeCode(idle.socket);
      expect(await closed).toBe(CLOSE_IDLE_TIMEOUT);
    },
  );

  it("caps concurrent sockets per account", { timeout: 10_000 }, async () => {
    const held = [
      await signIn(41),
      await signIn(41),
      await signIn(41),
      await signIn(41),
    ];

    const extra = await connect();
    const extraClosed = closeCode(extra.socket);
    send(extra, { t: "hello", userId: 41 });
    expect(await extraClosed).toBe(CLOSE_TOO_MANY_CONNECTIONS);

    // A closed socket frees its slot for a new connection.
    const firstClosed = closeCode(held[0].socket);
    held[0].socket.close();
    await firstClosed;
    // The client's close event can run ahead of the server's cleanup; give the
    // server a moment to release the account's slot. `signIn` reads the new
    // socket's `ready`, which is the assertion.
    await delay(300);
    await signIn(41);
  });

  it(
    "terminates a socket that stops answering pings",
    { timeout: 10_000 },
    async () => {
      const client = await signIn(42);
      // A paused client processes no frames, so it answers no ping. The server
      // must terminate the half-open connection: when the client resumes, it
      // reads a close, not another heartbeat.
      const closed = closeCode(client.socket);
      client.socket.pause();
      await delay(900);
      client.socket.resume();
      expect(await closed).toBe(1006);
    },
  );
});
