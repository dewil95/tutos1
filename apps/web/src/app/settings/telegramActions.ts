"use server";

import { sendTelegramMessage, telegramBotName, telegramChats } from "@mca/connectors";
import { decryptSecret, encryptSecret, getPrisma } from "@mca/db";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import {
  saveTelegramConfig,
  TELEGRAM_EVENTS,
  telegramConfig,
  type TelegramChatConfig,
  type TelegramEvent,
} from "@/server/telegram";

const back = (params: Record<string, string>) =>
  `/settings?${new URLSearchParams(params)}#telegram`;

async function requireAdmin() {
  const user = await requireUser();
  if (user.role !== "ADMIN" && user.role !== "MANAGER") redirect("/settings");
  return user;
}

/** The bot token from BotFather, stored encrypted; checked against Telegram before saving. */
export async function saveTelegramToken(form: FormData) {
  const user = await requireAdmin();
  const token = String(form.get("token") ?? "").trim();
  if (!token) {
    await saveTelegramConfig(getPrisma(), user.tenantId, { token: null });
    redirect(back({ tg: "Telegram bot removed." }));
  }
  let name: string;
  try {
    name = await telegramBotName(token);
  } catch {
    redirect(
      back({ tgError: "Telegram did not accept that token. Copy it again from BotFather." }),
    );
  }
  await saveTelegramConfig(getPrisma(), user.tenantId, { token: encryptSecret(token) });
  redirect(back({ tg: `Bot ${name} connected. Now add a chat below.` }));
}

/** Chats that wrote to the bot, so the person picks one instead of hunting for a chat id. */
export async function findTelegramChats() {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const cfg = telegramConfig(tenant.settings);
  if (!cfg.token) redirect(back({ tgError: "Connect the bot first." }));
  let found: Awaited<ReturnType<typeof telegramChats>> = [];
  try {
    found = await telegramChats(decryptSecret(cfg.token));
  } catch {
    redirect(back({ tgError: "Telegram did not answer. Try again in a minute." }));
  }
  if (found.length === 0)
    redirect(
      back({
        tgError:
          "No chats yet. In Telegram, open the bot and press Start; in a group, send /start@<bot name> (a bot only sees commands there). Telegram keeps these for 24 hours. Or type the chat id below.",
      }),
    );
  redirect(
    back({
      tgFound: JSON.stringify(found.map((c) => ({ id: c.id, title: c.title, type: c.type }))),
    }),
  );
}

/** Adds (or updates) a chat with what it wants to hear about. */
export async function saveTelegramChat(form: FormData) {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const id = String(form.get("chatId") ?? "").trim();
  if (!/^-?\d+$/.test(id)) redirect(back({ tgError: "Pick a chat." }));
  const label = String(form.get("label") ?? "")
    .trim()
    .slice(0, 80);
  const valid = TELEGRAM_EVENTS.map(([k]) => k as string);
  const events = form
    .getAll("events")
    .map(String)
    .filter((e) => valid.includes(e)) as TelegramEvent[];
  const chat: TelegramChatConfig = {
    id,
    label: label || id,
    hideNames: form.get("hideNames") === "yes",
    events,
  };
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const cfg = telegramConfig(tenant.settings);
  const chats = [...cfg.chats.filter((c) => c.id !== id), chat];
  await saveTelegramConfig(prisma, user.tenantId, {
    chats,
    // Start from now for the first chat: never replay old history into Telegram.
    ...(cfg.cursorAt ? {} : { cursorAt: new Date().toISOString() }),
  });
  redirect(
    back({
      tg: `${chat.label} will get: ${events.length ? events.join(", ") : "nothing yet (tick some events)"}.`,
    }),
  );
}

export async function removeTelegramChat(form: FormData) {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const id = String(form.get("chatId") ?? "");
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const cfg = telegramConfig(tenant.settings);
  await saveTelegramConfig(prisma, user.tenantId, { chats: cfg.chats.filter((c) => c.id !== id) });
  redirect(back({ tg: "Chat removed." }));
}

/**
 * Posts what the chats subscribe to from the last N days (1–14): the feed's starting point
 * moves back, and the next cron ticks push those events in order, 50 per tick.
 */
export async function catchUpTelegram(form: FormData) {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const days = Math.min(14, Math.max(1, Math.round(Number(form.get("days")) || 3)));
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const cfg = telegramConfig(tenant.settings);
  if (!cfg.token || cfg.chats.length === 0) redirect(back({ tgError: "Add a chat first." }));
  await saveTelegramConfig(prisma, user.tenantId, {
    cursorAt: new Date(Date.now() - days * 86_400_000).toISOString(),
  });
  redirect(
    back({
      tg: `Catching up: the last ${days} day${days === 1 ? "" : "s"} post within a few minutes (about 50 events every 2 minutes).`,
    }),
  );
}

/** A hello to one chat, to see it land. */
export async function testTelegramChat(form: FormData) {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const id = String(form.get("chatId") ?? "");
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const cfg = telegramConfig(tenant.settings);
  if (!cfg.token) redirect(back({ tgError: "Connect the bot first." }));
  try {
    await sendTelegramMessage(
      decryptSecret(cfg.token),
      id,
      `👋 Ascend CRM is connected. Updates from the deals will show up here.`,
    );
  } catch (err) {
    redirect(
      back({ tgError: `Telegram refused: ${err instanceof Error ? err.message : String(err)}` }),
    );
  }
  redirect(back({ tg: "Test message sent." }));
}
