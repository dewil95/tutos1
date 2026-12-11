import type { FunderReply, OfferOption } from "../schemas/funderReply";
import { declineCategoryFor, isReasonLabel, reasonsUnderHeading } from "./declineReason";
import { newestPart } from "./replyRules";

/**
 * Checks on what the model read from a lender email, learned from real misreads: offers copied
 * out of the quoted history of a chase ("what's needed here?"), rows with no amount ("9 weeks"
 * read as a $0 offer), and one-line offers read as a follow-up ("$50k @ 26 weeks competing
 * here"). Plain code, so the same email always gives the same answer.
 */

/** The lender's newest message and the quoted history under it. */
export function splitReply(body: string): { newest: string; quoted: string } {
  const newest = newestPart(body);
  // A bare forward has nothing above the marker: the forwarded text is the message.
  const own = newest.replace(/-+\s*Forwarded message\s*-+|Begin forwarded message:/gi, "");
  if (!own.trim()) return { newest: body, quoted: "" };
  return { newest, quoted: body.slice(newest.length) };
}

/** Text with the numbers that are never terms taken out: links, picture ids, emails, phones. */
function withoutNoise(text: string): string {
  return text
    .replace(/https?:\/\/\S+|www\.\S+/gi, " ")
    .replace(/\[(cid|image)[^\]]*\]/gi, " ")
    .replace(/<[^>\s]*>/g, " ")
    .replace(/\S+@\S+/g, " ")
    .replace(/(\+?\d{1,2}[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, " ");
}

/** True when the text carries any number that could be a term (amount, days, rate, points). */
export function hasNumbers(text: string): boolean {
  return /\d/.test(withoutNoise(text));
}

/** True when the amount is written in the text: 20000, 20,000, 20k or $20. */
function amountWritten(amount: number, text: string): boolean {
  const t = withoutNoise(text).toLowerCase().replace(/,/g, "");
  const k = amount / 1000;
  return (
    new RegExp(`(^|[^\\d.])${Math.round(amount)}(?![\\d])`).test(t) ||
    new RegExp(`(^|[^\\d.])${k}\\s?k\\b`).test(t) ||
    (Number.isInteger(k) && new RegExp(`\\$\\s?${k}(?![\\d.,k])`).test(t))
  );
}

const emptyRow = (advanceAmount: number): OfferOption => ({
  advanceAmount,
  factorRate: null,
  paybackAmount: null,
  paymentAmount: null,
  paymentFrequency: null,
  numberOfPayments: null,
  termDays: null,
  commissionPoints: null,
  commissionAmount: null,
  originationFeePct: null,
  originationFeeAmount: null,
  otherFees: [],
  netFundingAmount: null,
});

const SHORTHAND = new RegExp(
  "^(?:(?:pre-?approved|approved|approval|starter offer|max offer|offer)\\s*[-:–]?\\s*)?" +
    // amount: $20,000 / 20K / $12
    "\\$?\\s?(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)\\s?(k)?\\b\\s*(?:@|,|/|-|–|for|over|at)?\\s*" +
    // payment: $599 daily
    "(?:\\$?\\s?(\\d{2,6}(?:\\.\\d{1,2})?)\\s*(daily|weekly)\\b\\s*,?\\s*)?" +
    // term: 26 weeks / 150 days / 45p
    "(?:(\\d{1,3})\\s*(business days|days?|d|weeks?|wks?|w|payments?|p)\\b)?",
  "i",
);

/**
 * A one-line offer at the very start of a message: "$50k @ 26 weeks", "20K 599 daily",
 * "Approved - $20K $599 daily 50 days", "Offer: $20k, 13w". Null for anything else; a number
 * under 1,000 is thousands ("$12 @ 25 weeks").
 */
export function shorthandOffer(message: string): OfferOption | null {
  const start = message
    .split("\n")
    .map((l) => l.replace(/[*_>]/g, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" ")
    .slice(0, 160);
  if (/\b(funded|mtd|balance|owes?|payoff|request(ed|ing)?|declin\w*|pass)\b/i.test(start))
    return null;
  const m = SHORTHAND.exec(start);
  if (!m) return null;
  const [, rawAmount, k, payment, frequency, term, unit] = m;
  if (!payment && !term) return null;
  let amount = Number(rawAmount!.replace(/,/g, ""));
  if (k || amount < 1000) amount *= 1000;
  if (!(amount >= 1000 && amount <= 5_000_000)) return null;
  const row = emptyRow(amount);
  if (payment) {
    row.paymentAmount = Number(payment);
    row.paymentFrequency = frequency!.toUpperCase() as "DAILY" | "WEEKLY";
  }
  if (term) {
    const n = Number(term);
    const u = unit!.toLowerCase();
    row.numberOfPayments = n;
    if (/^(business days|days?|d)$/.test(u)) {
      row.termDays = n;
      row.paymentFrequency ??= "DAILY";
    } else if (/^w/.test(u)) row.paymentFrequency ??= "WEEKLY";
  }
  return row;
}

/**
 * A labelled approval notice: "Approved Amount $20,000.00 … Daily Payment … Term 30 Days".
 * Lenders send these with a list of documents under them, which the model tends to read as a
 * request for documents only. Null unless both the amount and the term are labelled.
 */
export function labelledOffer(message: string): OfferOption | null {
  const text = message.replace(/\[(cid|image)[^\]]*\]/gi, " ");
  const amount =
    /\b(?:approved|approval|offer|funding) amount\s*[:\-–]?\s*\$\s?(\d[\d,]*(?:\.\d{1,2})?)/i.exec(
      text,
    );
  const term = /\bterm\s*[:\-–]?\s*(\d{1,3})\s*(business days|days?|weeks?|payments?)\b/i.exec(
    text,
  );
  if (!amount || !term) return null;
  const value = Number(amount[1]!.replace(/,/g, ""));
  if (!(value >= 1000 && value <= 5_000_000)) return null;
  const row = emptyRow(value);
  const n = Number(term[1]);
  const unit = term[2]!.toLowerCase();
  row.numberOfPayments = n;
  if (unit.includes("day")) {
    row.termDays = n;
    row.paymentFrequency = "DAILY";
  } else if (unit.startsWith("week")) row.paymentFrequency = "WEEKLY";
  const payment = /\b(daily|weekly) payment\s*[:\-–]?\s*\$\s?(\d[\d,]*(?:\.\d{1,2})?)/i.exec(text);
  if (payment) {
    row.paymentAmount = Number(payment[2]!.replace(/,/g, ""));
    row.paymentFrequency = payment[1]!.toUpperCase() as "DAILY" | "WEEKLY";
  }
  return row;
}

export interface ReplyContext {
  subject: string;
  body: string;
  /** How many attached files the model was given (an offer may be only in a picture). */
  attachments: number;
  /** The offer this lender already gave on this file, if any. */
  previousOffer?: OfferOption[] | null;
}

const OFFER_INTENTS = new Set<FunderReply["intent"]>(["APPROVED", "OFFER_REVISED"]);
/** Intents the model picks when it misses that a message carries terms. */
const SOFT_INTENTS = new Set<FunderReply["intent"]>([
  "FOLLOW_UP",
  "OTHER",
  "IN_REVIEW",
  "STIP_REQUEST",
]);

/** The reply with the checks applied, and what was changed (for the log and the tests). */
export function guardReply(
  reply: FunderReply,
  ctx: ReplyContext,
): { reply: FunderReply; changes: string[] } {
  const changes: string[] = [];
  const { newest } = splitReply(ctx.body);
  const said = `${ctx.subject}\n${newest}`;
  let intent = reply.intent;
  let offers = reply.offers;

  // 1. A row with no amount: the amount is the one already offered, or the row is dropped.
  const known = ctx.previousOffer?.find((o) => o.advanceAmount >= 500)?.advanceAmount ?? null;
  if (offers.some((o) => o.advanceAmount < 500)) {
    offers = offers
      .map((o) => (o.advanceAmount < 500 && known ? { ...o, advanceAmount: known } : o))
      .filter((o) => o.advanceAmount >= 500);
    changes.push(known ? "amount taken from the earlier offer" : "row without an amount dropped");
  }

  // 2. Rows the newest message cannot have carried were copied from the quoted history.
  if (offers.length && ctx.attachments === 0) {
    const copied = OFFER_INTENTS.has(intent)
      ? !hasNumbers(said) // an offer intent may be a short change ("50 days max"): needs a number
      : !offers.some((o) => amountWritten(o.advanceAmount, said));
    if (copied) {
      offers = [];
      changes.push("offer copied from the quoted history removed");
      if (OFFER_INTENTS.has(intent) && !/\bapprov/i.test(newest)) {
        intent = "FOLLOW_UP";
        changes.push("read as a follow-up");
      }
    }
  }

  // 3. A one-line offer the model took for a chase or a request.
  if (!offers.length && (SOFT_INTENTS.has(intent) || OFFER_INTENTS.has(intent))) {
    const line = shorthandOffer(newest);
    const notice = line ? null : labelledOffer(newest);
    if (line ?? notice) {
      offers = [(line ?? notice)!];
      changes.push(line ? "one-line offer read by rule" : "approval notice read by rule");
    }
  }

  // 4. Terms in the newest message are an offer, whatever else the message asks for.
  if (offers.length && SOFT_INTENTS.has(intent)) {
    intent = "APPROVED";
    changes.push("read as an offer");
  }

  // 5. A decline whose "reason" is the heading it was printed under ("...reason(s):").
  let declineReasons = reply.declineReasons;
  let declineCategory = reply.declineCategory;
  if (intent === "DECLINED" && declineReasons.some(isReasonLabel)) {
    const kept = declineReasons.filter((r) => !isReasonLabel(r));
    declineReasons = kept.length ? kept : reasonsUnderHeading(newest);
    declineCategory = declineCategoryFor(declineReasons);
    changes.push(declineReasons.length ? "decline reason read by rule" : "heading removed");
  }

  if (!changes.length) return { reply, changes };
  const first = offers[0];
  // An offer the rules found gets said in the one-line summary shown on the deal.
  const byRule = changes.some((c) => c.endsWith("offer read by rule") || c.startsWith("approval"));
  const reasonFound = changes.includes("decline reason read by rule");
  return {
    changes,
    reply: {
      ...reply,
      intent,
      offers,
      declineReasons,
      declineCategory,
      summary: byRule
        ? `Offer: ${describeOffer([first!])}. ${reply.summary}`.slice(0, 300)
        : reasonFound
          ? `Declined: ${declineReasons.join("; ")}. ${reply.summary}`.slice(0, 300)
          : reply.summary,
      offerBaseline: offers.length
        ? {
            ...reply.offerBaseline,
            approvalAmount: reply.offerBaseline.approvalAmount || first!.advanceAmount,
          }
        : { approvalAmount: null, numberOfPayments: null, paymentFrequency: null, buyRate: null },
    },
  };
}

/** One line per option, for the model: what this lender already offered on this file. */
export function describeOffer(rows: OfferOption[]): string {
  return rows
    .slice(0, 6)
    .map((o) =>
      [
        `$${o.advanceAmount.toLocaleString("en-US")}`,
        o.factorRate ? `factor ${o.factorRate}` : null,
        o.termDays ? `${o.termDays} days` : null,
        o.numberOfPayments && !o.termDays
          ? `${o.numberOfPayments} ${(o.paymentFrequency ?? "").toLowerCase()} payments`.replace(
              "  ",
              " ",
            )
          : null,
        o.paymentAmount
          ? `payment $${o.paymentAmount} ${(o.paymentFrequency ?? "").toLowerCase()}`.trim()
          : null,
        o.commissionPoints !== null ? `${o.commissionPoints} points` : null,
        o.originationFeePct !== null ? `origination ${o.originationFeePct}%` : null,
      ]
        .filter(Boolean)
        .join(", "),
    )
    .join("\n");
}
