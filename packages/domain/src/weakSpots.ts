import type { ScrubReport } from "./scrub";

/**
 * What lenders decline on beyond the roster's minimums, as the bank scrub measured it on this
 * deal. The kinds are the same words the CRM sorts lenders' decline reasons into, so a deal's
 * weak spot can be set against how often a lender has declined for exactly that.
 */
export type WeakSpotKind =
  "BAD_BALANCES" | "NEW_FUNDING_MTD" | "TOO_MANY_POSITIONS" | "DECLINING_DEPOSITS";

export interface WeakSpot {
  kind: WeakSpotKind;
  /** What the scrub saw, in a few words: "7 negative days in 2026-11". */
  detail: string;
}

/** How each kind reads in a sentence: "declined 9 files for …". */
export const WEAK_SPOT_LABEL: Record<WeakSpotKind, string> = {
  BAD_BALANCES: "low or negative balances",
  NEW_FUNDING_MTD: "recent funding",
  TOO_MANY_POSITIONS: "too much existing debt",
  DECLINING_DEPOSITS: "falling revenue",
};

const pct = (n: number) => `${Math.round(n * 100)}%`;

/**
 * The deal's weak spots, most telling first within each kind. Lenders start passing on
 * balances well before the scrub raises its own flag, so three negative days in the latest
 * month already count.
 */
export function weakSpots(report: ScrubReport | null | undefined): WeakSpot[] {
  if (!report?.months?.length) return [];
  const out: WeakSpot[] = [];
  const latest = report.latestMonth;
  const flag = (code: string) => (report.flags ?? []).find((f) => f.code === code);

  const negLatest = report.months
    .filter((m) => m.month === latest)
    .reduce((a, m) => a + m.negativeDays, 0);
  const worstNeg = flag("NEGATIVE_DAYS");
  const nsf = flag("NSF");
  if (negLatest >= 3)
    out.push({ kind: "BAD_BALANCES", detail: `${negLatest} negative days in ${latest}` });
  else if (worstNeg)
    out.push({ kind: "BAD_BALANCES", detail: worstNeg.message.replace(/\.$/, "") });
  else if (flag("LOW_BALANCES"))
    out.push({ kind: "BAD_BALANCES", detail: "low average daily balance" });
  else if (nsf) out.push({ kind: "BAD_BALANCES", detail: nsf.message.replace(/\.$/, "") });

  const funding = flag("NEW_FUNDING") ?? flag("NEW_POSITION");
  if (funding)
    out.push({
      kind: "NEW_FUNDING_MTD",
      detail:
        funding.code === "NEW_FUNDING"
          ? `new financing deposited in ${funding.month ?? latest}`
          : `a new advance payment started in ${funding.month ?? latest}`,
    });

  if ((report.holdbackBurdenPct ?? 0) > 0.2)
    out.push({
      kind: "TOO_MANY_POSITIONS",
      detail: `advances take ${pct(report.holdbackBurdenPct)} of revenue`,
    });

  const falling = flag("DECLINING_REVENUE");
  if (falling) {
    const drop = /is (\d+%) below/.exec(falling.message)?.[1];
    out.push({
      kind: "DECLINING_DEPOSITS",
      detail: `revenue ${drop ? `down ${drop}` : "down"} in ${falling.month ?? latest}`,
    });
  }
  return out;
}
