import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "node-telegram-bot-api";

/**
 * The group prompt is permanent.
 *
 * The "open it in the bot" prompt carries a student into the DM, but the
 * prompt and the roll message it answers stay in the room: no timer sweep and
 * no delete when the deep link is opened.
 */

const { sendMessage, deleteMessage } = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => ({ message_id: 100 })),
  deleteMessage: vi.fn(async () => true),
}));

vi.mock("../../src/bot/bot.js", () => ({
  bot: { api: { sendMessage, deleteMessage } },
}));

const { sendPrivateCardLink } =
  await import("../../src/bot/academics/groupLink.js");

const groupMessage = (messageId = 7): Message =>
  ({
    message_id: messageId,
    chat: { id: -100200, type: "supergroup" },
    from: { id: 42 },
    text: "25KB1A05AR",
  }) as unknown as Message;

beforeEach(() => {
  vi.useFakeTimers();
  sendMessage.mockClear();
  sendMessage.mockResolvedValue({ message_id: 100 });
  deleteMessage.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a group prompt", () => {
  it("is sent as a reply with its deep link and never deleted later", async () => {
    await sendPrivateCardLink(groupMessage(7), "25KB1A05AR", "att");

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chat_id: -100200,
        reply_parameters: { message_id: 7 },
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "Open attendance",
                url: "https://t.me/NbkristQik_bot?start=att_25KB1A05AR",
                style: "primary",
              },
            ],
          ],
        },
      }),
    );

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);

    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it("keeps the messages when a roll was sent twice", async () => {
    sendMessage
      .mockResolvedValueOnce({ message_id: 100 })
      .mockResolvedValueOnce({ message_id: 101 });

    await sendPrivateCardLink(groupMessage(7), "25KB1A05AR", "att");
    await sendPrivateCardLink(groupMessage(9), "25KB1A05AR", "att");

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);

    expect(deleteMessage).not.toHaveBeenCalled();
  });
});
