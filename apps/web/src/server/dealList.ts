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
}

export interface LenderSummary {
  sent: number;
  replied: number;
  offers: number;
  declined: number;
}

/** Where the lenders stand on a deal, from its submissions' statuses. */
export function lenderSummary(statuses: SubmissionStatus[]): LenderSummary {
  const live = statuses.filter((s) => s !== "DRAFT" && s !== "WITHDRAWN");
  return {
    sent: live.length,
    replied: live.filter((s) => s !== "SENT").length,
    offers: live.filter((s) => s === "APPROVED").length,
    declined: live.filter((s) => s === "DECLINED" || s === "EXPIRED").length,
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

export const SORTS = ["activity", "name", "stage", "amount", "lenders", "days", "quiet"] as const;
export type Sort = (typeof SORTS)[number];

export interface ListQuery {
  /** A column key, or null for every open deal. */
  stage: string | null;
  /** A user id, "none" for unassigned, or null for everyone. */
  rep: string | null;
  q: string;
  quiet: boolean;
  sort: Sort;
  dir: "asc" | "desc";
}

/** The list's filters and order from the URL; anything odd falls back to the default. */
export function parseListQuery(p: Record<string, string | undefined>): ListQuery {
  const sort = SORTS.includes(p.sort as Sort) ? (p.sort as Sort) : "activity";
  const defaultDir: ListQuery["dir"] = sort === "name" || sort === "stage" ? "asc" : "desc";
  return {
    stage: COLUMNS.some((c) => c.key === p.stage) ? p.stage! : null,
    rep: p.rep ? p.rep : null,
    q: (p.q ?? "").trim(),
    quiet: p.quiet === "1",
    sort,
    dir: p.dir === "asc" || p.dir === "desc" ? p.dir : defaultDir,
  };
}

export function filterDeals<T extends ListDeal>(deals: T[], q: ListQuery): T[] {
  const needle = q.q.toLowerCase();
  return deals.filter((d) => {
    if (q.stage && columnOf(d) !== q.stage) return false;
    if (q.rep === "none" && d.ownerId) return false;
    if (q.rep && q.rep !== "none" && d.ownerId !== q.rep) return false;
    if (q.quiet && d.quietDays === null) return false;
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
    // Same key: the deal with the newest movement first, so the order is stable and sensible.
    return lastTouch(b).getTime() - lastTouch(a).getTime();
  });
}
