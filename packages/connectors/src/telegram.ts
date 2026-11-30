/**
 * Telegram Bot API, the two calls the CRM needs: post a message to a chat, and list the chats
 * that have written to the bot (how a person finds their chat id without reading docs).
 */
import type { FetchLike } from "./google/auth";

export class TelegramError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "TelegramError";
  }
}

const API = "https://api.telegram.org";

async function call<T>(
  token: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: FetchLike,
): Promise<T> {
  const res = await fetchImpl(`${API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; description?: string };
  if (!res.ok || !json.ok)
    throw new TelegramError(res.status, json.description ?? "telegram error");
  return json.result as T;
}

/** Posts one message (HTML, links not previewed). */
export async function sendTelegramMessage(
  token: string,
  chatId: string | number,
  html: string,
  fetchImpl: FetchLike = fetch,
): Promise<{ messageId: number }> {
  const r = await call<{ message_id: number }>(
    token,
    "sendMessage",
    { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true },
    fetchImpl,
  );
  return { messageId: r.message_id };
}

/** Rewrites a message the bot sent earlier (how one "Offers" message grows per deal). */
export async function editTelegramMessage(
  token: string,
  chatId: string | number,
  messageId: number,
  html: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  await call(
    token,
    "editMessageText",
    {
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    },
    fetchImpl,
  );
}

export interface TelegramChat {
  id: string;
  /** Group title, or the person's name. */
  title: string;
  type: "private" | "group" | "supergroup" | "channel";
}

/**
 * Chats that have sent the bot something recently (a "/start" in private, any message in a
 * group the bot was added to). Telegram keeps these for 24 hours.
 */
export async function telegramChats(
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<TelegramChat[]> {
  type Update = {
    message?: {
      chat: {
        id: number;
        type: TelegramChat["type"];
        title?: string;
        first_name?: string;
        last_name?: string;
        username?: string;
      };
    };
    my_chat_member?: {
      chat: Update["message"] extends infer M ? (M extends { chat: infer C } ? C : never) : never;
    };
  };
  const updates = await call<Update[]>(token, "getUpdates", { limit: 100 }, fetchImpl);
  const seen = new Map<string, TelegramChat>();
  for (const u of updates) {
    const chat = u.message?.chat ?? u.my_chat_member?.chat;
    if (!chat) continue;
    const title =
      chat.title ??
      [chat.first_name, chat.last_name].filter(Boolean).join(" ") ??
      chat.username ??
      String(chat.id);
    seen.set(String(chat.id), {
      id: String(chat.id),
      title: title || String(chat.id),
      type: chat.type,
    });
  }
  return [...seen.values()];
}

/** Who the bot is (checks the token). */
export async function telegramBotName(
  token: string,
  fetchImpl: FetchLike = fetch,
): Promise<string> {
  const me = await call<{ username?: string; first_name?: string }>(token, "getMe", {}, fetchImpl);
  return me.username ? `@${me.username}` : (me.first_name ?? "bot");
}

export function escapeTelegramHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
