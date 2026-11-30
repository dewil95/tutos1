import type { OfferOption } from "@mca/ai";
import { escapeTelegramHtml, sendTelegramMessage } from "@mca/connectors";
import { decryptSecret, type Prisma, type PrismaClient } from "@mca/db";

/** What a chat can be told about. */
export const TELEGRAM_EVENTS = [
  ["new_deal", "New deal in"],
  ["signed", "Application signed"],
  ["scrubbed", "Bank scrub done (grade)"],
  ["sent", "Sent to lenders"],
  ["offer", "Offer received"],
  ["decline", "Decline"],
  ["stips", "Stips requested"],
  ["contract", "Contracts / funding call"],
  ["funded", "Funded"],
  ["closed", "Deal closed"],
  ["failures", "CRM job failures"],
] as const;
export type TelegramEvent = (typeof TELEGRAM_EVENTS)[number][0];

export interface TelegramChatConfig {
  id: string;
  label: string;
  /** No merchant names or amounts: for people outside the team. */
  hideNames: boolean;
  events: TelegramEvent[];
}
export interface TelegramConfig {
  /** Bot token, encrypted with PII_ENCRYPTION_KEY. */
  token: string | null;
  chats: TelegramChatConfig[];
  /** Deal events up to this time were pushed. */
  cursorAt: string | null;
}

export function telegramConfig(settings: unknown): TelegramConfig {
  const t = (settings as { telegram?: Partial<TelegramConfig> } | null)?.telegram ?? {};
  return {
    token: t.token ?? null,
    chats: Array.isArray(t.chats) ? t.chats : [],
    cursorAt: t.cursorAt ?? null,
  };
}

export async function saveTelegramConfig(
  prisma: PrismaClient,
  tenantId: string,
  patch: Partial<TelegramConfig>,
): Promise<void> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const settings = (tenant.settings ?? {}) as Record<string, unknown>;
  const telegram = { ...telegramConfig(settings), ...patch };
  await prisma.tenant.update({
    where: { id: tenantId },
    data: {
      settings: JSON.parse(JSON.stringify({ ...settings, telegram })) as Prisma.InputJsonObject,
    },
  });
}

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? null : `$${Math.round(n).toLocaleString("en-US")}`;

/** The deal-event types each Telegram event listens to. */
const EVENT_TYPES: Record<Exclude<TelegramEvent, "failures">, string[]> = {
  new_deal: ["application_uploaded", "application_received"],
  signed: ["application_signed", "upload_signature_applied"],
  scrubbed: ["bank_scrub_completed"],
  sent: ["submission_sent"],
  offer: ["funder_approved", "funder_offer_revised"],
  decline: ["funder_declined"],
  stips: ["funder_stip_request"],
  contract: ["funder_contract_sent", "funder_contract_signed", "funder_funding_call"],
  funded: ["funder_funded"],
  closed: ["deal_closed"],
};
export const TELEGRAM_EVENT_TYPES = [...new Set(Object.values(EVENT_TYPES).flat())];

export function telegramEventFor(type: string): TelegramEvent | null {
  for (const [k, types] of Object.entries(EVENT_TYPES))
    if (types.includes(type)) return k as TelegramEvent;
  return null;
}

export interface EventForTelegram {
  type: string;
  payload: unknown;
  deal: {
    id: string;
    merchantName: string;
    requestedAmount: number | null;
    paperGrade: string | null;
  };
  /** Every offer option the AI read from the reply (a ladder gives several). */
  offers?: OfferOption[] | null;
  /** The lender put the offer in a picture or a portal link: the terms are not in the text. */
  offerInImage?: boolean;
}

