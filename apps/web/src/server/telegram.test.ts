import { describe, expect, it } from "vitest";
import { formatTelegramEvent, telegramConfig, telegramEventFor } from "./telegram";

describe("telegram updates", () => {
  const deal = {
    id: "d1",
    merchantName: "Surf's Up <Pool>",
    requestedAmount: 40000,
    paperGrade: "B",
  };

  it("maps deal events to what a chat subscribed to", () => {
    expect(telegramEventFor("funder_approved")).toBe("offer");
    expect(telegramEventFor("funder_offer_revised")).toBe("offer");
    expect(telegramEventFor("bank_scrub_completed")).toBe("scrubbed");
    expect(telegramEventFor("application_edited")).toBeNull();
  });

  it("writes one line per event, with a link and the terms", () => {
    const line = formatTelegramEvent(
      {
        type: "funder_approved",
        payload: { funder: "Mazal Funders", summary: "Approved" },
        deal,
        offer: { advanceAmount: 15000, factorRate: 1.45, termDays: 80 },
      },
      "https://crm.example",
      false,
    );
    expect(line).toBe(
      '💰 <b>Offer</b> · <a href="https://crm.example/deals/d1">Surf\'s Up &lt;Pool&gt;</a> · Mazal Funders · $15,000 at 1.45 80 days',
    );
  });

  it("hides the merchant and the request for outsiders, keeps lender and terms", () => {
    const line = formatTelegramEvent(
      { type: "funder_declined", payload: { funder: "Zlur", summary: "Industry" }, deal },
      "https://crm.example",
      true,
    );
    expect(line).toBe("❌ <b>Declined</b> · a deal · Zlur · Industry");
    expect(line).not.toContain("Surf");
    expect(
      formatTelegramEvent({ type: "application_uploaded", payload: {}, deal }, "x", true),
    ).toBe("🆕 <b>New deal</b> · a deal");
  });

  it("reads the config out of the tenant settings blob, tolerating absence", () => {
    expect(telegramConfig(null)).toEqual({ token: null, chats: [], cursorAt: null });
    expect(
      telegramConfig({
        telegram: {
          token: "v1.x",
          chats: [{ id: "1", label: "me", hideNames: false, events: ["offer"] }],
        },
      }).chats[0]!.events,
    ).toEqual(["offer"]);
  });
});
