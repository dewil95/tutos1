import type { DealStage, SubmissionStatus } from "@mca/db";

/**
 * The deals page shows six columns that match how a file moves, not the eleven stages the
 * database keeps (five of them were always empty). Stage names in the database do not change.
 */
export const COLUMNS: { key: string; label: string; stages: DealStage[]; hint?: string }[] = [
  {
    key: "preparing",
    label: "Preparing",
    stages: ["INTAKE", "DOCS_REQUESTED", "DOCS_RECEIVED", "PRE_UNDERWRITING", "READY_TO_SUBMIT"],
    hint: "Reading, docs, signature",
  },
  {
    key: "ready",
    label: "Ready to shop",
    stages: ["INTAKE", "DOCS_REQUESTED", "DOCS_RECEIVED", "PRE_UNDERWRITING", "READY_TO_SUBMIT"],
    hint: "Signed, not sent yet",
  },
  { key: "submitted", label: "Submitted", stages: ["SUBMITTED"] },
  { key: "offers", label: "Offers", stages: ["OFFERS_RECEIVED", "OFFER_ACCEPTED"] },
  { key: "contract", label: "Contract", stages: ["STIPS", "CONTRACT_OUT"] },
  { key: "funded", label: "Funded", stages: ["FUNDED", "RENEWAL_ELIGIBLE"] },
];
export const OPEN_STAGES = [...new Set(COLUMNS.flatMap((c) => c.stages))];
export const CLOSED_STAGES: DealStage[] = ["DEAD", "DECLINED"];

/** What the board card and the list row know about a deal. */
export interface ListDeal {
  id: string;
  stage: DealStage;
  paperGrade: string | null;
  requestedAmount: number | null;
  merchantName: string;
  legalName: string;
  ownerId: string | null;
  ownerName: string | null;
  updatedAt: Date;
  stageChangedAt: Date;
  createdAt: Date;
  /** Newest email, note or call on the deal. */
  lastActivityAt: Date | null;
  /** Newest submission sent to a lender. */
  lastSentAt: Date | null;
  lostReason: string | null;
  /** A really signed Ascend application is on the deal. */
  signed: boolean;
  /** Something was sent to a lender. */
  sent: boolean;
  /** A signing link was created for the merchant. */
  linkSent: boolean;
  /** WhatsApp application chat state, if the deal came in on WhatsApp. */
  whatsapp: string | null;
  /** Days nothing has moved on a shopped deal; null when it is moving. */
  quietDays: number | null;
  lenders: LenderSummary;
  /** The application could not be read: the deal still has no name. */
  unread?: boolean;
  /** A deal made to try the CRM out ("TEST …"): off the list unless asked for. */
  isTest?: boolean;
  /** The largest offer a lender has made, as read from its reply. */
  bestOffer?: BestOffer | null;
  /** The business is marked as in default with a funder. */
  defaulted?: boolean;
  /** 2 or more: the business was shopped before on an older deal and brought back. */
  round?: number;
  /** A funded deal: the estimated percent paid, the renewal mark reached, and whether the
   * renewal deal was started. */
  funded?: { pct: number; mark: number | null; renewalStarted: boolean } | null;
}

export interface BestOffer {
  amount: number;
  factor: number | null;
  /** "120d" or "26 pmts", when the lender stated it. */
  term: string | null;
  at: Date;
}

/** Deals made to try the CRM out are named "TEST …". */
export const isTestName = (legalName: string) => /^test\b/i.test(legalName.trim());

export type Tone = "good" | "warn" | "bad" | "wait";
export interface DealStatus {
  /** Higher needs a person sooner; 0 is information, not a call to act. */
  rank: number;
  tone: Tone;
  label: string;
  title?: string;
}

const WHATSAPP_LABEL: Record<string, string> = {
  ACTIVE: "WhatsApp · in progress",
  READING: "WhatsApp · reading",
  SECURE_FORM: "WhatsApp · in progress",
  REVIEW: "WhatsApp · reviewing",
  SIGN_NAME: "WhatsApp · signing",
  SIGN_CONFIRM: "WhatsApp · signing",
  SIGNED: "WhatsApp · signed",
  HANDOFF: "WhatsApp · needs a person",
  ABANDONED: "WhatsApp · went quiet",
};
/** An offer nobody has acted on for this many days is the first thing to deal with. */
const OFFER_WAITING_DAYS = 3;
/** The same for a business in default: as long as before it counts as quiet. */
const DEFAULT_OFFER_WAITING_DAYS = 30;

/**
 * The one thing to say about a deal on its card and in the list's Attention column: what needs
 * a person, most urgent first, or failing that where the deal is waiting. One per deal.
 */
