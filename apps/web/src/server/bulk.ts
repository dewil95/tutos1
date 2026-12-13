/** The reasons a rep can close several deals with at once (the same words as on a deal's page). */
export const BULK_CLOSE_REASONS: Record<string, string> = {
  duplicate: "Duplicate of another deal",
  quiet: "Merchant went quiet",
  declined: "Declined by every lender",
  test: "Test or not a real deal",
};

/** At most this many deals change in one go. */
export const BULK_LIMIT = 100;

/** The ticked deal ids from the form: text only, no repeats, capped. */
export function bulkIds(values: unknown[]): string[] {
  const ids = values.filter(
    (v): v is string => typeof v === "string" && /^[a-z0-9]{8,40}$/i.test(v),
  );
  return [...new Set(ids)].slice(0, BULK_LIMIT);
}

/** Where to go back to after a bulk change: the deals list with its filters, never another site. */
export function bulkBack(value: string): string {
  return value === "/" || value.startsWith("/?") ? value.slice(0, 500) : "/";
}

/** The middle value; the mean of the two middle ones for an even count. Null for none. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
