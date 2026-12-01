import { randomBytes } from "node:crypto";
import { TUNING } from "./tuning.js";

/**
 * Challenge rooms: the in-memory rooms behind a shareable duel link.
 *
 * A room lives for ten minutes from the moment `POST /arcade/duel/rooms` mints
 * it. It exists only in memory: a restart drops every waiting room, which is
 * the right loss for a link nobody has played yet. Codes are eight characters
 * from `crypto.randomBytes`, so a friend cannot find a room by walking the
 * alphabet.
 */

/** A private room waiting for one friend. */
export interface ChallengeRoom {
  code: string;
  ownerId: number;
  expiresAt: number;
  /** Whether the owner's socket is in the room; a hostless room is dead to joiners. */
  ownerConnected: boolean;
}

/** Four random bytes spell eight hex characters. */
const CODE_BYTES = 4;

/** The live rooms, keyed by their code. */
const rooms = new Map<string, ChallengeRoom>();

const newCode = (): string => randomBytes(CODE_BYTES).toString("hex");

/** Drop every room whose ten minutes are up. */
const sweepExpired = (nowMs: number): void => {
  for (const [code, room] of rooms) {
    if (room.expiresAt <= nowMs) rooms.delete(code);
  }
};

/**
 * Mint a room for `userId`, answering its code and expiry.
 *
 * The owner is not connected yet: `POST /arcade/duel/rooms` only reserves the
 * room, and the socket claims it with `host`.
 */
export const createChallengeRoom = (
  userId: number,
  nowMs: number,
): { code: string; expiresAt: number } => {
  sweepExpired(nowMs);

  let code = newCode();
  while (rooms.has(code)) code = newCode();

  const expiresAt = nowMs + TUNING.challengeTtlMs;
  rooms.set(code, { code, ownerId: userId, expiresAt, ownerConnected: false });
  return { code, expiresAt };
};

/** The live room with this code, or null when it is unknown or expired. */
export const getChallengeRoom = (
  code: string,
  nowMs: number,
): ChallengeRoom | null => {
  const room = rooms.get(code);
  if (!room) return null;
  if (room.expiresAt <= nowMs) {
    rooms.delete(code);
    return null;
  }
  return room;
};

/** The owner arrived: claim the room for its waiting socket. */
export const connectChallengeOwner = (
  code: string,
  ownerId: number,
  nowMs: number,
): ChallengeRoom | null => {
  const room = getChallengeRoom(code, nowMs);
  if (!room || room.ownerId !== ownerId) return null;

  room.ownerConnected = true;
  return room;
};

/** The owner's socket left: the room stays, but joiners are told there is no host. */
export const disconnectChallengeOwner = (
  code: string,
  ownerId: number,
): void => {
  const room = rooms.get(code);
  if (room && room.ownerId === ownerId) room.ownerConnected = false;
};

/** Forget a room: it matched, or its owner closed it. */
export const deleteChallengeRoom = (code: string): void => {
  rooms.delete(code);
};
