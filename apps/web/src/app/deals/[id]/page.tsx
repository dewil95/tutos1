import { TypeSelect } from "./TypeSelect";
import { DealTabs } from "./DealTabs";
import type { FunderReply } from "@mca/ai";
import type { PositionLine } from "@mca/connectors";
import { asList, getPrisma, type DocumentType } from "@mca/db";
import type { BankMetrics } from "@mca/domain";
import { notFound } from "next/navigation";
import { dealApplication, missingInputs } from "@/server/ascendApplication";
import { requireUser } from "@/server/auth";
import { defaultPackage } from "@/server/documents";
import { SizedFileInput } from "@/app/SizedFileInput";
import { emailDryRun } from "@/server/env";
import { otherDealsOfBusiness } from "@/server/merchants";
import { fundedProgress, fundedTerms, savedFunding } from "@/server/fundedProgress";
import { FundedPanel } from "./FundedPanel";
import {
  blocksSend,
  earlierAnswers,
  earlierRounds,
  roundLinks,
  ROUND_OVER,
  type RoundFile,
} from "@/server/bringBack";
import { duplicateStatements, JOINABLE_STAGES } from "@/server/dealMerge";
import { quietDays } from "@/server/quiet";
import {
  ago,
  declineLine,
  declineSummary,
  isExpiredOffer,
  isSettledNo,
  lenderAddresses,
  lenderGroup,
  offerDoubt,
} from "@/server/lenderBoard";
import { columnOf } from "@/server/dealList";
import type { OfferOption } from "@mca/ai";
import { newSince, UPDATABLE, UPDATE_BY_DEFAULT } from "@/server/submissionUpdates";
import { nextStep } from "@/server/nextStep";
import { latestOffer, latestReply, loggedActivityIds, repliesFor } from "@/server/replies";
import { formatOfferTerms, portalLinkFrom } from "@/server/telegram";
import { offerExpiresAt } from "@/server/offerExpiry";
import { positionsToText } from "@/server/submissions";
import { pendingUploadSignature, reviewSnapshot } from "@/server/webApplication";
import {
  dealProfile,
  insightLine,
  lenderHistory,
  lenderInsights,
  lenderRows,
  matchBasis,
} from "@/server/lenders";
import { SubmitButton } from "@/app/SubmitButton";
import { LenderItem } from "./LenderItem";
import { SelectTopLenders } from "./SelectTopLenders";
import { MerchantPanel } from "./MerchantPanel";
import { DealHeader } from "./DealHeader";
import { BankScrubPanel } from "./BankScrubPanel";
import { RiskReportPanel } from "./RiskReportPanel";
import { ContractRequestForm } from "./ContractRequestForm";
import { WhatsAppPanel } from "./WhatsAppPanel";
import { AscendApplicationPanel } from "./AscendApplicationPanel";
import {
  analyseDealStatements,
  assignRep,
  clearDefault,
  bringBack,
  closeDeal,
  saveFunding,
  keepOffer,
  markDefault,
  mergeIntoDeal,
  confirmClawback,
  relabelDocument,
  reopenDeal,
  retryReply,
  retrySubmission,
  sendUpdate,
  sendToLenders,
  uploadFiles,
} from "./actions";

export const dynamic = "force-dynamic";
// Server actions on this page run queued jobs right after the click.
export const maxDuration = 60;

const DOC_TYPES: DocumentType[] = [
  "APPLICATION",
  "BANK_STATEMENT",
  "MTD_STATEMENT",
  "VOIDED_CHECK",
  "DRIVERS_LICENSE",
  "TAX_RETURN",
  "CONTRACT",
  "OTHER",
];

const label = (s: string) => s.replace(/_/g, " ").toLowerCase();
/** A lender's status as a label: "Stips requested". */
const statusLabel = (s: string) => label(s).replace(/^./, (c) => c.toUpperCase());
const day = (d: Date) =>
  d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "2-digit",
    timeZone: "UTC",
  });
const money = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : `$${Math.round(n).toLocaleString("en-US")}`;
const kb = (n: number) =>
  n > 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

