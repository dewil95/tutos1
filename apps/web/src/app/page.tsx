import { getPrisma, type DealStage } from "@mca/db";
import { quietDays } from "@/server/quiet";
import { requireUser } from "@/server/auth";
import { READING_PLACEHOLDER } from "@/server/ascendApplication";
import { MIN_REQUESTED_AMOUNT } from "@/server/applicationData";
import {
  CLOSED_STAGES,
  COLUMNS,
  OPEN_STAGES,
  columnOf,
  dealStatus,
  filterDeals,
  isTestName,
  lastTouch,
  lenderSummary,
  parseListQuery,
  sortDeals,
  type BestOffer,
  type ListDeal,
  type Sort,
} from "@/server/dealList";
import { latestOffer, loggedActivityIds } from "@/server/replies";
import { DealFilters } from "./DealFilters";

export const dynamic = "force-dynamic";

/** A nameless "reading…" deal older than this did not get read: say so on the card. */
const READING_STALE_MS = 15 * 60_000;

async function loadDeals(
  tenantId: string,
  stages: DealStage[],
): Promise<{ deals: ListDeal[]; error: string | null }> {
  try {
    const prisma = getPrisma();
    const rows = await prisma.deal.findMany({
      where: { tenantId, stage: { in: stages } },
      include: {
        merchant: { select: { legalName: true, dba: true } },
        owner: { select: { name: true } },
        whatsapp: { select: { status: true } },
        signatures: { select: { id: true }, take: 1 },
        webApplications: {
          select: { id: true },
          where: { origin: { in: ["public", "team"] } },
          take: 1,
        },
        documents: {
          where: { type: "APPLICATION", internalOnly: false },
          select: { uploadedVia: true },
        },
        submissions: {
          where: { status: { notIn: ["DRAFT", "WITHDRAWN"] } },
          select: { status: true, sentAt: true, rawStatusLog: true },
          orderBy: { sentAt: "desc" },
        },
        activities: { select: { occurredAt: true }, orderBy: { occurredAt: "desc" }, take: 1 },
      },
      orderBy: { updatedAt: "desc" },
      take: 300,
    });
    // The terms of each offer live in the lender's reply: read them for the approved files.
    const approved = rows.flatMap((d) => d.submissions.filter((s) => s.status === "APPROVED"));
    const replyIds = approved.flatMap((s) => loggedActivityIds(s.rawStatusLog));
    const replies = replyIds.length
      ? await prisma.activity.findMany({
          where: { id: { in: replyIds }, tenantId },
          select: { id: true, occurredAt: true, aiSummary: true },
        })
      : [];
    const bestOffer = (subs: (typeof rows)[number]["submissions"]): BestOffer | null => {
      let best: BestOffer | null = null;
      for (const s of subs) {
        if (s.status !== "APPROVED") continue;
        const reply = latestOffer(s.rawStatusLog, replies);
        for (const o of reply?.r.offers ?? []) {
          if (best && o.advanceAmount <= best.amount) continue;
          best = {
            amount: o.advanceAmount,
            factor: o.factorRate ?? null,
            term: o.termDays
              ? `${o.termDays}d`
              : o.numberOfPayments
                ? `${o.numberOfPayments} pmts`
                : null,
            at: reply!.a.occurredAt,
          };
        }
      }
      return best;
    };
    return {
      deals: rows.map((d) => ({
        id: d.id,
        stage: d.stage,
        paperGrade: d.paperGrade,
        // A misread "$1" is no amount: it shows as "tbd", like a deal with none.
        requestedAmount:
          d.requestedAmount && Number(d.requestedAmount) >= MIN_REQUESTED_AMOUNT
            ? Number(d.requestedAmount)
            : null,
        merchantName: d.merchant.dba ?? d.merchant.legalName,
        legalName: d.merchant.legalName,
        ownerId: d.ownerId,
        ownerName: d.owner?.name ?? null,
        updatedAt: d.updatedAt,
        stageChangedAt: d.stageChangedAt,
        createdAt: d.createdAt,
        lastActivityAt: d.activities[0]?.occurredAt ?? null,
        lastSentAt: d.submissions[0]?.sentAt ?? null,
        lostReason: d.lostReason,
        signed:
          d.signatures.length > 0 || d.documents.some((doc) => doc.uploadedVia !== "generated"),
        sent: d.submissions.length > 0,
        linkSent: d.webApplications.length > 0,
        whatsapp: d.whatsapp?.status ?? null,
        quietDays: quietDays({
          stage: d.stage,
          stageChangedAt: d.stageChangedAt,
          lastActivityAt: d.activities[0]?.occurredAt ?? null,
          lastSentAt: d.submissions[0]?.sentAt ?? null,
        }),
        lenders: lenderSummary(d.submissions.map((s) => s.status)),
        unread:
          (d.merchant.dba ?? d.merchant.legalName) === READING_PLACEHOLDER &&
          Date.now() - d.createdAt.getTime() > READING_STALE_MS,
        isTest: isTestName(d.merchant.legalName),
        bestOffer: bestOffer(d.submissions),
      })),
      error: null,
    };
  } catch (err) {
    return { deals: [], error: err instanceof Error ? err.message : String(err) };
  }
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

function daysIn(d: Date): string {
  const days = Math.floor((Date.now() - d.getTime()) / 86_400_000);
  return days <= 0 ? "today" : `${days}d`;
}

type Params = Record<string, string | undefined>;

/** The deals URL with some parameters changed; empty values drop the parameter. */
function href(params: Params, changes: Record<string, string | null>): string {
  const next = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...params, ...changes })) if (v) next.set(k, v);
  const s = next.toString();
  return s ? `/?${s}` : "/";
}