export function dealStatus(d: ListDeal, now = Date.now()): DealStatus | null {
  const days = (since: Date) => Math.floor((now - since.getTime()) / 86_400_000);
  if (d.stage === "OFFERS_RECEIVED" && d.lenders.offers > 0) {
    const waiting = days(lastTouch(d));
    if (waiting >= (d.defaulted ? DEFAULT_OFFER_WAITING_DAYS : OFFER_WAITING_DAYS))
      return {
        rank: 60,
        tone: "good",
        label: `Offer unanswered ${waiting}d`,
        title: "A lender made an offer and nothing has happened since",
      };
  }
  if (d.unread) return { rank: 50, tone: "bad", label: "Application not read · open to retry" };
  if (d.stage === "OFFERS_RECEIVED" && d.lenders.offers === 0 && (d.lenders.expired ?? 0) > 0)
    return {
      rank: 30,
      tone: "warn",
      label: `Offer${d.lenders.expired === 1 ? "" : "s"} expired · bring back or close`,
      title: "Every offer on this deal has run out",
    };
  if (d.whatsapp === "HANDOFF") return { rank: 45, tone: "warn", label: WHATSAPP_LABEL.HANDOFF! };
  if (d.quietDays)
    return {
      rank: d.quietDays >= 15 ? 40 : 30,
      tone: "warn",
      label: `Quiet ${d.quietDays}d · follow up`,
      title: "Nothing has moved on this deal",
    };
  if (d.funded) {
    const estimate = "An estimate from the funded terms: every payment counted as made on time";
    if (d.funded.renewalStarted)
      return { rank: 0, tone: "wait", label: `About ${d.funded.pct}% paid · renewal started` };
    return d.funded.mark
      ? {
          rank: 35,
          tone: "good",
          label: `Renewal · about ${d.funded.pct}% paid`,
          title: `${estimate}. Past the ${d.funded.mark}% mark: time for the renewal call`,
        }
      : { rank: 0, tone: "wait", label: `About ${d.funded.pct}% paid`, title: estimate };
  }
  if (d.stage === "RENEWAL_ELIGIBLE") return { rank: 20, tone: "good", label: "Renewal eligible" };
  if (d.whatsapp === "ABANDONED")
    return { rank: 10, tone: "warn", label: WHATSAPP_LABEL.ABANDONED! };
  const column = columnOf(d);
  if (column === "preparing" && !d.signed && d.linkSent)
    return { rank: 0, tone: "wait", label: "Waiting for the merchant to sign" };
  if (d.whatsapp) return { rank: 0, tone: "wait", label: WHATSAPP_LABEL[d.whatsapp] ?? "WhatsApp" };
  if (column === "ready" && d.stage === "PRE_UNDERWRITING")
    return { rank: 0, tone: "wait", label: "Scrubbed" };
  return null;
}

export interface LenderSummary {
  sent: number;
  replied: number;
  offers: number;
  declined: number;
  /** Offers whose time ran out: the lender said yes once, and is not a decline. */
  expired: number;
}

/** Where the lenders stand on a deal, from its submissions' statuses. */
export function lenderSummary(statuses: SubmissionStatus[]): LenderSummary {
  const live = statuses.filter((s) => s !== "DRAFT" && s !== "WITHDRAWN");
  return {
    sent: live.length,
    replied: live.filter((s) => s !== "SENT").length,
    offers: live.filter((s) => s === "APPROVED").length,
    declined: live.filter((s) => s === "DECLINED").length,
    expired: live.filter((s) => s === "EXPIRED").length,
  };
}

/** Which column a deal sits in: the preparing stages split by whether it is signed and unsent. */
export function columnOf(d: Pick<ListDeal, "stage" | "signed" | "sent">): string {
  const col = COLUMNS.find((c) => c.stages.includes(d.stage));
  if (!col) return "preparing";
  if (col.key === "preparing" || col.key === "ready")
    return d.signed && !d.sent ? "ready" : "preparing";
  return col.key;
}

/**
 * The last time something a person would call movement happened: a stage change, an email, note
 * or call, or a submission. The same basis as "quiet" (the record's updatedAt also moves when
 * the CRM re-reads a reply or backfills a field, which is not movement).
 */
export function lastTouch(d: Pick<ListDeal, "stageChangedAt" | "lastActivityAt" | "lastSentAt">) {
  return new Date(
    Math.max(
      d.stageChangedAt.getTime(),
      d.lastActivityAt?.getTime() ?? 0,
      d.lastSentAt?.getTime() ?? 0,
    ),
  );
}

export const SORTS = [
  "attention",
  "activity",
  "name",
  "stage",
  "amount",
  "lenders",
  "days",
  "quiet",
] as const;
export type Sort = (typeof SORTS)[number];

