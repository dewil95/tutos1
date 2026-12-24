import { columnOf, type ListDeal } from "./dealList";

/**
 * The four figures above the deals list. Each is something a rep acts on today, and each links
 * to the deals behind it; none is a forecast.
 */
export interface PipelineStats {
  /** Deals with an offer the merchant has not answered: how many, and their largest offers added up. */
  offers: { deals: number; amount: number };
  /** Deals where nothing has moved: a week or two, and longer. */
  quiet: { total: number; recent: number; old: number };
  /** Deals that reached Funded this calendar month, and last month. */
  funded: { thisMonth: number; lastMonth: number; amount: number };
  /** Of the files sent in the last 30 days, the share a lender approved; and the 30 days before. */
  offerRate: { sent: number; approved: number; rate: number | null; before: number | null };
}

export interface SentFile {
  status: string;
  sentAt: Date | null;
}

const DAY = 86_400_000;

export function pipelineStats(
  deals: (ListDeal & { soldAmount?: number | null })[],
  sent: SentFile[],
  now = new Date(),
): PipelineStats {
  const live = deals.filter((d) => !d.isTest);
  const inOffers = live.filter((d) => columnOf(d) === "offers" && d.lenders.offers > 0);
  const quiet = live.filter((d) => d.quietDays !== null);

  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const funded = live.filter((d) => columnOf(d) === "funded");
  const thisMonth = funded.filter((d) => d.stageChangedAt >= monthStart);
  const lastMonth = funded.filter(
    (d) => d.stageChangedAt >= lastMonthStart && d.stageChangedAt < monthStart,
  );

  const rate = (from: number, to: number) => {
    const files = sent.filter(
      (s) => s.sentAt && s.sentAt.getTime() >= from && s.sentAt.getTime() < to,
    );
    // An offer that has since run out still counts: the lender said yes to the file.
    const approved = files.filter((s) => s.status === "APPROVED" || s.status === "EXPIRED").length;
    return { sent: files.length, approved, rate: files.length ? approved / files.length : null };
  };
  const last30 = rate(now.getTime() - 30 * DAY, now.getTime() + DAY);
  const before = rate(now.getTime() - 60 * DAY, now.getTime() - 30 * DAY);

  return {
    offers: {
      deals: inOffers.length,
      amount: inOffers.reduce((sum, d) => sum + (d.bestOffer?.amount ?? 0), 0),
    },
    quiet: {
      total: quiet.length,
      recent: quiet.filter((d) => d.quietDays! < 15).length,
      old: quiet.filter((d) => d.quietDays! >= 15).length,
    },
    funded: {
      thisMonth: thisMonth.length,
      lastMonth: lastMonth.length,
      amount: thisMonth.reduce((sum, d) => sum + (d.soldAmount ?? d.bestOffer?.amount ?? 0), 0),
    },
    offerRate: { ...last30, before: before.rate },
  };
}

/** "$1.2M", "$45K", "$900". */
export function shortMoney(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `$${Math.round(n / 1_000)}K`;
  return `$${Math.round(n)}`;
}