/** The one thing to say about a deal: a dot in the colour of what it means, and a few words. */
function Status({ d }: { d: ListDeal }) {
  const s = dealStatus(d);
  return s ? (
    <span className={`st ${s.tone}`} title={s.title}>
      {s.label}
    </span>
  ) : null;
}

export default async function DealsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const user = await requireUser();
  const params = await searchParams;
  if (params.show === "closed") return <ClosedDeals tenantId={user.tenantId} />;
  const view = params.view === "board" ? "board" : "list";
  const { deals: all, error } = await loadDeals(user.tenantId, OPEN_STAGES);
  // Deals made to try the CRM out stay off the page unless asked for.
  const tests = all.filter((d) => d.isTest).length;
  const deals = params.test === "1" ? all : all.filter((d) => !d.isTest);
  const open = deals.filter((d) => d.stage !== "FUNDED" && d.stage !== "RENEWAL_ELIGIBLE");
  const pipeline = open.reduce((a, d) => a + (d.requestedAmount ?? 0), 0);
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Deals</h1>
          <p>
            {open.length} open · {money(pipeline)} requested in the pipeline
          </p>
        </div>
        <span className="row">
          <span className="view-toggle" role="group" aria-label="View">
            <a
              href={href(params, { view: null })}
              aria-current={view === "list" ? "page" : undefined}
            >
              List
            </a>
            <a
              href={href(params, { view: "board" })}
              aria-current={view === "board" ? "page" : undefined}
            >
              Board
            </a>
          </span>
          <a className="small muted" href="/?show=closed">
            Closed deals
          </a>
          <a className="button primary" href="/deals/new">
            New deal
          </a>
        </span>
      </header>
      {error ? (
        <p className="notice error">
          Database not reachable ({error}). On the server, run{" "}
          <code>sudo bash /opt/ascend-crm/deploy/oracle/update.sh</code> (see README).
        </p>
      ) : null}
      {view === "board" ? (
        <Board deals={deals} />
      ) : (
        <List deals={deals} params={params} tenantId={user.tenantId} />
      )}
      {tests ? (
        <p className="small faint list-foot">
          {params.test === "1" ? (
            <a href={href(params, { test: null })}>Hide test deals</a>
          ) : (
            <a href={href(params, { test: "1" })}>
              Show {tests} test deal{tests === 1 ? "" : "s"}
            </a>
          )}
        </p>
      ) : null}
    </>
  );
}