export interface ListQuery {
  /** A column key, or null for every open deal. */
  stage: string | null;
  /** A user id, "none" for unassigned, or null for everyone. */
  rep: string | null;
  q: string;
  quiet: boolean;
  /** Only deals that need a person: anything Attention ranks above "waiting". */
  attention: boolean;
  /** Only deals a lender has made an offer on. */
  offer: boolean;
  /** Only businesses brought back for another round. */
  back: boolean;
  grade: string | null;
  /** A band of the requested amount. */
  amount: AmountBand | null;
  /** Businesses in default with a funder: only those, or all but those. */
  inDefault: "only" | "hide" | null;
  /** Show the deals made to try the CRM out as well. */
  test: boolean;
  sort: Sort;
  dir: "asc" | "desc";
}

export const AMOUNT_BANDS = {
  lt25: { label: "Under $25K", min: 0, max: 25_000 },
  "25to100": { label: "$25K to $100K", min: 25_000, max: 100_000 },
  gt100: { label: "Over $100K", min: 100_000, max: Infinity },
} as const;
export type AmountBand = keyof typeof AMOUNT_BANDS;

/** The list's filters and order from the URL; anything odd falls back to the default. */
export function parseListQuery(p: Record<string, string | undefined>): ListQuery {
  // What needs a person comes first unless the rep asks for another order.
  const sort = SORTS.includes(p.sort as Sort) ? (p.sort as Sort) : "attention";
  const defaultDir: ListQuery["dir"] = sort === "name" || sort === "stage" ? "asc" : "desc";
  return {
    stage: COLUMNS.some((c) => c.key === p.stage) ? p.stage! : null,
    rep: p.rep ? p.rep : null,
    q: (p.q ?? "").trim(),
    quiet: p.quiet === "1",
    attention: p.attention === "1",
    offer: p.offer === "1",
    back: p.back === "1",
    grade: /^[ABCD]$/.test(p.grade ?? "") ? p.grade! : null,
    amount: p.amount && p.amount in AMOUNT_BANDS ? (p.amount as AmountBand) : null,
    inDefault: p.default === "only" || p.default === "hide" ? p.default : null,
    test: p.test === "1",
    sort,
    dir: p.dir === "asc" || p.dir === "desc" ? p.dir : defaultDir,
  };
}

export function filterDeals<T extends ListDeal>(deals: T[], q: ListQuery): T[] {
  const needle = q.q.toLowerCase();
  return deals.filter((d) => {
    if (d.isTest && !q.test) return false;
    if (q.stage && columnOf(d) !== q.stage) return false;
    if (q.rep === "none" && d.ownerId) return false;
    if (q.rep && q.rep !== "none" && d.ownerId !== q.rep) return false;
    if (q.quiet && d.quietDays === null) return false;
    if (q.attention && (dealStatus(d)?.rank ?? 0) === 0) return false;
    if (q.offer && d.lenders.offers === 0) return false;
    if (q.back && (d.round ?? 1) < 2) return false;
    if (q.grade && d.paperGrade !== q.grade) return false;
    if (q.inDefault === "only" && !d.defaulted) return false;
    if (q.inDefault === "hide" && d.defaulted) return false;
    if (q.amount) {
      const band = AMOUNT_BANDS[q.amount];
      if (d.requestedAmount === null) return false;
      if (d.requestedAmount < band.min || d.requestedAmount >= band.max) return false;
    }
    if (
      needle &&
      !d.merchantName.toLowerCase().includes(needle) &&
      !d.legalName.toLowerCase().includes(needle)
    )
      return false;
    return true;
  });
}

export function sortDeals<T extends ListDeal>(deals: T[], sort: Sort, dir: "asc" | "desc"): T[] {
  const sign = dir === "asc" ? 1 : -1;
  const column = (d: T) => COLUMNS.findIndex((c) => c.key === columnOf(d));
  const key = (d: T): number | string => {
    switch (sort) {
      case "name":
        return d.merchantName.toLowerCase();
      case "stage":
        return column(d);
      case "amount":
        return d.requestedAmount ?? -1;
      case "lenders":
        return d.lenders.sent * 1000 + d.lenders.offers;
      case "days":
        return -d.stageChangedAt.getTime(); // more days in stage = larger
      case "quiet":
        return d.quietDays ?? -1;
      case "attention":
        return dealStatus(d)?.rank ?? 0;
      case "activity":
      default:
        return lastTouch(d).getTime();
    }
  };
  return [...deals].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    const cmp =
      typeof ka === "string" && typeof kb === "string"
        ? ka.localeCompare(kb)
        : Number(ka) - Number(kb);
    if (cmp !== 0) return cmp * sign;
    // Equally urgent: the one that has waited longest comes first.
    if (sort === "attention" && Number(ka) > 0)
      return (lastTouch(a).getTime() - lastTouch(b).getTime()) * -sign;
    // Same key: the deal with the newest movement first, so the order is stable and sensible.
    return lastTouch(b).getTime() - lastTouch(a).getTime();
  });
}