export default async function DealPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const user = await requireUser();
  const { id } = await params;
  const flash = await searchParams;
  const prisma = getPrisma();

  const deal = await prisma.deal.findFirst({
    where: { id, tenantId: user.tenantId },
    include: {
      merchant: { include: { owners: { orderBy: { createdAt: "asc" } } } },
      owner: { select: { name: true } },
    },
  });
  if (!deal) notFound();

  const [tenant, allDocuments, submissions, funders, activities, analysis, mailbox] =
    await Promise.all([
      prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } }),
      prisma.document.findMany({
        where: { dealId: id },
        orderBy: [{ type: "asc" }, { createdAt: "desc" }],
      }),
      prisma.submission.findMany({
        where: { deal: { merchantId: deal.merchantId } },
        include: { funder: { select: { name: true } }, deal: { select: { stage: true } } },
        orderBy: { createdAt: "asc" },
      }),
      prisma.funder.findMany({
        where: { tenantId: user.tenantId, isActive: true },
        include: { programs: { where: { isActive: true } } },
        orderBy: { name: "asc" },
      }),
      prisma.activity.findMany({
        where: { dealId: id },
        orderBy: { occurredAt: "desc" },
        take: 60,
      }),
      prisma.bankAnalysis.findFirst({ where: { dealId: id }, orderBy: { createdAt: "desc" } }),
      prisma.mailboxConnection.findFirst({ where: { tenantId: user.tenantId, purpose: "send" } }),
    ]);
  const whatsapp = await prisma.whatsAppConversation.findUnique({
    where: { dealId: id },
    include: { messages: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 300 } },
  });
  const signature = await prisma.applicationSignature.findFirst({
    where: { dealId: id },
    orderBy: { signedAt: "desc" },
  });
  // Ascend application: the merchant's own form (team only) and the signed Ascend copy.
  const newestFirst = <T extends { createdAt: Date }>(a: T, b: T) =>
    b.createdAt.getTime() - a.createdAt.getTime();
  const sourceApp =
    allDocuments.filter((d) => d.internalOnly && d.type === "APPLICATION").sort(newestFirst)[0] ??
    allDocuments.find(
      (d) => d.id === (deal.applicationData as { documentId?: string } | null)?.documentId,
    ) ??
    null;
  const signedApp =
    allDocuments.filter((d) => !d.internalOnly && d.type === "APPLICATION").sort(newestFirst)[0] ??
    null;
  // Signed for real: a signature recorded in the CRM, or a signed copy the team uploaded. The
  // unsigned Ascend application the CRM files after the reading ("generated") is not signed.
  const signedCopy =
    signedApp && (signature || signedApp.uploadedVia !== "generated") ? signedApp : null;
  const application = (await dealApplication(prisma, user.tenantId, id))!;
  const jobs = await prisma.job.findMany({
    where: {
      dedupeKey: {
        in: [
          ...submissions.map((s) => `send:${s.id}`),
          ...(sourceApp ? [`appread:${sourceApp.id}`] : []),
          ...allDocuments
            .filter((d) => d.type === "BANK_STATEMENT" && !d.extractedAt)
            .map((d) => `extract:${d.id}`),
          `scrub:${id}`,
          `risk:${id}`,
        ],
      },
    },
    select: { dedupeKey: true, status: true, lastError: true, runAt: true },
  });

  // Team-only files (Risk Report) are listed separately and can never be packaged.
  const documents = allDocuments.filter((d) => !d.internalOnly);
  const riskPdf = allDocuments.find(
    (d) =>
      d.internalOnly &&
      d.id === (deal.riskReport as { pdfDocumentId?: string } | null)?.pdfDocumentId,
  );
  const merchantName = deal.merchant.dba ?? deal.merchant.legalName;
  const appData = deal.applicationData as {
    documentId?: string;
    notAnApplication?: boolean;
  } | null;
  const readJob = sourceApp ? jobs.find((j) => j.dedupeKey === `appread:${sourceApp.id}`) : null;
  const reading = !sourceApp
    ? null
    : readJob?.status === "QUEUED" || readJob?.status === "RUNNING"
      ? { state: "reading" as const }
      : readJob?.status === "FAILED"
        ? { state: "failed" as const, error: readJob.lastError ?? "" }
        : appData?.documentId === sourceApp.id
          ? { state: appData.notAnApplication ? ("not_application" as const) : ("done" as const) }
          : null;
  // Signing right here on the deal page (the merchant is with the team): what they sign.
  const signSnap =
    signedCopy || reading?.state === "reading"
      ? null
      : await reviewSnapshot(prisma, { tenantId: user.tenantId, dealId: id, lang: "en" });
  const signHere = signSnap
    ? {
        fingerprint: signSnap.fingerprint,
        authorization: signSnap.consent.authorization,
        agreement: signSnap.consent.agreement,
        ownerName:
          `${signSnap.app.draft.owners[0]?.firstName ?? ""} ${signSnap.app.draft.owners[0]?.lastName ?? ""}`.trim(),
      }
    : null;
  const signedAtUpload = signedCopy ? null : await pendingUploadSignature(prisma, id);
  // The unsigned "generated" application is never pre-ticked for lenders.
  // The same statement twice (same account and period): only the first is pre-ticked.
  const repeats = duplicateStatements(documents);
  const packable = documents.filter((d) => !repeats.has(d.id));
  const preselected = new Set(
    defaultPackage(signedCopy ? packable : packable.filter((d) => d.uploadedVia !== "generated")),
  );
  // A lender gets a business once per round: blocked by this deal and by other deals of the
  // business still being shopped; rounds that are over show as what the lender said before.
  const roundFiles: RoundFile[] = submissions.map((s) => ({
    dealId: s.dealId,
    dealStage: s.deal.stage,
    funderId: s.funderId,
    funderName: s.funder.name,
    status: s.status,
    sentAt: s.sentAt,
    lastFunderMessageAt: s.lastFunderMessageAt,
    declineReason: s.declineReason,
    rawStatusLog: s.rawStatusLog,
  }));
  const submittedFunderIds = new Set(
    roundFiles.filter((f) => blocksSend(f, id)).map((f) => f.funderId),
  );
  const thisDealSubs = submissions.filter((s) => s.dealId === id);
  const rounds = earlierRounds(roundFiles, id);
  const earlierIds = rounds.length
    ? roundFiles
        .filter((f) => f.dealId !== id && !blocksSend(f, id))
        .flatMap((f) => loggedActivityIds(f.rawStatusLog))
    : [];
  const before = earlierAnswers(
    roundFiles,
    earlierIds.length
      ? await prisma.activity.findMany({
          where: { id: { in: earlierIds }, tenantId: user.tenantId },
          select: { id: true, occurredAt: true, aiSummary: true },
        })
      : [],
    id,
  );
  const links = await roundLinks(prisma, id);
  // A busy deal has more than 60 activities: the replies the status log points at are loaded
  // by id, so an approval from three weeks ago still shows its terms.
  const loggedIds = thisDealSubs.flatMap((s) => loggedActivityIds(s.rawStatusLog));
  const missingReplies = loggedIds.filter((aid) => !activities.some((a) => a.id === aid));
  const replies = missingReplies.length
    ? [
        ...activities,
        ...(await prisma.activity.findMany({ where: { id: { in: missingReplies } } })),
      ]
    : activities;
  const positions = (deal.submissionPositions ?? []) as unknown as PositionLine[];
  // A funded deal: the terms it is paid back on, typed or worked out from the lender's emails.
  const isFunded = deal.stage === "FUNDED" || deal.stage === "RENEWAL_ELIGIBLE";
  const approvedSubs = thisDealSubs.filter((s) => s.status === "APPROVED");
  const canMarkFunded =
    approvedSubs.length > 0 &&
    ["OFFERS_RECEIVED", "OFFER_ACCEPTED", "STIPS", "CONTRACT_OUT"].includes(deal.stage);
  const funding = fundedTerms(
    savedFunding(deal),
    {
      amount: deal.soldAmount ? Number(deal.soldAmount) : null,
      factor: deal.soldFactor ? Number(deal.soldFactor) : null,
      termDays: deal.soldTermDays,
    },
    isFunded ? deal.stageChangedAt : new Date(),
    approvedSubs.map((s) => ({ ...s, funderName: s.funder.name })),
    replies,
  );

  const metrics = analysis?.metrics as unknown as BankMetrics | undefined;
  // A statement the AI could not read is reported as such, never left "reading" forever.
  const failedJob = (key: string) =>
    jobs.find((j) => j.dedupeKey === key && j.status === "FAILED") ?? null;
  const unreadStatements = documents.filter((d) => d.type === "BANK_STATEMENT" && !d.extractedAt);
  const unreadable = unreadStatements
    .filter((d) => failedJob(`extract:${d.id}`))
    .map((d) => d.fileName);
  const pendingStatements = unreadStatements.length - unreadable.length;
  const scrubError = failedJob(`scrub:${id}`)?.lastError ?? null;
  const riskError = failedJob(`risk:${id}`)?.lastError ?? null;
  const activePositions = await prisma.position.count({ where: { dealId: id, isActive: true } });
  // What the deal is matched on: also shown to the rep above the lender list.
  const profile = dealProfile({
    paperGrade: deal.paperGrade,
    avgMonthlyTrueRevenue: metrics?.avgMonthlyTrueRevenue ?? null,
    startDate: deal.merchant.startDate,
    // Typed positions or advances the bank scrub saw still debiting, whichever is more.
    existingPositions: Math.max(positions.length, activePositions),
    requestedAmount: deal.requestedAmount ? Number(deal.requestedAmount) : null,
    state: deal.merchant.state,
    naics: deal.merchant.naics,
    industry: deal.merchant.industry,
    scrub: analysis?.scrub,
    metrics: analysis?.metrics,
  });
  const history = await lenderHistory(prisma, user.tenantId, profile.facts, id);
  const insights = await lenderInsights(prisma, user.tenantId);
  const basis = matchBasis(profile);
  const rows = lenderRows({
    funders,
    tenant,
    history,
    alreadySubmitted: submittedFunderIds,
    before,
    profile,
  });

  const missing = missingInputs(application.draft, application.pii);
  // Sending is one click: the top 5 recommended lenders come ticked; lenders outside appetite
  // or already sent sit under a fold instead of pushing the Send button off the screen.
  const shown = rows.filter((r) => !r.already && !r.problem && r.eligible);
  const rest = rows.filter((r) => !shown.includes(r));
  const recommended = new Set(shown.slice(0, 5).map((r) => r.funder.id));

  const logOf = (submissionId: string) =>
    thisDealSubs.find((s) => s.id === submissionId)?.rawStatusLog ?? [];
  /** What the lender said last. */
  const replyFor = (submissionId: string) => latestReply(logOf(submissionId), replies);
  /** The reply that carries the terms, even when a later email was only an acknowledgement. */
  const offerFor = (submissionId: string) => latestOffer(logOf(submissionId), replies);
  // Replies received but not read yet (quota, a failure): shown as such, never as "no reply".
  const parseJobs = await prisma.job.findMany({
    where: {
      tenantId: user.tenantId,
      type: "PARSE_REPLY",
      status: { in: ["FAILED", "QUEUED", "RUNNING"] },
    },
    select: { id: true, status: true, lastError: true, payload: true },
  });
  const stuckReplies = (submissionId: string) =>
    parseJobs.filter(
      (j) => (j.payload as { submissionId?: string } | null)?.submissionId === submissionId,
    );

  // Other deals of the same business (same record, or another record with the same EIN).
  const otherDeals = await otherDealsOfBusiness(prisma, deal);
  const openOthers = otherDeals.filter((d) => !["DEAD", "DECLINED"].includes(d.stage));

  // Lenders that already have this deal, and the files that arrived since it last went out.
  const updatable = thisDealSubs.filter((s) => UPDATABLE.includes(s.status));
  const lastSentAt = updatable.reduce<Date | null>(
    (m, s) => (s.sentAt && (!m || s.sentAt > m) ? s.sentAt : m),
    null,
  );
  const lastUpdateAt = activities.find(
    (a) => a.direction === "OUTBOUND" && a.subject?.includes("Re: New Deal Submission"),
  )?.occurredAt;
  const newFiles = newSince(
    documents,
    lastUpdateAt && lastSentAt && lastUpdateAt > lastSentAt ? lastUpdateAt : lastSentAt,
  );

  // Teammates who can own a deal, for the rep picker in the header.
  const team = await prisma.user.findMany({
    where: { tenantId: user.tenantId, isActive: true },
    select: { id: true, name: true, email: true },
    orderBy: { name: "asc" },
  });
  // Two teammates with the same name are told apart by their email.
  const reps = team.map((u) => ({
    id: u.id,
    name: team.some((o) => o.id !== u.id && o.name === u.name) ? `${u.name} (${u.email})` : u.name,
  }));

  // The one line at the top: what is going on and the single thing to do about it.
  const next = nextStep({
    quietDays: quietDays({
      stage: deal.stage,
      stageChangedAt: deal.stageChangedAt,
      lastActivityAt: activities[0]?.occurredAt ?? null,
      lastSentAt: thisDealSubs.reduce<Date | null>(
        (m, s) => (s.sentAt && (!m || s.sentAt > m) ? s.sentAt : m),
        null,
      ),
      defaulted: !!deal.merchant.defaultedAt,
    }),
    stage: deal.stage,
    reading: reading?.state ?? null,
    missing: missing.map((m) => m.label),
    signed: !!signedCopy,
    signatureFromUploadPending: !!signedAtUpload,
    statements: documents.filter((d) => d.type === "BANK_STATEMENT").length,
    pendingStatements,
    scrubbed: !!analysis,
    contractsRequested: deal.soldAmount !== null,
    submissions: thisDealSubs.map((s) => {
      const reply = replyFor(s.id);
      // A lender may give several options: the largest one stands for it.
      const offer = (offerFor(s.id)?.r.offers ?? []).reduce<OfferOption | undefined>(
        (a, b) => (!a || b.advanceAmount > a.advanceAmount ? b : a),
        undefined,
      );
      return {
        funder: s.funder.name,
        status: s.status,
        latest: reply?.r.summary ?? null,
        offer: offer ? { amount: offer.advanceAmount, factor: offer.factorRate } : null,
      };
    }),
  });

  // The lender list as a scoreboard: offers first, then what is open; declines folded below.
  const ordered = [...thisDealSubs].sort((a, b) => lenderGroup(a.status) - lenderGroup(b.status));
  const openSubs = ordered.filter((s) => !isSettledNo(s.status));
  const declinedSubs = ordered.filter((s) => isSettledNo(s.status) && !isExpiredOffer(s.status));
  const expiredSubs = ordered.filter((s) => isExpiredOffer(s.status));
  const declinedFor = declineSummary(declinedSubs.map((s) => s.declineReason));
  const offerSubs = openSubs.filter((s) => s.status === "APPROVED");
  const stipFiles = allDocuments
    .filter((d) => d.type === "VOIDED_CHECK" || d.type === "DRIVERS_LICENSE")
    .map((d) => ({ id: d.id, fileName: d.fileName }));
  /** An offer as a card: the terms, what to check, and the one action. */
  const offerCard = (s: (typeof thisDealSubs)[number]) => {
    const offer = offerFor(s.id);
    const reply = replyFor(s.id);
    const [first, ...others] = offer?.r.offers ?? [];
    const doubt = offer ? offerDoubt(offer.r, [merchantName, deal.merchant.legalName]) : null;
    const stips = (reply?.r.stips ?? []).filter(Boolean);
    const terms = (o: NonNullable<typeof first>) =>
      [
        o.factorRate,
        o.termDays ? `${o.termDays}d` : o.numberOfPayments ? `${o.numberOfPayments} pmts` : null,
        o.paymentAmount
          ? `${money(o.paymentAmount)} ${o.paymentFrequency?.toLowerCase() ?? ""}`.trim()
          : null,
        o.commissionPoints != null ? `${o.commissionPoints} pts` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    return (
      <article className="offer-card" key={s.id}>
        <header>
          <strong>{s.funder.name}</strong>
          {offer ? (
            <span className="small faint" title={offer.a.occurredAt.toLocaleString("en-US")}>
              {ago(offer.a.occurredAt)}
            </span>
          ) : null}
        </header>
        {first ? (
          <>
            <div className="amount">{money(first.advanceAmount)}</div>
            <div className="terms">{terms(first)}</div>
            {others.length ? (
              <details className="more">
                <summary className="small muted">
                  {others.length} more option{others.length === 1 ? "" : "s"}
                </summary>
                <ul className="small">
                  {others.map((o, i) => (
                    <li key={i}>
                      <b>{money(o.advanceAmount)}</b> {terms(o)}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        ) : (
          <div className="terms">
            {reply?.r.offerInImage
              ? "Approved: the terms are in the lender's portal."
              : "Approved: no terms were read from the reply."}
          </div>
        )}
        {stips.length ? (
          <details className="more">
            <summary className="small muted">
              {stips.length} stip{stips.length === 1 ? "" : "s"} asked for
            </summary>
            <ul className="small">
              {stips.map((x, i) => (
                <li key={i}>{x}</li>
              ))}
            </ul>
          </details>
        ) : null}
        <p className={`small check ${doubt ? "doubt" : ""}`}>
          {doubt ? <span className="st warn">{doubt}</span> : "Read by AI"}
          {" · "}
          <a href="#timeline">check against the email</a>
        </p>
        {s.gmailThreadId ? (
          <ContractRequestForm
            dealId={id}
            submissionId={s.id}
            merchantEmail={deal.merchant.email ?? deal.merchant.owners[0]?.email ?? null}
            offer={first ?? null}
            stipFiles={stipFiles}
          />
        ) : null}
      </article>
    );
  };
  const lenderRow = (s: (typeof thisDealSubs)[number]) => {
    const job = jobs.find((j) => j.dedupeKey === `send:${s.id}`);
    const reply = replyFor(s.id);
    const offer = offerFor(s.id);
    const no = isSettledNo(s.status);
    const why = declineLine(s.declineReason, reply?.r.summary ?? null);
    const sentTo = lenderAddresses(
      asList(s.toAddresses),
      asList(s.ccAddresses),
      asList(tenant.teamCc),
    );
    return (
      <tr key={s.id}>
        <td>{s.funder.name}</td>
        <td>
          <span className={`pill ${s.status.toLowerCase()}`}>{statusLabel(s.status)}</span>
          {s.status === "DRAFT" && job?.status === "FAILED" ? (
            <form action={retrySubmission.bind(null, id)} className="inline">
              <input type="hidden" name="submissionId" value={s.id} />
              <span className="error small">send failed: {job.lastError?.slice(0, 120)}</span>{" "}
              <button type="submit">Retry</button>
            </form>
          ) : s.status === "DRAFT" ? (
            <span className="small muted"> sending…</span>
          ) : null}
        </td>
        <td className="small reply">
          {stuckReplies(s.id).map((j) => (
            <div key={j.id} className="warn">
              Reply received ·{" "}
              {j.status === "FAILED"
                ? `the AI could not read it${j.lastError ? ` (${j.lastError.slice(0, 120)})` : ""}`
                : j.lastError
                  ? `waiting: ${j.lastError.slice(0, 140)}`
                  : "being read"}
              {j.status === "FAILED" ? (
                <form action={retryReply.bind(null, id)} className="inline">
                  <input type="hidden" name="jobId" value={j.id} />{" "}
                  <button type="submit">Retry</button>
                </form>
              ) : null}
            </div>
          ))}
          {isExpiredOffer(s.status) ? (
            <div>
              {offer ? (
                <>
                  Offered {day(offer.a.occurredAt)}, ran out{" "}
                  {day(offerExpiresAt(offer.a.occurredAt, offer.a.body).at)}
                  {offer.r.offers.map((o, i) => (
                    <div key={i} className="num">
                      {formatOfferTerms(o)}
                    </div>
                  ))}
                </>
              ) : (
                "The offer ran out; its terms were not read (see the email in the timeline)."
              )}
              <form action={keepOffer.bind(null, id)} className="inline">
                <input type="hidden" name="submissionId" value={s.id} />
                <button
                  type="submit"
                  title="The lender confirmed the offer still stands: live again for 30 days"
                >
                  Still valid
                </button>
              </form>
            </div>
          ) : no ? (
            <div className={why.read ? undefined : "faint"}>
              {why.text}
              {why.read ? null : (
                <>
                  {" · "}
                  <a href="#timeline">see the email in the timeline</a>
                </>
              )}
            </div>
          ) : null}
          {reply ? (
            <>
              {no ? null : <div>{reply.r.summary}</div>}
              {reply.r.offerInImage && !no ? (
                <div className="warn">
                  Offer received: the terms are in the lender&apos;s portal.{" "}
                  {portalLinkFrom(reply.a.body) ? (
                    <a href={portalLinkFrom(reply.a.body)!} target="_blank" rel="noreferrer">
                      Open the portal
                    </a>
                  ) : (
                    "No link in the email: open the email."
                  )}
                </div>
              ) : null}
              {reply.r.forwardedToAlternateFunder ? (
                <div className="muted">
                  Forwarded to {reply.r.forwardedToAlternateFunder} for pricing.
                </div>
              ) : null}
              {reply.r.intent === "FUNDED" && reply.r.funded.requiresConfirmationReply ? (
                <form action={confirmClawback.bind(null, id)} className="inline">
                  <input type="hidden" name="submissionId" value={s.id} />
                  <input type="hidden" name="activityId" value={reply.a.id} />
                  <button type="submit">Reply: confirm clawback policy</button>
                </form>
              ) : null}
            </>
          ) : no ? null : (
            <span className="faint">No reply yet</span>
          )}
          {(() => {
            const thread = repliesFor(s.rawStatusLog, replies);
            return thread.length > 1 ? (
              <details className="thread">
                <summary className="small muted">Thread ({thread.length} replies)</summary>
                <ul className="timeline small">
                  {thread.map(({ a, r }) => (
                    <li key={a.id} className="inbound">
                      <span className="muted">
                        {a.occurredAt.toLocaleString("en-US")} ·{" "}
                        {r.intent.replace(/_/g, " ").toLowerCase()}
                      </span>
                      <div>{r.summary}</div>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null;
          })()}
          <details className="sent-to">
            <summary className="small faint">Sent to</summary>
            <div className="addr">
              <div>To: {sentTo.to.join(", ")}</div>
              {sentTo.cc.length ? <div className="muted">CC: {sentTo.cc.join(", ")}</div> : null}
            </div>
          </details>
        </td>
        <td className="when" title={s.sentAt ? s.sentAt.toLocaleString("en-US") : undefined}>
          {s.sentAt ? ago(s.sentAt) : "—"}
        </td>
      </tr>
    );
  };

  return (
    <>
      <DealHeader
        name={merchantName}
        legalName={deal.merchant.legalName}
        stage={deal.stage}
        column={columnOf({
          stage: deal.stage,
          signed: !!signedCopy,
          sent: thisDealSubs.length > 0,
        })}
        grade={deal.paperGrade}
        requested={deal.requestedAmount ? Number(deal.requestedAmount) : null}
        state={deal.merchant.state}
        ownerName={deal.owner?.name ?? null}
        ownerId={deal.ownerId}
        reps={reps}
        assign={assignRep.bind(null, id)}
        source={deal.source}
        driveFolderId={deal.driveFolderId}
        lostReason={deal.lostReason}
        inDefault={
          deal.merchant.defaultedAt
            ? {
                since: deal.merchant.defaultedAt.toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric",
                  year: "numeric",
                  timeZone: "America/New_York",
                }),
                note: deal.merchant.defaultNote,
              }
            : null
        }
        markDefault={markDefault.bind(null, id)}
        clearDefault={clearDefault.bind(null, id)}
        close={closeDeal.bind(null, id)}
        reopen={reopenDeal.bind(null, id)}
        funded={isFunded}
        round={{
          number: rounds.length + 1,
          previousId: links.previous ?? rounds[0]?.dealId ?? null,
          nextId: links.next,
        }}
        bringBack={
          thisDealSubs.some((s) => s.status !== "DRAFT" && s.status !== "WITHDRAWN") &&
          !links.next &&
          !otherDeals.some((d) => d.merchantId === deal.merchantId && !ROUND_OVER.includes(d.stage))
            ? bringBack.bind(null, id)
            : null
        }
      />

      {next ? (
        <section className={`next-step ${next.tone}`} aria-label="Next step">
          <p>
            <strong>{next.title}</strong>
            {next.detail ? <> {next.detail}</> : null}
          </p>
          {next.action ? (
            <a className="button primary" href={next.action.href}>
              {next.action.label}
            </a>
          ) : null}
        </section>
      ) : null}
      {isFunded || canMarkFunded ? (
        <FundedPanel
          funded={isFunded}
          terms={funding}
          progress={isFunded ? fundedProgress(funding) : null}
          lenders={approvedSubs.map((s) => s.funder.name)}
          renewalId={isFunded ? links.next : null}
          save={saveFunding.bind(null, id)}
        />
      ) : null}
      {flash.funded ? <p className="notice ok">Funded terms saved.</p> : null}
      {flash.error ? <p className="notice error">{flash.error}</p> : null}
      {flash.queued ? (
        <p className="notice ok">
          {flash.queued} lender email(s) queued — one separate email per lender.
          {emailDryRun() ? " Dry-run mode: emails are written to the timeline, not sent." : ""}
        </p>
      ) : null}
      {flash.skipped ? <p className="notice warn">Skipped: {flash.skipped}</p> : null}
      {flash.updated ? (
        <p className="notice ok">
          Updated files queued for {flash.updated} lender(s) — a reply on each lender&apos;s own
          thread.
        </p>
      ) : null}
      {flash.uploaded ? (
        <p className="notice ok">{flash.uploaded} file(s) saved to Google Drive.</p>
      ) : null}
      {flash.repeated ? (
        <p className="notice warn">Already on this deal, not added again: {flash.repeated}</p>
      ) : null}
      {flash.joined ? (
        <p className="notice ok">
          This business already had this deal open, so the new application and files were added here
          instead of starting a second deal.
          {updatable.length
            ? " It was already sent to lenders: use “Send updated files to these lenders” below."
            : ""}
        </p>
      ) : null}
      {flash.analysing ? (
        <p className="notice ok">Bank scrub started. Refresh in a minute.</p>
      ) : null}
      {flash.sent ? (
        <p className="notice ok">
          {flash.sent}
          {emailDryRun() ? " (dry run: written to the timeline)" : ""}.
        </p>
      ) : null}
      {flash.wa ? <p className="notice ok">{flash.wa}</p> : null}
      {flash.back ? (
        <p className="notice ok">
          Brought back as a new deal: the application and statements are here, and every lender can
          be sent again. Add the new statements under Files, then send. What each lender said last
          time is next to its name.
        </p>
      ) : null}
      {flash.reading ? <p className="notice ok">Reading the application…</p> : null}
      {flash.saved ? <p className="notice ok">Application details saved.</p> : null}
      {flash.again ? (
        <p className="notice warn">
          This application was already uploaded: this is its deal (no duplicate was created).
        </p>
      ) : null}
      {flash.signed ? (
        <p className="notice ok">Signed application saved. It is ticked for lenders below.</p>
      ) : null}
      {flash.risk ? (
        <p className="notice ok">Risk report is being regenerated. Refresh in a minute.</p>
      ) : null}
      {allDocuments.some((d) => d.watermarked) ? (
        <p className="notice error">
          Watermarked file(s), not the bank&apos;s original — kept off the lender package:{" "}
          {allDocuments
            .filter((d) => d.watermarked)
            .map((d) => d.fileName)
            .join(", ")}
          . Ask the merchant for the original PDF from their bank.
        </p>
      ) : null}
      {!mailbox ? (
        <p className="notice warn">
          Gmail/Drive not connected yet — an admin can connect the team mailbox in{" "}
          <a href="/settings">Settings</a>.
        </p>
      ) : null}

      <div className="deal-layout">
        <div className="deal-main">
          <DealTabs
            dealId={id}
            tabs={[
              { key: "overview", label: "Overview", attention: openOthers.length > 0 },
              { key: "application", label: "Application", attention: !signedCopy },
              { key: "lenders", label: "Lenders", count: thisDealSubs.length },
              { key: "files", label: "Files", count: allDocuments.length },
              { key: "scrub", label: "Bank scrub" },
              { key: "timeline", label: "Timeline", count: activities.length },
            ]}
          >
            <div data-tab="overview">
              {otherDeals.length ? (
                <section className="panel other-deals">
                  <h2>
                    This business has {otherDeals.length} other deal
                    {otherDeals.length === 1 ? "" : "s"}
                    {openOthers.length ? ` (${openOthers.length} open)` : ""}
                  </h2>
                  <ul className="small">
                    {otherDeals.map((d) => (
                      <li key={d.id} className="row">
                        <a href={`/deals/${d.id}`}>{d.merchant.dba ?? d.merchant.legalName}</a>
                        <span className="muted">
                          · {d.stage.replace(/_/g, " ").toLowerCase()} · started{" "}
                          {d.createdAt.toLocaleDateString("en-US")}
                          {d.requestedAmount ? ` · ${money(Number(d.requestedAmount))}` : ""}
                        </span>
                        {!["DEAD", "DECLINED", "FUNDED"].includes(d.stage) ? (
                          <form action={closeDeal.bind(null, d.id)} className="inline">
                            <input type="hidden" name="reason" value="duplicate" />
                            <input type="hidden" name="note" value={`Duplicate of deal ${id}`} />
                            <button type="submit">Close that one as a duplicate</button>
                          </form>
                        ) : null}
                        {JOINABLE_STAGES.includes(d.stage) && thisDealSubs.length === 0 ? (
                          <form action={mergeIntoDeal.bind(null, id)} className="inline">
                            <input type="hidden" name="targetId" value={d.id} />
                            <button
                              type="submit"
                              title="Moves this deal's files and emails to that deal and closes this one"
                            >
                              Move this deal&apos;s files there
                            </button>
                          </form>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  <p className="small muted">
                    Same business by EIN or by record. A lender is sent a business once per round:
                    again only after the earlier deal is closed or funded.
                  </p>
                </section>
              ) : null}

              <MerchantPanel deal={deal} merchant={deal.merchant} owners={deal.merchant.owners} />

              {whatsapp ? (
                <WhatsAppPanel
                  dealId={id}
                  conv={whatsapp}
                  messages={whatsapp.messages}
                  source={
                    allDocuments.find(
                      (d) => d.id === (whatsapp.fieldState as { sourceDocId?: string }).sourceDocId,
                    ) ?? null
                  }
                  signature={signature}
                />
              ) : null}
            </div>
            <div data-tab="application">
              <AscendApplicationPanel
                dealId={id}
                draft={application.draft}
                pii={application.pii}
                ownerIds={application.owners.map((o) => o.id)}
                missing={missing}
                source={sourceApp}
                signed={signedCopy}
                reading={reading}
                signLink={
                  flash.signlink
                    ? `${process.env.APP_URL ?? ""}/application/${encodeURIComponent(flash.signlink)}`
                    : null
                }
                signLinkEmailed={flash.emailed ?? null}
                signHere={signHere}
                signedAtUpload={signedAtUpload?.at ?? null}
              />
            </div>
            <div data-tab="lenders">
              <section className="panel" id="lenders">
                <h2>Lender status</h2>
                {thisDealSubs.length === 0 ? (
                  <p className="empty">Not sent to any lender yet.</p>
                ) : null}
                {thisDealSubs.length && asList(tenant.teamCc).length ? (
                  <p className="small faint">
                    Every send also copies the team: {asList(tenant.teamCc).join(", ")}
                  </p>
                ) : null}
                {offerSubs.length ? (
                  <div className="offer-cards">{offerSubs.map(offerCard)}</div>
                ) : null}
                {openSubs.length ? (
                  <div className="tablewrap">
                    <table className="grid lender-board">
                      <thead>
                        <tr>
                          <th>Lender</th>
                          <th>Status</th>
                          <th>Reply</th>
                          <th>Sent</th>
                        </tr>
                      </thead>
                      <tbody>{openSubs.map(lenderRow)}</tbody>
                    </table>
                  </div>
                ) : null}
                {declinedSubs.length ? (
                  <details className="declined-group" open={openSubs.length === 0}>
                    <summary>
                      <span className="st bad">Declined {declinedSubs.length}</span>
                      <span className="small muted">
                        {declinedFor.map((k) => `${k.label} ${k.count}`).join(" · ")}
                      </span>
                    </summary>
                    <div className="tablewrap">
                      <table className="grid lender-board">
                        <tbody>{declinedSubs.map(lenderRow)}</tbody>
                      </table>
                    </div>
                  </details>
                ) : null}
                {expiredSubs.length ? (
                  <details className="declined-group">
                    <summary>
                      <span className="st wait">Expired offers {expiredSubs.length}</span>
                      <span className="small muted">
                        the lender said yes; the offer ran out (its own date, or 30 days)
                      </span>
                    </summary>
                    <div className="tablewrap">
                      <table className="grid lender-board">
                        <tbody>{expiredSubs.map(lenderRow)}</tbody>
                      </table>
                    </div>
                  </details>
                ) : null}
                {updatable.length ? (
                  <details className="send-update" open={newFiles.length > 0}>
                    <summary>
                      Send updated files to these lenders
                      {newFiles.length ? (
                        <span className="tag attention">
                          {newFiles.length} new file{newFiles.length === 1 ? "" : "s"} since the
                          last send
                        </span>
                      ) : null}
                    </summary>
                    <form action={sendUpdate.bind(null, id)} className="cols">
                      <div>
                        <h3>Lenders</h3>
                        <ul className="files">
                          {updatable.map((s) => (
                            <li key={s.id}>
                              <label>
                                <input
                                  type="checkbox"
                                  name="submissionIds"
                                  value={s.id}
                                  defaultChecked={UPDATE_BY_DEFAULT.includes(s.status)}
                                />{" "}
                                {s.funder.name}
                              </label>{" "}
                              <span className={`pill ${s.status.toLowerCase()}`}>
                                {s.status.replace(/_/g, " ").toLowerCase()}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <p className="small muted">
                          Each lender gets its own reply on the thread the deal went out on, to the
                          same To and CC. Lenders that declined are unticked; tick one to ask it to
                          look again.
                        </p>
                      </div>
                      <div>
                        <h3>Files</h3>
                        <ul className="files">
                          {documents.map((d) => (
                            <li key={d.id}>
                              <label>
                                <input
                                  type="checkbox"
                                  name="updateDocumentIds"
                                  value={d.id}
                                  defaultChecked={newFiles.some((n) => n.id === d.id)}
                                />{" "}
                                {d.fileName}
                              </label>{" "}
                              <span className="small muted">
                                {label(d.type)} · added {d.createdAt.toLocaleDateString("en-US")}
                              </span>
                            </li>
                          ))}
                        </ul>
                        <label className="field">
                          <span>Note to the lenders (optional)</span>
                          <textarea
                            name="updateNote"
                            rows={2}
                            placeholder="e.g. November statement and month-to-date attached."
                          />
                        </label>
                        <SubmitButton busy="Sending…">Send the update</SubmitButton>
                      </div>
                    </form>
                  </details>
                ) : null}
              </section>

              <form action={sendToLenders.bind(null, id)} className="panel" id="ship">
                <h2>Ship the file</h2>
                {!signedCopy ? (
                  <p className="notice warn">
                    Ascend application not signed yet. Download it in{" "}
                    <a href="#ascend-application">Ascend application</a>, have the merchant sign it,
                    then upload the signed copy so it goes to lenders.
                  </p>
                ) : null}
                <div className="cols ship-top">
                  <div>
                    <h3>1. Files from Google Drive</h3>
                    {documents.length === 0 ? (
                      <p className="empty">
                        No files yet. Upload below, or have the merchant email them to{" "}
                        {tenant.fromAddress ?? "the funding inbox"} — the inbox check files them
                        here automatically.
                      </p>
                    ) : null}
                    <ul className="files">
                      {documents.map((d) => (
                        <li key={d.id}>
                          <label>
                            <input
                              type="checkbox"
                              name="documentIds"
                              value={d.id}
                              defaultChecked={preselected.has(d.id)}
                            />{" "}
                            {d.fileName}
                          </label>{" "}
                          <span className="small muted">
                            {label(d.type)} · {kb(d.sizeBytes)} · via{" "}
                            {d.uploadedVia.replace("_", " ")}
                          </span>{" "}
                          {repeats.has(d.id) ? (
                            <span className="tag attention" title="Same account and period">
                              Same statement as {repeats.get(d.id)}
                            </span>
                          ) : null}{" "}
                          {d.driveWebViewLink ? (
                            <a
                              className="small"
                              href={d.driveWebViewLink}
                              target="_blank"
                              rel="noreferrer"
                            >
                              open
                            </a>
                          ) : null}
                        </li>
                      ))}
                    </ul>

                    <h3>2. Message to lenders (email body)</h3>
                    {flash.shop ? (
                      <p className="notice ok">
                        Write the balances of the merchant&apos;s current lenders, tick the lenders
                        and send.
                      </p>
                    ) : null}
                    <label className="field">
                      <span>
                        Balances of current lenders, one per line (<code>Lender: $balance</code>,
                        e.g. <code>DLP Funding: $29,081</code>)
                      </span>
                      <textarea
                        name="positions"
                        rows={4}
                        className="mono"
                        defaultValue={positionsToText(positions)}
                      />
                    </label>
                    <label className="field">
                      Note (optional, e.g. industry or why revenue dipped)
                      <textarea name="note" rows={2} defaultValue={deal.submissionNote ?? ""} />
                    </label>
                  </div>
                </div>

                <div className="ship-lenders">
                  <div>
                    <h3>3. Lenders — one separate email each</h3>
                    <p className="small muted">
                      The top 5 recommended are ticked; untick or add as you like. One separate
                      email each: To = the lender&apos;s first address · CC = its other addresses +
                      team ({asList(tenant.teamCc).join(", ") || "none"}) · never BCC
                    </p>
                    <p className="small match-basis">
                      <strong>Matched on:</strong> {basis.known.join(" · ")}.
                      {basis.missing.length ? (
                        <span className="warn">
                          {" "}
                          Not known yet: {basis.missing.join(", ")}
                          {basis.missing.includes("monthly revenue") ||
                          basis.missing.includes("grade")
                            ? " (run the bank scrub for a sharper match)"
                            : ""}
                          .
                        </span>
                      ) : null}
                    </p>
                    {rounds.length ? (
                      <div className="notice earlier-rounds">
                        <strong>Shopped before.</strong> Every lender can be sent again; what each
                        said last time is under its name.
                        <ul className="small">
                          {rounds.map((r) => (
                            <li key={r.dealId}>
                              <a href={`/deals/${r.dealId}?tab=lenders`}>
                                {r.sentAt ? day(r.sentAt) : "Earlier round"}
                              </a>
                              : {r.offers.length} offered
                              {r.offers.length ? ` (${r.offers.join(", ")})` : ""} ·{" "}
                              {r.declined.length} declined · {r.open.length} no decision
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <SelectTopLenders />
                    <ul className="lenders">
                      {shown.map((row) => (
                        <LenderItem
                          key={row.funder.id}
                          row={row}
                          checked={recommended.has(row.funder.id)}
                          insight={insightLine(insights.get(row.funder.id))}
                        />
                      ))}
                    </ul>
                    {rest.length ? (
                      <details className="lenders-rest">
                        <summary className="small muted">
                          Outside appetite or already sent ({rest.length})
                        </summary>
                        <ul className="lenders">
                          {rest.map((row) => (
                            <LenderItem
                              key={row.funder.id}
                              row={row}
                              checked={false}
                              insight={insightLine(insights.get(row.funder.id))}
                            />
                          ))}
                        </ul>
                      </details>
                    ) : null}
                  </div>
                </div>
                <div className="ship-actions">
                  <SubmitButton busy="Sending…">Send to selected lenders</SubmitButton>{" "}
                  <span className="small muted">
                    Subject: &quot;New Deal Submission - {merchantName}&quot;. Packages over 18 MB
                    go as Drive links shared only with that lender.
                  </span>
                </div>
                <p>
                  <button type="submit" formAction={analyseDealStatements.bind(null, id)}>
                    Re-run bank scrub on checked statements
                  </button>{" "}
                  <label className="check small">
                    <input type="checkbox" name="reread" value="yes" /> read the files again (AI)
                  </label>{" "}
                  <span className="small muted">
                    Statements are scrubbed automatically on arrival. Without the tick, the scrub is
                    recomputed from what was already read, at no AI cost.
                  </span>
                </p>
              </form>
            </div>
            <div data-tab="files">
              <section className="panel" id="files">
                <h2>Files</h2>
                {allDocuments.length === 0 ? (
                  <p className="empty">
                    No files yet. Upload below, or have the merchant email them to{" "}
                    {tenant.fromAddress ?? "the funding inbox"}.
                  </p>
                ) : (
                  <div className="tablewrap">
                    <table className="grid files-table">
                      <thead>
                        <tr>
                          <th>File</th>
                          <th>Type</th>
                          <th>Statement</th>
                          <th className="num">Size</th>
                          <th>From</th>
                          <th>Added</th>
                          <th>Notes</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...allDocuments]
                          .sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
                          .map((d) => {
                            const sentTo = thisDealSubs.filter(
                              (sub) =>
                                sub.status !== "DRAFT" &&
                                asList(sub.packageDocumentIds).includes(d.id),
                            ).length;
                            return (
                              <tr key={d.id}>
                                <td className="file-name">
                                  {d.driveWebViewLink ? (
                                    <a href={d.driveWebViewLink} target="_blank" rel="noreferrer">
                                      {d.fileName}
                                    </a>
                                  ) : (
                                    d.fileName
                                  )}
                                </td>
                                <td>
                                  <TypeSelect
                                    action={relabelDocument.bind(null, id)}
                                    documentId={d.id}
                                    type={d.type}
                                    types={DOC_TYPES.map((t) => ({ value: t, label: label(t) }))}
                                  />
                                </td>
                                <td className="small">
                                  {d.periodStart && d.periodEnd ? (
                                    <>
                                      {day(d.periodStart)} – {day(d.periodEnd)}
                                      {d.accountLast4 ? (
                                        <span className="faint"> · ••{d.accountLast4}</span>
                                      ) : null}
                                    </>
                                  ) : (
                                    <span className="faint">—</span>
                                  )}
                                </td>
                                <td className="num small">{kb(d.sizeBytes)}</td>
                                <td className="small">{d.uploadedVia.replace(/_/g, " ")}</td>
                                <td className="small when">{day(d.createdAt)}</td>
                                <td>
                                  <span className="flags">
                                    {sentTo ? (
                                      <span className="tag">
                                        Sent to {sentTo} lender{sentTo === 1 ? "" : "s"}
                                      </span>
                                    ) : null}
                                    {repeats.has(d.id) ? (
                                      <span
                                        className="tag attention"
                                        title="Same account and period"
                                      >
                                        Same statement as {repeats.get(d.id)}
                                      </span>
                                    ) : null}
                                    {d.watermarked ? (
                                      <span
                                        className="tag attention"
                                        title={d.watermarkReason ?? undefined}
                                      >
                                        Watermarked
                                      </span>
                                    ) : null}
                                    {(d.fraudFlags as { scanReader?: unknown } | null)
                                      ?.scanReader ? (
                                      <span
                                        className="tag"
                                        title="A scan or photo: read to text on the server first, then by the AI"
                                      >
                                        Scan, read with OCR
                                      </span>
                                    ) : null}
                                    {d.internalOnly ? (
                                      <span className="tag" title="Never sent to a lender">
                                        Team only
                                      </span>
                                    ) : null}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                )}
                <h3>Add files</h3>
                <form action={uploadFiles.bind(null, id)} className="row">
                  <SizedFileInput
                    name="files"
                    multiple
                    accept=".pdf,.png,.jpg,.jpeg,.heic,.docx,.xlsx,.csv"
                  />
                  <select name="type" defaultValue="">
                    <option value="">Detect from file name</option>
                    {DOC_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {label(t)}
                      </option>
                    ))}
                  </select>
                  <button type="submit">Upload to Drive</button>
                </form>
                <p className="small muted">
                  Up to 24 MB per upload. Larger files: email them to the funding inbox. To send
                  files to lenders, tick them on the Lenders tab.
                </p>
              </section>
            </div>
            <div data-tab="scrub">
              <BankScrubPanel
                dealId={id}
                analysis={analysis}
                pending={pendingStatements}
                unreadable={unreadable}
                error={scrubError}
              />

              <RiskReportPanel
                dealId={id}
                report={deal.riskReport}
                pdfLink={riskPdf?.driveWebViewLink ?? null}
                hasScrub={Boolean(analysis?.scrub)}
                error={riskError}
              />
            </div>
            <div data-tab="timeline">
              <details className="panel" id="timeline" open>
                <summary>
                  <h2>Timeline</h2>
                  <span className="small muted">
                    {activities.length === 0
                      ? "No emails yet."
                      : `${activities.length} email${activities.length === 1 ? "" : "s"} on this deal, newest first.`}
                  </span>
                </summary>
                <ul className="timeline">
                  {activities.map((a) => (
                    <li key={a.id} className={a.direction === "INBOUND" ? "inbound" : ""}>
                      <span className="small muted">
                        {a.occurredAt.toLocaleString("en-US")} · {a.direction.toLowerCase()} ·{" "}
                        {a.fromAddress ?? ""}
                      </span>
                      <div>{a.subject}</div>
                      {a.aiSummary ? (
                        <div className="small">
                          {(a.aiSummary as unknown as FunderReply).summary}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </details>
            </div>
          </DealTabs>
        </div>
        <aside className="deal-rail" aria-label="Deal at a glance">
          <section>
            <h3>Merchant</h3>
            <dl>
              <div>
                <dt>Monthly revenue</dt>
                <dd>
                  {profile.avgMonthlyTrueRevenue !== null
                    ? money(profile.avgMonthlyTrueRevenue)
                    : "not scrubbed"}
                </dd>
              </div>
              <div>
                <dt>Positions</dt>
                <dd>{profile.existingPositions}</dd>
              </div>
              <div>
                <dt>In business</dt>
                <dd>
                  {profile.timeInBusinessMonths === null
                    ? "—"
                    : profile.timeInBusinessMonths >= 24
                      ? `${Math.floor(profile.timeInBusinessMonths / 12)} years`
                      : `${profile.timeInBusinessMonths} months`}
                </dd>
              </div>
              {metrics ? (
                <div>
                  <dt>Average balance</dt>
                  <dd>{money(metrics.avgDailyBalance)}</dd>
                </div>
              ) : null}
              {(profile.weakSpots ?? []).map((w) => (
                <div key={w.kind} className="wide">
                  <dd>
                    <span className="st warn">{w.detail}</span>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
          {thisDealSubs.length ? (
            <section>
              <h3>Lenders</h3>
              <dl>
                <div>
                  <dt>Sent</dt>
                  <dd>{thisDealSubs.length}</dd>
                </div>
                <div>
                  <dt>Offers</dt>
                  <dd>{offerSubs.length}</dd>
                </div>
                {expiredSubs.length ? (
                  <div>
                    <dt>Expired offers</dt>
                    <dd>{expiredSubs.length}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>Declined</dt>
                  <dd>{declinedSubs.length}</dd>
                </div>
                <div>
                  <dt>No reply</dt>
                  <dd>{thisDealSubs.filter((s) => s.status === "SENT").length}</dd>
                </div>
              </dl>
              <a className="small" href="#lenders">
                Lender status
              </a>
            </section>
          ) : null}
          {activities.length ? (
            <section>
              <h3>Recent</h3>
              <ul className="recent">
                {activities.slice(0, 5).map((a) => (
                  <li key={a.id}>
                    <span className="small faint">
                      {ago(a.occurredAt)} · {a.direction === "INBOUND" ? "in" : "out"}
                    </span>
                    <div className="small">
                      {(a.aiSummary as unknown as FunderReply | null)?.summary ?? a.subject}
                    </div>
                  </li>
                ))}
              </ul>
              <a className="small" href="#timeline">
                Full timeline
              </a>
            </section>
          ) : null}
        </aside>
      </div>
    </>
  );
}
