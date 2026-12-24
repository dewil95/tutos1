import { Fragment } from "react";
import { fundedProgress, fundedTerms, savedFunding } from "@/server/fundedProgress";
import { roundsOf } from "@/server/bringBack";
import { getPrisma, type DealStage } from "@mca/db";
import { quietDays } from "@/server/quiet";
import { requireUser } from "@/server/auth";
import { READING_PLACEHOLDER } from "@/server/ascendApplication";
import { MIN_REQUESTED_AMOUNT } from "@/server/applicationData";
import { pipelineStats, shortMoney, type SentFile } from "@/server/pipelineStats";
import {
  AMOUNT_BANDS,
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
import { BULK_CLOSE_REASONS, median } from "@/server/bulk";
import { bulkDeals } from "./actions";
import { DealFilters } from "./DealFilters";
import { DealListKeys, type DealPeek } from "./DealListKeys";

export const dynamic = "force-dynamic";

/** A nameless "reading…" deal older than this did not get read: say so on the card. */
const READING_STALE_MS = 15 * 60_000;

async function loadDeals(
  tenantId: string,
  stages: DealStage[],
): Promise<{ deals: (ListDeal & { soldAmount: number | null })[]; error: string | null }> {
  try {
    const prisma = getPrisma();
    const rows = await prisma.deal.findMany({
      where: { tenantId, stage: { in: stages } },
      include: {
        merchant: { select: { legalName: true, dba: true, defaultedAt: true } },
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
          select: {
            status: true,
            sentAt: true,
            rawStatusLog: true,
            funder: { select: { name: true } },
          },
          orderBy: { sentAt: "desc" },
        },
        activities: { select: { occurredAt: true }, orderBy: { occurredAt: "desc" }, take: 1 },
      },
      orderBy: { updatedAt: "desc" },
      take: 300,
    });
    const rounds = await roundsOf(prisma, tenantId, rows);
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
    // Funded deals: an estimate of how much is paid, from the typed terms or the lender's offer.
    const fundedOf = (d: (typeof rows)[number]) => {
      if (d.stage !== "FUNDED" && d.stage !== "RENEWAL_ELIGIBLE") return null;
      const progress = fundedProgress(
        fundedTerms(
          savedFunding(d),
          {
            amount: d.soldAmount ? Number(d.soldAmount) : null,
            factor: d.soldFactor ? Number(d.soldFactor) : null,
            termDays: d.soldTermDays,
          },
          d.stageChangedAt,
          d.submissions.map((s) => ({ ...s, funderName: s.funder.name })),
          replies,
        ),
      );
      return progress
        ? {
            pct: progress.pct,
            mark: progress.mark,
            renewalStarted: rows.some((r) => r.parentDealId === d.id && r.isRenewal),
          }
        : null;
    };
    return {
      deals: rows.map((d) => ({
        id: d.id,
        stage: d.stage,
        soldAmount: d.soldAmount ? Number(d.soldAmount) : null,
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
          defaulted: !!d.merchant.defaultedAt,
        }),
        defaulted: !!d.merchant.defaultedAt,
        round: rounds.get(d.id) ?? 1,
        funded: fundedOf(d),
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
  const params = { ...(await searchParams) };
  if (params.rep === "me") params.rep = user.id;
  if (params.show === "closed") return <ClosedDeals tenantId={user.tenantId} />;
  const view = params.view === "board" ? "board" : "list";
  const { deals: all, error } = await loadDeals(user.tenantId, OPEN_STAGES);
  // Deals made to try the CRM out stay off the page unless asked for.
  const tests = all.filter((d) => d.isTest).length;
  const deals = params.test === "1" ? all : all.filter((d) => !d.isTest);
  const open = deals.filter((d) => d.stage !== "FUNDED" && d.stage !== "RENEWAL_ELIGIBLE");
  const backCount = open.filter((d) => (d.round ?? 1) > 1).length;
  const stats = pipelineStats(all, await sentFiles(user.tenantId));
  return (
    <>
      <header className="page-head">
        <div>
          <h1>Deals</h1>
          <p>
            {open.length} open
            {backCount ? (
              <>
                {" · "}
                <a href={href(params, { back: "1" })}>{backCount} brought back</a>
              </>
            ) : null}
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
      <Kpis stats={stats} params={params} />
      {view === "board" ? (
        <Board deals={deals} params={params} userId={user.id} />
      ) : (
        <List deals={deals} params={params} tenantId={user.tenantId} userId={user.id} />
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

const NO_FILTERS = {
  q: null,
  rep: null,
  quiet: null,
  offer: null,
  back: null,
  grade: null,
  amount: null,
  default: null,
};

/** The mark on a business that defaulted on an advance with a funder. */
const DefaultMark = () => (
  <span className="st bad default-mark" title="In default with a funder: chased every 30 days">
    Default
  </span>
);

/** The mark on a business shopped before and brought back for another round. */
const RoundMark = ({ round }: { round?: number }) =>
  (round ?? 1) > 1 ? (
    <span className="st wait default-mark" title="Shopped before and brought back">
      Round {round}
    </span>
  ) : null;

/** All deals, the signed-in rep's own, and the ones that need a person: on the list and the board. */
function SavedViews({ params, userId }: { params: Params; userId: string }) {
  const query = parseListQuery(params);
  const views = [
    {
      label: "All deals",
      href: href(params, { ...NO_FILTERS, attention: null }),
      on: !query.attention && query.rep !== userId,
    },
    {
      label: "My deals",
      href: href(params, { ...NO_FILTERS, attention: null, rep: userId }),
      on: !query.attention && query.rep === userId,
    },
    {
      label: "Needs follow-up",
      href: href(params, { ...NO_FILTERS, attention: "1" }),
      on: query.attention,
    },
  ];
  return (
    <span className="view-toggle" role="group" aria-label="Saved views">
      {views.map((v) => (
        <a key={v.label} href={v.href} aria-current={v.on ? "page" : undefined}>
          {v.label}
        </a>
      ))}
    </span>
  );
}

/** Files sent in the last 60 days, for the offer rate (closed deals count too). */
async function sentFiles(tenantId: string): Promise<SentFile[]> {
  try {
    return await getPrisma().submission.findMany({
      where: {
        deal: { tenantId, merchant: { NOT: { legalName: { startsWith: "TEST " } } } },
        status: { notIn: ["DRAFT", "WITHDRAWN"] },
        sentAt: { gte: new Date(Date.now() - 60 * 86_400_000) },
      },
      select: { status: true, sentAt: true },
    });
  } catch {
    return []; // the page already says the database is not reachable
  }
}

/** Four figures a rep acts on today; each opens the deals behind it. */
function Kpis({ stats, params }: { stats: ReturnType<typeof pipelineStats>; params: Params }) {
  const { offers, quiet, funded, offerRate } = stats;
  const pct = (r: number) => `${Math.round(r * 100)}%`;
  const change = funded.thisMonth - funded.lastMonth;
  const points =
    offerRate.rate !== null && offerRate.before !== null
      ? Math.round((offerRate.rate - offerRate.before) * 100)
      : null;
  const on = (key: string, value: string) => (params[key] === value ? "page" : undefined);
  return (
    <nav className="kpis" aria-label="Today">
      <a href="/?stage=offers&offer=1" aria-current={on("offer", "1")}>
        <span className="label">Offers in hand</span>
        <span className="value">{shortMoney(offers.amount)}</span>
        <span className="note">
          {offers.deals} deal{offers.deals === 1 ? "" : "s"} waiting on the merchant
        </span>
      </a>
      <a href="/?quiet=1" aria-current={on("quiet", "1")}>
        <span className="label">Quiet deals</span>
        <span className="value">{quiet.total}</span>
        <span className="note">
          {quiet.recent} for 1 to 2 weeks · {quiet.old} longer
        </span>
      </a>
      <a href="/?stage=funded" aria-current={on("stage", "funded")}>
        <span className="label">Funded this month</span>
        <span className="value">
          {funded.thisMonth}
          {funded.amount ? <span className="unit"> · {shortMoney(funded.amount)}</span> : null}
        </span>
        <span className={`note ${change > 0 ? "up" : change < 0 ? "down" : ""}`}>
          {change === 0
            ? "same as last month"
            : `${Math.abs(change)} ${change > 0 ? "more" : "fewer"} than last month`}
        </span>
      </a>
      <a href="/lenders">
        <span className="label">Offer rate, 30 days</span>
        <span className="value">{offerRate.rate === null ? "—" : pct(offerRate.rate)}</span>
        <span
          className={`note ${points && points > 0 ? "up" : points && points < 0 ? "down" : ""}`}
        >
          {offerRate.approved} of {offerRate.sent} files sent
          {points === null || points === 0
            ? ""
            : ` · ${Math.abs(points)} pt${Math.abs(points) === 1 ? "" : "s"} ${points > 0 ? "up" : "down"}`}
        </span>
      </a>
    </nav>
  );
}

/** Where the lenders stand, as one bar: offers, still looking, declined, no reply yet. */
function LenderBar({ l }: { l: ListDeal["lenders"] }) {
  const looking = Math.max(0, l.replied - l.offers - l.declined - l.expired);
  const silent = Math.max(0, l.sent - l.replied);
  const parts: [string, number, string][] = [
    ["good", l.offers, `${l.offers} offer${l.offers === 1 ? "" : "s"}`],
    ["wait", looking, `${looking} in review`],
    ["none", l.expired, `${l.expired} expired`],
    ["bad", l.declined, `${l.declined} declined`],
    ["none", silent, `${silent} no reply`],
  ];
  const title = `${l.sent} sent: ${parts
    .filter(([, n]) => n)
    .map(([, , text]) => text)
    .join(", ")}`;
  return (
    <span className="lender-bar" title={title}>
      <span className="bar" aria-hidden="true">
        {parts.map(([tone, n], i) =>
          n ? <i key={i} className={tone} style={{ flexGrow: n }} /> : null,
        )}
      </span>
      <span className="num">{l.sent}</span>
      {l.offers ? (
        <span className="good">
          {l.offers} offer{l.offers === 1 ? "" : "s"}
        </span>
      ) : null}
    </span>
  );
}

/** The pipeline as a table: filter by stage and rep, search, sort by any column. */
async function List({
  deals,
  params,
  tenantId,
  userId,
}: {
  deals: ListDeal[];
  params: Params;
  tenantId: string;
  userId: string;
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
  const peeks: DealPeek[] = shown.map((d) => {
    const s = dealStatus(d);
    const l = d.lenders;
    return {
      id: d.id,
      name: d.merchantName,
      legalName: d.legalName !== d.merchantName ? d.legalName : null,
      stage: COLUMNS.find((c) => c.key === columnOf(d))!.label,
      requested: d.requestedAmount ? money(d.requestedAmount) : "tbd",
      grade: d.paperGrade,
      rep: d.ownerName,
      defaulted: !!d.defaulted,
      round: d.round ?? 1,
      status: s ? { label: s.label, tone: s.tone } : null,
      offer: d.bestOffer
        ? [money(d.bestOffer.amount), d.bestOffer.factor, d.bestOffer.term]
            .filter(Boolean)
            .join(" · ")
        : null,
      lenders: {
        sent: l.sent,
        offers: l.offers,
        review: Math.max(0, l.replied - l.offers - l.declined - l.expired),
        expired: l.expired,
        declined: l.declined,
        silent: Math.max(0, l.sent - l.replied),
      },
      lastActivity: daysIn(lastTouch(d)),
      inStage: daysIn(d.stageChangedAt),
    };
  });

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
      <div className="filter-row">
        <SavedViews params={params} userId={userId} />
        <DealFilters
          values={{
            q: query.q,
            rep: query.rep ?? "",
            grade: query.grade ?? "",
            amount: query.amount ?? "",
            inDefault: query.inDefault ?? "",
            quiet: query.quiet,
            offer: query.offer,
            back: query.back,
            attention: query.attention,
          }}
          reps={reps}
          amounts={Object.entries(AMOUNT_BANDS).map(([key, b]) => ({ key, label: b.label }))}
          keep={keep}
          clearHref={href(params, NO_FILTERS)}
        />
      </div>
      {shown.length === 0 ? (
        <p className="empty">No deals match.</p>
      ) : (
        <form action={bulkDeals} className="bulk">
          <input type="hidden" name="back" value={href(params, {})} />
          <div className="tablewrap">
            <table className="grid deals">
              <thead>
                <tr>
                  <th className="tick">
                    <input type="checkbox" className="all" aria-label="Select every deal shown" />
                  </th>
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
                    <tr key={d.id} data-id={d.id}>
                      <td className="tick">
                        <input
                          type="checkbox"
                          name="id"
                          value={d.id}
                          aria-label={`Select ${d.merchantName}`}
                        />
                      </td>
                      <td className="name">
                        <a href={`/deals/${d.id}`}>{d.merchantName}</a>
                        {d.defaulted ? <DefaultMark /> : null}
                        <RoundMark round={d.round} />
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
                          <LenderBar l={d.lenders} />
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
          <div className="bulk-bar">
            <DealListKeys deals={peeks} />
            <span className="row">
              <select name="ownerId" aria-label="Rep to assign" defaultValue="">
                <option value="">Unassigned</option>
                {reps.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <button type="submit" name="do" value="assign">
                Assign rep
              </button>
            </span>
            <details className="bulk-close">
              <summary>Close deals…</summary>
              <span className="row">
                <select name="reason" aria-label="Reason for closing" defaultValue="">
                  <option value="">Reason…</option>
                  {Object.entries(BULK_CLOSE_REASONS).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
                <button type="submit" name="do" value="close">
                  Close the selected deals
                </button>
                <span className="small muted">They leave the board; each can be reopened.</span>
              </span>
            </details>
          </div>
        </form>
      )}
      <p className="small faint list-foot">
        <span className="keys-hint">
          <kbd>J</kbd> <kbd>K</kbd> move · <kbd>Space</kbd> peek · <kbd>Enter</kbd> open ·{" "}
          <kbd>X</kbd> select · <kbd>/</kbd> search
        </span>
        {shown.length === deals.length
          ? `${deals.length} deals`
          : `${shown.length} of ${deals.length} deals`}
      </p>
    </>
  );
}

const BOARD_FOLD = 15;

/** A board card: the business, the money, the one status, grade, rep and time in the stage. */
function Card({ d, column }: { d: ListDeal; column: string }) {
  return (
    <a className="card" href={`/deals/${d.id}`}>
      <span className="name" title={d.legalName}>
        {d.merchantName}
      </span>
      {d.bestOffer && (column === "offers" || column === "contract") ? (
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
          {d.requestedAmount ? money(d.requestedAmount) : <span className="faint">amount tbd</span>}
        </span>
      )}
      <Status d={d} />
      {d.defaulted ? <DefaultMark /> : null}
      <RoundMark round={d.round} />
      <span className="meta">
        <span>
          {d.paperGrade ? <span className="grade">{d.paperGrade}</span> : null} {d.ownerName ?? ""}
        </span>
        <span className="faint" title="Time in this stage">
          {daysIn(d.stageChangedAt)}
        </span>
      </span>
    </a>
  );
}

/**
 * The pipeline as six columns, one card per deal. Each column says how many deals it holds, the
 * money in it and the median time deals have sat there; past 15 cards the rest fold away.
 */
function Board({ deals, params, userId }: { deals: ListDeal[]; params: Params; userId: string }) {
  const query = parseListQuery(params);
  const shown = filterDeals(deals, { ...query, stage: null });
  const byRep = params.group === "rep";
  return (
    <>
      <div className="filter-row">
        <SavedViews params={params} userId={userId} />
        <a
          className={`pill-filter ${byRep ? "on" : ""}`}
          href={href(params, { group: byRep ? null : "rep" })}
          aria-pressed={byRep}
        >
          Group by rep
        </a>
      </div>
      <div className="board">
        {COLUMNS.map((col) => {
          const inColumn = shown.filter((d) => columnOf(d) === col.key);
          const offers = col.key === "offers" || col.key === "contract";
          const total = inColumn.reduce(
            (sum, d) => sum + ((offers ? d.bestOffer?.amount : null) ?? d.requestedAmount ?? 0),
            0,
          );
          const days = median(
            inColumn.map((d) => Math.floor((Date.now() - d.stageChangedAt.getTime()) / 86_400_000)),
          );
          const ordered = byRep
            ? [...inColumn].sort((a, b) =>
                (a.ownerName ?? "\uffff").localeCompare(b.ownerName ?? "\uffff"),
              )
            : inColumn;
          const item = (d: ListDeal, i: number) => (
            <Fragment key={d.id}>
              {byRep && (i === 0 || ordered[i - 1]!.ownerName !== d.ownerName) ? (
                <h4 className="group">
                  {d.ownerName ?? "Unassigned"}
                  <span className="count">
                    {ordered.filter((x) => x.ownerName === d.ownerName).length}
                  </span>
                </h4>
              ) : null}
              <Card d={d} column={col.key} />
            </Fragment>
          );
          return (
            <section className="column" key={col.key}>
              <header>
                <h3 title={col.hint}>
                  {col.label}
                  <span className="count">{inColumn.length}</span>
                </h3>
                {inColumn.length ? (
                  <p className="figures">
                    {total ? shortMoney(total) : "no amounts"}
                    {days !== null ? ` · median ${Math.round(days)}d here` : ""}
                  </p>
                ) : null}
              </header>
              {inColumn.length === 0 ? <p className="empty">No deals</p> : null}
              {ordered.slice(0, BOARD_FOLD).map(item)}
              {ordered.length > BOARD_FOLD ? (
                <details className="more-cards">
                  <summary>Show {ordered.length - BOARD_FOLD} more</summary>
                  {ordered.slice(BOARD_FOLD).map((d, i) => item(d, i + BOARD_FOLD))}
                </details>
              ) : null}
            </section>
          );
        })}
      </div>
    </>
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
