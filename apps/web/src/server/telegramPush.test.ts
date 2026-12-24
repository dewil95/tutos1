import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseReady } from "./testDb";

// Made-up business, lenders and chats.
const bot = vi.hoisted(() => ({
  sent: [] as { chat: string; html: string }[],
  edited: [] as { chat: string; id: number; html: string }[],
}));
vi.mock("@mca/connectors", async (orig) => ({
  ...(await orig<typeof import("@mca/connectors")>()),
  sendTelegramMessage: async (_t: string, chat: string, html: string) => {
    bot.sent.push({ chat, html });
    return { messageId: bot.sent.length };
  },
  editTelegramMessage: async (_t: string, chat: string, id: number, html: string) => {
    bot.edited.push({ chat, id, html });
  },
}));
vi.mock("@mca/db", async (orig) => ({
  ...(await orig<typeof import("@mca/db")>()),
  decryptSecret: (s: string) => s,
}));

const { pushTelegramUpdates } = await import("./telegram");

describe.runIf(await databaseReady())("telegram: the deal's one message", () => {
  let prisma: PrismaClient;
  let tenantId = "";
  let dealId = "";

  beforeAll(async () => {
    prisma = getPrisma();
    const chat = (id: string, events: string[]) => ({ id, label: id, hideNames: false, events });
    tenantId = (
      await prisma.tenant.create({
        data: {
          name: "Telegram Test",
          slug: `telegram-${Date.now()}`,
          settings: {
            telegram: {
              token: "token",
              chats: [chat("team", ["offer", "stips", "decline"]), chat("offers-only", ["offer"])],
              cursorAt: new Date(Date.now() - 3_600_000).toISOString(),
            },
          },
        },
      })
    ).id;
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Diner LLC" },
    });
    dealId = (
      await prisma.deal.create({ data: { tenantId, merchantId: merchant.id, stage: "SUBMITTED" } })
    ).id;
    const reply = (aiSummary: object) =>
      prisma.activity.create({
        data: {
          tenantId,
          dealId,
          type: "EMAIL",
          direction: "INBOUND",
          body: "…",
          aiSummary: aiSummary as never,
          occurredAt: new Date(),
        },
      });
    const asks = await reply({
      intent: "STIP_REQUEST",
      offers: [],
      stips: ["Voided check", "November MTD statement"],
    });
    const offer = await reply({
      intent: "APPROVED",
      offers: [{ advanceAmount: 20000, factorRate: 1.4, termDays: 90 }],
      stips: ["Proof of ownership"],
    });
    const event = (type: string, funder: string, activityId: string | null, at: number) =>
      prisma.dealEvent.create({
        data: {
          dealId,
          type,
          actorType: "ai",
          payload: { funder, summary: "as read", ...(activityId ? { activityId } : {}) },
          createdAt: new Date(Date.now() - at),
        },
      });
    await event("funder_stip_request", "First Lender", asks.id, 3000);
    await event("funder_approved", "Second Lender", offer.id, 2000);
    await event("funder_declined", "Third Lender", null, 1000);
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });

  it("adds a document request and the next offer to the same message", async () => {
    const r = await pushTelegramUpdates(prisma, tenantId, "https://crm.test");
    const team = bot.sent.filter((m) => m.chat === "team");
    // The request opens the deal's message, with its documents listed.
    expect(team[0]!.html).toBe(
      '📎 <b>Stips</b> · <a href="https://crm.test/deals/' +
        dealId +
        '">Sample Diner LLC</a>\n\n<b>First Lender</b> · 📎 asks for documents\n  • Voided check\n  • November MTD statement',
    );
    // The offer is an edit of that message, with what the lender needs under its terms.
    const edits = bot.edited.filter((m) => m.chat === "team");
    expect(edits).toHaveLength(1);
    expect(edits[0]!.id).toBe(1);
    expect(edits[0]!.html.startsWith(team[0]!.html)).toBe(true);
    expect(
      edits[0]!.html.endsWith(
        "<b>Second Lender</b>\n  • $20,000 · × 1.4 · 90 days\n  📎 needs: Proof of ownership",
      ),
    ).toBe(true);
    // Everything else is still a line of its own; no separate stips line any more.
    expect(team).toHaveLength(2);
    expect(team[1]!.html).toContain("❌ <b>Declined</b>");
    expect(team[1]!.html).not.toContain("Stips");

    // A chat that asked for offers only gets the offer, with no document lines.
    const others = bot.sent.filter((m) => m.chat === "offers-only");
    expect(others).toHaveLength(1);
    expect(others[0]!.html).toContain("💰 <b>Offers</b>");
    expect(others[0]!.html).toContain("Second Lender");
    expect(others[0]!.html).not.toMatch(/First Lender|needs|Voided/);

    expect(r.sent).toBe(4);
    expect(await prisma.telegramPost.count({ where: { tenantId, dealId, kind: "offers" } })).toBe(
      2,
    );
  });

  it("sends nothing twice", async () => {
    const before = bot.sent.length + bot.edited.length;
    await pushTelegramUpdates(prisma, tenantId, "https://crm.test");
    expect(bot.sent.length + bot.edited.length).toBe(before);
  });
});