/** One offer option, the same way for every lender whatever their email looked like. */
export function formatOfferTerms(o: OfferOption): string {
  const freq = { DAILY: "daily", WEEKLY: "weekly", BIWEEKLY: "biweekly", MONTHLY: "monthly" };
  const payment = o.paymentAmount
    ? `${money(o.paymentAmount)}${o.paymentFrequency ? " " + freq[o.paymentFrequency] : ""}`
    : null;
  const term = o.termDays
    ? `${o.termDays} days`
    : o.numberOfPayments
      ? `${o.numberOfPayments} payments`
      : null;
  const fees = [
    o.originationFeePct ? `${o.originationFeePct}% orig` : null,
    !o.originationFeePct && o.originationFeeAmount ? `${money(o.originationFeeAmount)} orig` : null,
  ];
  return [
    money(o.advanceAmount),
    o.factorRate ? `× ${o.factorRate}` : null,
    o.paybackAmount ? `→ ${money(o.paybackAmount)}` : null,
    payment,
    term,
    o.commissionPoints !== null && o.commissionPoints !== undefined
      ? `${o.commissionPoints} pts`
      : null,
    ...fees,
    o.netFundingAmount ? `net ${money(o.netFundingAmount)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * One line per event, HTML for Telegram. With `hideNames`, no merchant name or request
 * amount (the lender, the terms and the grade still go, since they say nothing about who).
 */
export function formatTelegramEvent(
  e: EventForTelegram,
  baseUrl: string,
  hideNames: boolean,
): string | null {
  const kind = telegramEventFor(e.type);
  if (!kind) return null;
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const esc = escapeTelegramHtml;
  const who = hideNames
    ? "a deal"
    : `<a href="${baseUrl}/deals/${e.deal.id}">${esc(e.deal.merchantName)}</a>`;
  const amount = hideNames ? null : money(e.deal.requestedAmount);
  const funder =
    typeof p.funder === "string"
      ? esc(p.funder)
      : typeof p.funderName === "string"
        ? esc(p.funderName)
        : null;
  const summary = typeof p.summary === "string" ? esc(p.summary.slice(0, 200)) : null;
  const options = (e.offers ?? []).map(formatOfferTerms).filter(Boolean);
  const tail = (parts: (string | null)[]) => parts.filter(Boolean).join(" · ");
  switch (kind) {
    case "new_deal":
      return `🆕 <b>New deal</b> · ${tail([who, amount])}`;
    case "signed":
      return `✍️ <b>Signed</b> · ${who}`;
    case "scrubbed":
      return `🔎 <b>Scrubbed</b> · ${tail([who, p.grade ? `grade ${esc(String(p.grade))}` : null, typeof p.critical === "number" && p.critical > 0 ? `${p.critical} critical flag${p.critical === 1 ? "" : "s"}` : null])}`;
    case "sent":
      return `📤 <b>Sent</b> · ${tail([who, funder])}`;
    case "offer": {
      // Header: business and lender. Then one line per option, the same shape for every lender.
      const head = `💰 <b>${e.type === "funder_offer_revised" ? "Revised offer" : "Offer"}</b> · ${tail([who, funder])}`;
      if (options.length) return [head, ...options.map((t) => `  • ${t}`)].join("\n");
      if (e.offerInImage) return `${head}\n  • terms in a picture or portal link: open the email`;
      return summary ? `${head}\n  • ${summary}` : head;
    }
    case "decline":
      return `❌ <b>Declined</b> · ${tail([who, funder, summary])}`;
    case "stips":
      return `📎 <b>Stips</b> · ${tail([who, funder, summary])}`;
    case "contract":
      return `📝 <b>Contracts</b> · ${tail([who, funder, summary])}`;
    case "funded":
      return `🎉 <b>Funded</b> · ${tail([who, funder, summary])}`;
    case "closed":
      return `🗂 <b>Closed</b> · ${tail([who, typeof p.reason === "string" ? esc(p.reason) : null])}`;
    case "failures":
      return null;
  }
}

/**
 * Pushes the deal events since the cursor to every chat that wants them. Runs on the cron
 * tick; a chat that fails is skipped this round and tried again next time. Never throws.
 */
export async function pushTelegramUpdates(
  prisma: PrismaClient,
  tenantId: string,
  baseUrl: string,
  now: Date = new Date(),
): Promise<{ sent: number }> {
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const cfg = telegramConfig(tenant.settings);
  const chats = cfg.chats.filter((c) => c.events.length);
  if (!cfg.token || chats.length === 0) return { sent: 0 };
  // First run: start from now, never replay the whole history into the chat.
  if (!cfg.cursorAt) {
    await saveTelegramConfig(prisma, tenantId, { cursorAt: now.toISOString() });
    return { sent: 0 };
  }
  const since = new Date(cfg.cursorAt);
  const events = await prisma.dealEvent.findMany({
    where: {
      deal: { tenantId },
      type: { in: TELEGRAM_EVENT_TYPES },
      createdAt: { gt: since, lte: now },
    },
    include: { deal: { include: { merchant: { select: { legalName: true, dba: true } } } } },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  if (events.length === 0) return { sent: 0 };
  const token = decryptSecret(cfg.token);
  // The terms of an offer live on the reply the event points at.
  const activityIds = events
    .map((e) => (e.payload as { activityId?: string } | null)?.activityId)
    .filter((x): x is string => !!x);
  const activities = activityIds.length
    ? await prisma.activity.findMany({
        where: { id: { in: activityIds } },
        select: { id: true, aiSummary: true },
      })
    : [];
  let sent = 0;
  for (const chat of chats) {
    const lines = events
      .filter((e) => {
        const kind = telegramEventFor(e.type);
        return kind && chat.events.includes(kind);
      })
      .map((e) => {
        const aid = (e.payload as { activityId?: string } | null)?.activityId;
        const reply = activities.find((a) => a.id === aid)?.aiSummary as {
          offers?: OfferOption[];
          offerInImage?: boolean;
        } | null;
        return formatTelegramEvent(
          {
            type: e.type,
            payload: e.payload,
            deal: {
              id: e.dealId,
              merchantName: e.deal.merchant.dba ?? e.deal.merchant.legalName,
              requestedAmount: e.deal.requestedAmount ? Number(e.deal.requestedAmount) : null,
              paperGrade: e.deal.paperGrade,
            },
            offers: reply?.offers ?? null,
            offerInImage: reply?.offerInImage ?? false,
          },
          baseUrl,
          chat.hideNames,
        );
      })
      .filter((x): x is string => !!x);
    if (lines.length === 0) continue;
    try {
      await sendTelegramMessage(token, chat.id, lines.join("\n"));
      sent += lines.length;
    } catch (err) {
      console.error(
        `[telegram] chat ${chat.label || chat.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const last = events[events.length - 1]!.createdAt;
  await saveTelegramConfig(prisma, tenantId, { cursorAt: last.toISOString() });
  return { sent };
}

/** Job failures go to the chats that asked for them (the email alert's text, as is). */
export async function pushTelegramFailures(
  prisma: PrismaClient,
  tenantId: string,
  text: string,
): Promise<void> {
  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  const cfg = telegramConfig(tenant?.settings);
  if (!cfg.token) return;
  const token = decryptSecret(cfg.token);
  for (const chat of cfg.chats.filter((c) => c.events.includes("failures"))) {
    await sendTelegramMessage(token, chat.id, `⚠️ <b>CRM</b>\n${escapeTelegramHtml(text)}`).catch(
      (err: unknown) => console.error(`[telegram] ${chat.id}: ${String(err)}`),
    );
  }
}
