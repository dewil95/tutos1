import { DECLINE_CATEGORY_LABEL, declineCategoryFor, isReasonLabel } from "@mca/ai";

/**
 * The deal page's lender list as a scoreboard: offers first, then what is still open, with the
 * declines folded into one line by kind of reason.
 */

/** Where a submission sits in the list: offers, stips, in review, no reply yet, then the rest. */
export function lenderGroup(status: string): number {
  switch (status) {
    case "APPROVED":
      return 0;
    case "STIPS_REQUESTED":
      return 1;
    case "IN_REVIEW":
    case "ACKNOWLEDGED":
      return 2;
    case "SENT":
    case "DRAFT":
      return 3;
    default:
      return 4;
  }
}

/** Declines and expired offers are folded away; everything else stays in the open list. */
export const isSettledNo = (status: string) => status === "DECLINED" || status === "EXPIRED";

const kindsOf = (reason: string | null) => [
  ...new Set(
    (reason ?? "")
      .split(/;\s*/)
      .map((part) => declineCategoryFor(part))
      .filter(Boolean),
  ),
];

/** Declines counted by kind of reason, most common first; a file with two reasons counts in both. */
export function declineSummary(reasons: (string | null)[]): { label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const reason of reasons)
    for (const kind of kindsOf(reason)) {
      const label = DECLINE_CATEGORY_LABEL[kind] ?? "Other";
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  return [...counts]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/**
 * The one line that says why a lender declined: the reason read from its email, else the
 * summary of its reply, else a plain statement that none was read (never a fragment such as
 * "Reason(s):").
 */
export function declineLine(
  reason: string | null,
  summary: string | null,
): { text: string; read: boolean } {
  const parts = (reason ?? "")
    .split(/;\s*/)
    .map((p) => p.trim())
    .filter((p) => p && !isReasonLabel(p));
  if (parts.length) return { text: parts.join("; "), read: true };
  const said = summary?.trim();
  if (said) return { text: said, read: true };
  return { text: "Reason not read", read: false };
}

/** A date as the rep thinks of it: "today", "3d ago", "5w ago". */
export function ago(date: Date, now = Date.now()): string {
  const days = Math.floor((now - date.getTime()) / 86_400_000);
  if (days <= 0) return "today";
  if (days < 28) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

/** The addresses a send went to that are the lender's own, without the team's standing CCs. */
export function lenderAddresses(
  to: string[],
  cc: string[],
  teamCc: string[],
): { to: string[]; cc: string[] } {
  const team = new Set(teamCc.map((a) => a.trim().toLowerCase()));
  return { to, cc: cc.filter((a) => !team.has(a.trim().toLowerCase())) };
}
