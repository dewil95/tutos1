import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lenderSummary } from "./dealList";
import { expireOffers, offerExpiresAt, statedExpiry } from "./offerExpiry";
import { databaseReady } from "./testDb";

// Made-up business and lenders; the expiry wordings follow real lender emails.
const DAY = 86_400_000;
const at = new Date("2026-12-01T15:00:00Z");
const ymd = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

describe("when an offer ends", () => {
  it("reads the date a lender gives, in the forms lenders use", () => {
    // The day ends on the US east coast: 05:00 UTC the next day.
    expect(
      statedExpiry("Approved.\nValid until December 12, 2026\nThanks", at)?.toISOString(),
    ).toBe("2026-12-13T05:00:00.000Z");
    expect(ymd(statedExpiry("Offer details below. Expires 12/31/2026", at))).toBe("2027-01-01");
    expect(ymd(statedExpiry("Expiration date: 12/15/26", at))).toBe("2026-12-16");
    expect(ymd(statedExpiry("This approval is good through Dec 20.", at))).toBe("2026-12-21");
    // No year: the next such date after the offer.
    expect(ymd(statedExpiry("Offer expires on Jan 5", at))).toBe("2027-01-06");
    expect(statedExpiry("This offer is valid for 15 days.", at)?.getTime()).toBe(
      at.getTime() + 15 * DAY,
    );
    expect(statedExpiry("Expires in 48 hours", at)?.getTime()).toBe(at.getTime() + 2 * DAY);
    expect(statedExpiry("Good for 5 business days", at)?.getTime()).toBe(at.getTime() + 7 * DAY);
  });

  it("gives no date when the lender gave none, or when what it reads cannot be one", () => {
    expect(statedExpiry("Approved for $20,000 at 1.45, 90 days.", at)).toBeNull();
    expect(
      statedExpiry("This pre-offer stands unless final review shows new positions.", at),
    ).toBeNull();
    expect(statedExpiry("Good morning, the file was approved December 1.", at)).toBeNull();
    expect(statedExpiry(null, at)).toBeNull();
    // Already past, or further out than any offer lasts.
    expect(statedExpiry("Expires 11/15/2026", at)).toBeNull();
    expect(statedExpiry("Valid until December 12, 2027", at)).toBeNull();
    // A date in the thread's quoted history is an older offer's, not this one's.
    expect(
      statedExpiry(
        "Revised to $18K.\n\nOn Mon, Nov 30, 2026 at 9:00 AM Sam <subs@lender.test> wrote:\nValid until December 5, 2026",
        at,
      ),
    ).toBeNull();
  });

  it("uses the lender's date, else 30 days, and a fresh 30 days once a rep says it still stands", () => {
    expect(offerExpiresAt(at, "Valid until December 12, 2026")).toMatchObject({ stated: true });
    const plain = offerExpiresAt(at, "Approved at 1.45");
    expect(plain).toEqual({ at: new Date(at.getTime() + 30 * DAY), stated: false });
    const kept = new Date(at.getTime() + 40 * DAY);
    expect(offerExpiresAt(at, "Valid until December 12, 2026", kept)).toEqual({
      at: new Date(kept.getTime() + 30 * DAY),
      stated: false,
    });
  });
});

