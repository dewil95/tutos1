import { getPrisma } from "@mca/db";

const LABEL: Record<string, string> = {
  PARSE_REPLY: "Lender replies",
  STATEMENT_EXTRACT: "Bank statements",
  STATEMENT_SCRUB: "Bank scrubs",
  APPLICATION_READ: "Applications",
  RISK_REPORT: "Risk reports",
  SEND_SUBMISSION: "Emails to lenders",
  INBOX_SYNC: "Inbox checks",
  HISTORY_IMPORT: "Past-email import",
};

const ago = (d: Date) => {
  const m = Math.round((Date.now() - d.getTime()) / 60_000);
  return m < 1
    ? "now"
    : m < 60
      ? `${m} min`
      : m < 1440
        ? `${Math.round(m / 60)} h`
        : `${Math.round(m / 1440)} d`;
};

/**
 * What the background queue is doing: how much of each kind is waiting, running or failed, how
 * long the oldest has waited, and why the waiting ones are waiting (an AI quota wait says so).
 */
export async function QueueSection({ tenantId }: { tenantId: string }) {
  const prisma = getPrisma();
  const [groups, waiting] = await Promise.all([
    prisma.job.groupBy({
      by: ["type", "status"],
      where: { tenantId, status: { in: ["QUEUED", "RUNNING", "FAILED"] } },
      _count: { _all: true },
      _min: { runAt: true, updatedAt: true },
    }),
    prisma.job.findMany({
      where: { tenantId, status: "QUEUED", lastError: { not: null } },
      orderBy: { runAt: "asc" },
      take: 5,
      select: { type: true, runAt: true, lastError: true, attempts: true },
    }),
  ]);
  if (groups.length === 0) return null;
  const types = [...new Set(groups.map((g) => g.type))].sort();
  const count = (type: string, status: string) =>
    groups.find((g) => g.type === type && g.status === status)?._count._all ?? 0;
  const oldest = (type: string) =>
    groups.find((g) => g.type === type && g.status === "QUEUED")?._min.runAt;
  const queued = groups.filter((g) => g.status === "QUEUED").reduce((a, g) => a + g._count._all, 0);
  return (
    <section className="panel">
      <h2>Background work ({queued} waiting)</h2>
      <div className="tablewrap">
        <table className="grid">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Waiting</th>
              <th>Running</th>
              <th>Failed</th>
              <th>Oldest waiting since</th>
            </tr>
          </thead>
          <tbody>
            {types.map((t) => (
              <tr key={t}>
                <td>{LABEL[t] ?? t}</td>
                <td className="num">{count(t, "QUEUED")}</td>
                <td className="num">{count(t, "RUNNING")}</td>
                <td className="num">{count(t, "FAILED")}</td>
                <td className="small">{oldest(t) ? ago(oldest(t)!) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {waiting.length ? (
        <>
          <p className="small muted">Why the waiting ones wait (newest reason first):</p>
          <ul className="small">
            {waiting.map((j, i) => (
              <li key={i}>
                {LABEL[j.type] ?? j.type} · tries again{" "}
                {ago(j.runAt) === "now"
                  ? "now"
                  : `at ${j.runAt.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}`}{" "}
                · {j.lastError?.slice(0, 200)}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="small muted">
          Work runs every 2 minutes, a few jobs at a time; the AI reads one email in a few seconds.
        </p>
      )}
    </section>
  );
}
