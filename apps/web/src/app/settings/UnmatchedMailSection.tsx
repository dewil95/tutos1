import { getPrisma } from "@mca/db";
import { attachUnmatchedMail, dismissUnmatchedMail } from "./unmatchedActions";

/**
 * Lender emails the CRM could not place on a deal (new thread, no merchant name in the subject,
 * or a sender address it did not know). One click files each one, and the sender is remembered.
 */
export async function UnmatchedMailSection({ tenantId }: { tenantId: string }) {
  const prisma = getPrisma();
  const [total, mails, deals, funders] = await Promise.all([
    prisma.activity.count({
      where: { tenantId, dealId: null, type: "EMAIL", direction: "INBOUND" },
    }),
    prisma.activity.findMany({
      where: { tenantId, dealId: null, type: "EMAIL", direction: "INBOUND" },
      orderBy: { occurredAt: "desc" },
      take: 100,
      select: { id: true, occurredAt: true, fromAddress: true, subject: true, body: true },
    }),
    prisma.deal.findMany({
      where: { tenantId, stage: { notIn: ["FUNDED", "DECLINED", "DEAD"] } },
      include: { merchant: { select: { legalName: true, dba: true } } },
      orderBy: { updatedAt: "desc" },
      take: 300,
    }),
    prisma.funder.findMany({
      where: { tenantId, isActive: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true, emailDomains: true },
    }),
  ]);
  if (mails.length === 0) return null;
  const domainOf = (e: string | null) => e?.split("@")[1]?.toLowerCase() ?? "";
  const guess = (from: string | null) =>
    funders.find((f) =>
      ((f.emailDomains as string[] | null) ?? []).some(
        (k) => k.toLowerCase() === (k.includes("@") ? (from ?? "").toLowerCase() : domainOf(from)),
      ),
    )?.id ?? "";
  return (
    <section className="panel">
      <h2>Unmatched lender mail ({total})</h2>
      <p className="small muted">
        Replies the CRM could not place on a deal: a new thread with no merchant name in the
        subject, or a sender it did not know. Pick the deal and the lender; the email joins the
        deal, the sender is remembered for that lender, and the AI reads the reply. Every inbox
        check also tries these again by itself.
        {total > mails.length ? ` Showing the newest ${mails.length}.` : ""}
      </p>
      <ul className="unmatched">
        {mails.map((m) => (
          <li key={m.id}>
            <div>
              <strong>{m.subject || "(no subject)"}</strong>{" "}
              <span className="small muted">
                · {m.fromAddress ?? "unknown sender"} · {m.occurredAt.toLocaleString("en-US")}
              </span>
              {m.body ? (
                <div className="small muted">{m.body.replace(/\s+/g, " ").slice(0, 160)}</div>
              ) : null}
            </div>
            <form action={attachUnmatchedMail} className="row small">
              <input type="hidden" name="activityId" value={m.id} />
              <select name="dealId" required defaultValue="">
                <option value="" disabled>
                  Deal…
                </option>
                {deals.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.merchant.dba ?? d.merchant.legalName}
                  </option>
                ))}
              </select>
              <select name="funderId" required defaultValue={guess(m.fromAddress)}>
                <option value="" disabled>
                  Lender…
                </option>
                {funders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
              <button type="submit">Attach</button>
              <button type="submit" formAction={dismissUnmatchedMail} className="muted">
                Not lender mail
              </button>
            </form>
          </li>
        ))}
      </ul>
    </section>
  );
}