describe.runIf(await databaseReady())("expiring offers on deals being shopped", () => {
  let prisma: PrismaClient;
  let tenantId = "";
  const subs: Record<string, string> = {};
  const now = new Date("2026-12-20T12:00:00Z");
  const ago = (d: number) => new Date(now.getTime() - d * DAY);

  beforeAll(async () => {
    prisma = getPrisma();
    tenantId = (
      await prisma.tenant.create({ data: { name: "Expiry Test", slug: `expiry-${Date.now()}` } })
    ).id;
    const merchant = await prisma.merchant.create({
      data: { tenantId, legalName: "Sample Diner LLC" },
    });
    const deal = (stage: "OFFERS_RECEIVED" | "CONTRACT_OUT") =>
      prisma.deal.create({ data: { tenantId, merchantId: merchant.id, stage } });
    const shopping = await deal("OFFERS_RECEIVED");
    const contracts = await deal("CONTRACT_OUT");
    /** A lender whose replies, oldest first, are [intent, days ago, body]. */
    const lender = async (
      name: string,
      dealId: string,
      replies: [string, number, string][],
      status: "APPROVED" | "DECLINED" = "APPROVED",
    ) => {
      const funder = await prisma.funder.create({ data: { tenantId, name } });
      const log: { activityId: string; intent: string }[] = [];
      for (const [intent, days, body] of replies) {
        const a = await prisma.activity.create({
          data: {
            tenantId,
            dealId,
            type: "EMAIL",
            direction: "INBOUND",
            body,
            occurredAt: ago(days),
            aiSummary: {
              intent,
              offers:
                intent === "APPROVED"
                  ? [{ advanceAmount: 20000, factorRate: 1.45, termDays: 90 }]
                  : [],
              stips: [],
              summary: "as read",
            } as never,
          },
        });
        log.push({ activityId: a.id, intent });
      }
      subs[name] = (
        await prisma.submission.create({
          data: { dealId, funderId: funder.id, channel: "EMAIL", status, rawStatusLog: log },
        })
      ).id;
    };
    await lender("Old Offer", shopping.id, [["APPROVED", 31, "Approved at 1.45"]]);
    await lender("Fresh Offer", shopping.id, [["APPROVED", 29, "Approved at 1.45"]]);
    await lender("Short Offer", shopping.id, [["APPROVED", 10, "Approved. Valid for 7 days."]]);
    await lender("Long Offer", shopping.id, [
      ["APPROVED", 35, "Approved. Valid until December 28, 2026"],
    ]);
    // Stips asked after the offer do not restart the clock; contracts end it.
    await lender("Stips After", shopping.id, [
      ["APPROVED", 40, "Approved at 1.45"],
      ["STIP_REQUEST", 2, "Please send the voided check"],
    ]);
    await lender("In Contracts", shopping.id, [
      ["APPROVED", 40, "Approved at 1.45"],
      ["CONTRACT_SENT", 38, "Contracts attached"],
    ]);
    await lender("Declined", shopping.id, [["DECLINED", 60, "Pass"]], "DECLINED");
    await lender("Other Deal", contracts.id, [["APPROVED", 60, "Approved at 1.45"]]);
  });
  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });
  const status = async (name: string) =>
    (await prisma.submission.findUniqueOrThrow({ where: { id: subs[name]! } })).status;

  it("marks the offers that ran out and leaves the rest", async () => {
    expect(await expireOffers(prisma, tenantId, now)).toBe(3);
    expect(await status("Old Offer")).toBe("EXPIRED");
    expect(await status("Short Offer")).toBe("EXPIRED");
    expect(await status("Stips After")).toBe("EXPIRED");
    // Inside 30 days, inside the lender's own longer date, or past the offer stage.
    expect(await status("Fresh Offer")).toBe("APPROVED");
    expect(await status("Long Offer")).toBe("APPROVED");
    expect(await status("In Contracts")).toBe("APPROVED");
    expect(await status("Declined")).toBe("DECLINED");
    // A deal already in contracts keeps its answers as they are.
    expect(await status("Other Deal")).toBe("APPROVED");

    // The record stays: the terms on the submission, and a line on the timeline saying whose clock.
    const events = await prisma.dealEvent.findMany({ where: { type: "offer_expired" } });
    const mine = events.filter((e) =>
      Object.values(subs).includes((e.payload as { submissionId: string }).submissionId),
    );
    expect(mine).toHaveLength(3);
    const short = mine.find((e) => (e.payload as { funder: string }).funder === "Short Offer")!;
    expect(short.payload).toMatchObject({ stated: true, amount: 20000 });
    const sub = await prisma.submission.findUniqueOrThrow({ where: { id: subs["Old Offer"]! } });
    expect((sub.rawStatusLog as unknown[]).length).toBe(1);

    // On the list an expired offer is neither a live offer nor a decline.
    const all = await prisma.submission.findMany({ where: { id: { in: Object.values(subs) } } });
    expect(lenderSummary(all.map((s) => s.status))).toMatchObject({
      offers: 4,
      expired: 3,
      declined: 1,
    });
  });

  it("does nothing the second time, and gives 30 more days to an offer a rep says still stands", async () => {
    expect(await expireOffers(prisma, tenantId, now)).toBe(0);
    const id = subs["Old Offer"]!;
    const sub = await prisma.submission.update({ where: { id }, data: { status: "APPROVED" } });
    await prisma.dealEvent.create({
      data: {
        dealId: sub.dealId,
        type: "offer_kept",
        actorType: "user",
        payload: { submissionId: id },
        createdAt: now,
      },
    });
    // 29 days on, the two other live offers have run out; the one a rep kept has not.
    expect(await expireOffers(prisma, tenantId, new Date(now.getTime() + 29 * DAY))).toBe(2);
    expect(await status("Fresh Offer")).toBe("EXPIRED");
    expect(await status("Long Offer")).toBe("EXPIRED");
    expect(await status("Old Offer")).toBe("APPROVED");
    await expireOffers(prisma, tenantId, new Date(now.getTime() + 31 * DAY));
    expect(await status("Old Offer")).toBe("EXPIRED");
  });
});
