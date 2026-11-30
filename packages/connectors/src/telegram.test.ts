import { describe, expect, it, vi } from "vitest";
import { editTelegramMessage, sendTelegramMessage, telegramChats, TelegramError } from "./telegram";

const fetchWith = (handler: (url: string, body: unknown) => { status?: number; json: unknown }) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(url, init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  });

describe("telegram", () => {
  it("posts HTML to a chat through the bot", async () => {
    const f = fetchWith((url, body) => {
      expect(url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
      expect(body).toMatchObject({ chat_id: "-100", parse_mode: "HTML", text: "<b>hi</b>" });
      return { json: { ok: true, result: { message_id: 7 } } };
    });
    expect(await sendTelegramMessage("123:ABC", "-100", "<b>hi</b>", f)).toEqual({ messageId: 7 });
  });

  it("edits a message it sent before", async () => {
    const f = fetchWith((url, body) => {
      expect(url).toBe("https://api.telegram.org/bot123:ABC/editMessageText");
      expect(body).toMatchObject({ chat_id: "-100", message_id: 7, text: "<b>more</b>" });
      return { json: { ok: true, result: true } };
    });
    await editTelegramMessage("123:ABC", "-100", 7, "<b>more</b>", f);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("surfaces Telegram's refusal", async () => {
    const f = fetchWith(() => ({
      status: 403,
      json: { ok: false, description: "bot was kicked" },
    }));
    await expect(sendTelegramMessage("t", "1", "x", f)).rejects.toBeInstanceOf(TelegramError);
  });

  it("lists the chats that wrote to the bot, once each", async () => {
    const f = fetchWith(() => ({
      json: {
        ok: true,
        result: [
          { message: { chat: { id: 5, type: "private", first_name: "Jonas", last_name: "A" } } },
          { message: { chat: { id: -9, type: "group", title: "Ascend team" } } },
          { message: { chat: { id: -9, type: "group", title: "Ascend team" } } },
        ],
      },
    }));
    expect(await telegramChats("t", f)).toEqual([
      { id: "5", title: "Jonas A", type: "private" },
      { id: "-9", title: "Ascend team", type: "group" },
    ]);
  });
});