/** The pipeline as a table: filter by stage and rep, search, sort by any column. */
async function List({
  deals,
  params,
  tenantId,
}: {
  deals: ListDeal[];
  params: Params;
  tenantId: string;
}) {
  const query = parseListQuery(params);
  const reps = await getPrisma().user.findMany({
    where: { tenantId, isActive: true },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  const shown = sortDeals(filterDeals(deals, query), query.sort, query.dir);
  const counts = Object.fromEntries(COLUMNS.map((c) => [c.key, 0]));
  for (const d of deals) counts[columnOf(d)]!++;
  const keep: Record<string, string> = {};
  for (const k of ["stage", "sort", "dir", "test"]) if (params[k]) keep[k] = params[k]!;

  const Th = ({ sort, children, num }: { sort: Sort; children: string; num?: boolean }) => {
    const on = query.sort === sort;
    const nextDir = on ? (query.dir === "asc" ? "desc" : "asc") : null;
    return (
      <th
        className={num ? "num" : undefined}
        aria-sort={on ? (query.dir === "asc" ? "ascending" : "descending") : undefined}
      >
        <a className={`sort ${on ? "on" : ""}`} href={href(params, { sort, dir: nextDir })}>
          {children}
          <svg
            viewBox="0 0 10 10"
            aria-hidden="true"
            className={on && query.dir === "asc" ? "up" : ""}
          >
            <path d="M2 4l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </a>
      </th>
    );
  };

  return (
    <>
      <nav className="stage-tabs" aria-label="Stage">
        <a href={href(params, { stage: null })} aria-current={!query.stage ? "page" : undefined}>
          All <span className="count">{deals.length}</span>
        </a>
        {COLUMNS.map((c) => (
          <a
            key={c.key}
            href={href(params, { stage: c.key })}
            aria-current={query.stage === c.key ? "page" : undefined}
            title={c.hint}
          >
            {c.label} <span className="count">{counts[c.key]}</span>
          </a>
        ))}
      </nav>
      <DealFilters
        q={query.q}
        rep={query.rep ?? ""}
        quiet={query.quiet}
        reps={reps}
        keep={keep}
        clearHref={href(params, { q: null, rep: null, quiet: null })}
      />
      {shown.length === 0 ? (
        <p className="empty">No deals match.</p>
      ) : (
        <div className="tablewrap">
          <table className="grid deals">
            <thead>
              <tr>
                <Th sort="name">Business</Th>
                <Th sort="stage">Stage</Th>
                <Th sort="amount" num>
                  Requested
                </Th>
                <th>Grade</th>
                <th>Rep</th>
                <Th sort="lenders">Lenders</Th>
                <Th sort="activity">Last activity</Th>
                <Th sort="days">In stage</Th>
                <Th sort="attention">Attention</Th>
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => {
                const column = columnOf(d);
                const col = COLUMNS.find((c) => c.key === column)!;
                return (
                  <tr key={d.id}>
                    <td className="name">
                      <a href={`/deals/${d.id}`}>{d.merchantName}</a>
                      {d.legalName !== d.merchantName ? (
                        <span className="small faint">{d.legalName}</span>
                      ) : null}
                    </td>
                    <td>
                      <span className={`st stage-${column}`}>{col.label}</span>
                    </td>
                    <td className="num">
                      {d.requestedAmount ? (
                        money(d.requestedAmount)
                      ) : (
                        <span className="faint">tbd</span>
                      )}
                    </td>
                    <td>
                      {d.paperGrade ? (
                        <span className="grade">{d.paperGrade}</span>
                      ) : (
                        <span className="faint">—</span>
                      )}
                    </td>
                    <td className="small">
                      {d.ownerName ?? <span className="faint">unassigned</span>}
                    </td>
                    <td className="small lenders">
                      {d.lenders.sent === 0 ? (
                        <span className="faint">not sent</span>
                      ) : (
                        <>
                          <span className="num">{d.lenders.sent}</span> sent
                          {d.lenders.replied ? (
                            <>
                              {" · "}
                              <span className="num">{d.lenders.replied}</span> replied
                            </>
                          ) : null}
                          {d.lenders.offers ? (
                            <span className="good">
                              {" · "}
                              <span className="num">{d.lenders.offers}</span>{" "}
                              {d.lenders.offers === 1 ? "offer" : "offers"}
                            </span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="small when">{daysIn(lastTouch(d))}</td>
                    <td className="small when">{daysIn(d.stageChangedAt)}</td>
                    <td>
                      <Status d={d} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="small faint list-foot">
        {shown.length === deals.length
          ? `${deals.length} deals`
          : `${shown.length} of ${deals.length} deals`}
      </p>
    </>
  );
}

/** The pipeline as six columns, one card per deal. */
function Board({ deals }: { deals: ListDeal[] }) {
  return (
    <div className="board">
      {COLUMNS.map((col) => {
        const inColumn = deals.filter((d) => columnOf(d) === col.key);
        return (
          <section className="column" key={col.key}>
            <h3 title={col.hint}>
              {col.label}
              <span className="count">{inColumn.length}</span>
            </h3>
            {inColumn.length === 0 ? <p className="empty">No deals</p> : null}
            {inColumn.map((d) => (
              <a className="card" key={d.id} href={`/deals/${d.id}`}>
                <span className="name" title={d.legalName}>
                  {d.merchantName}
                </span>
                {d.bestOffer && (col.key === "offers" || col.key === "contract") ? (
                  <span className="amount offer" title="The largest offer so far">
                    {money(d.bestOffer.amount)}
                    <span className="terms">
                      {[
                        d.bestOffer.factor,
                        d.bestOffer.term,
                        `${d.lenders.offers} offer${d.lenders.offers === 1 ? "" : "s"}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                ) : (
                  <span className="amount">
                    {d.requestedAmount ? (
                      money(d.requestedAmount)
                    ) : (
                      <span className="faint">amount tbd</span>
                    )}
                  </span>
                )}
                <Status d={d} />
                <span className="meta">
                  <span>
                    {d.paperGrade ? <span className="grade">{d.paperGrade}</span> : null}{" "}
                    {d.ownerName ?? ""}
                  </span>
                  <span className="faint" title="Time in this stage">
                    {daysIn(d.stageChangedAt)}
                  </span>
                </span>
              </a>
            ))}
          </section>
        );
      })}
    </div>
  );
}

/** Deals taken off the board (dead or declined), newest first, each one a click away. */
async function ClosedDeals({ tenantId }: { tenantId: string }) {
  const { deals, error } = await loadDeals(tenantId, CLOSED_STAGES);
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Closed deals</h1>
          <p>{deals.length} dead or declined · open one to reopen it</p>
        </div>
        <a className="button" href="/">
          Back to deals
        </a>
      </header>
      {error ? <p className="notice error">{error}</p> : null}
      {deals.length === 0 ? <p className="empty">No closed deals.</p> : null}
      {deals.length ? (
        <div className="tablewrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Merchant</th>
                <th>Requested</th>
                <th>Closed as</th>
                <th>Reason</th>
                <th>Rep</th>
                <th>When</th>
              </tr>
            </thead>
            <tbody>
              {deals.map((d) => (
                <tr key={d.id}>
                  <td>
                    <a href={`/deals/${d.id}`}>{d.merchantName}</a>
                  </td>
                  <td className="num">{d.requestedAmount ? money(d.requestedAmount) : "—"}</td>
                  <td>{d.stage === "DEAD" ? "Dead" : "Declined"}</td>
                  <td className="small">{d.lostReason ?? "—"}</td>
                  <td className="small">{d.ownerName ?? ""}</td>
                  <td className="small when">{daysIn(d.stageChangedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
