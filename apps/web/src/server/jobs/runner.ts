import {
  claimJobs,
  completeJob,
  deferJob,
  failJob,
  type ClaimedJob,
  type JobType,
  type PrismaClient,
} from "@mca/db";
import { AiQuotaError, AiUnavailableError } from "@mca/ai";
import { handleSendUpdate } from "./sendUpdate";
import { syncModelOverrides } from "../ai";
import { humanizeJobError, isGoogleAccessRevoked, PermanentJobError, quotaRetryAt } from "./errors";
import { handleApplicationRead } from "./applicationRead";
import { handleHistoryImport } from "./historyImport";
import { handleInboxSync } from "./inboxSync";
import { handleParseReply } from "./parseReply";
import { handleSendSubmission } from "./sendSubmission";
import { handleRiskReport } from "./riskReport";
import { handleStatementExtract, queueScrubWhenReady, STATEMENT_TYPES } from "./statementExtract";
import { handleStatementScrub } from "./statementScrub";
import { handleWhatsAppMessage, handleWhatsAppNudges } from "../whatsapp/chat";
import { handleWhatsAppAppRead } from "../whatsapp/read";

export type JobHandler = (prisma: PrismaClient, job: ClaimedJob) => Promise<void>;

const HANDLERS: Partial<Record<JobType, JobHandler>> = {
  SEND_SUBMISSION: handleSendSubmission,
  SEND_UPDATE: handleSendUpdate,
  INBOX_SYNC: handleInboxSync,
  HISTORY_IMPORT: handleHistoryImport,
  PARSE_REPLY: handleParseReply,
  APPLICATION_READ: handleApplicationRead,
  STATEMENT_EXTRACT: handleStatementExtract,
  STATEMENT_SCRUB: handleStatementScrub,
  RISK_REPORT: handleRiskReport,
  // Automated emails were removed: a job still queued from before finishes without sending.
  EMAIL_RULES: async () => undefined,
  WHATSAPP_MESSAGE: handleWhatsAppMessage,
  WHATSAPP_APP_READ: handleWhatsAppAppRead,
  WHATSAPP_NUDGES: handleWhatsAppNudges,
};

/** Jobs that read whole PDFs with the primary model can take up to ~40 s. */
const SLOW: JobType[] = [
  "APPLICATION_READ",
  "STATEMENT_EXTRACT",
  "STATEMENT_SCRUB",
  "RISK_REPORT",
  "WHATSAPP_APP_READ",
  "HISTORY_IMPORT",
];
const SLOW_JOB_MS = 40_000;

/** Never start a slow AI job the request cannot finish; quick jobs (sends, inbox) still run. */
export function typesThatFit(remainingMs: number, types?: JobType[]): JobType[] | undefined {
  if (remainingMs >= SLOW_JOB_MS) return types;
  const all = (types ?? (Object.keys(HANDLERS) as JobType[])).filter((t) => !SLOW.includes(t));
  return all.length ? all : ["__none__" as JobType];
}

export interface RunResult {
  done: string[];
  retried: { id: string; error: string }[];
  failed: { id: string; error: string }[];
}

/**
 * Claims and runs due jobs until `budgetMs` is spent. Called by /api/cron/tick (Cloudflare Cron
 * every 2 minutes) and right after a user action with `ids` so a click is handled immediately.
 * Each job is one unit of work, so a Worker request never runs into its time limit mid-batch.
 */
export async function runDueJobs(
  prisma: PrismaClient,
  opts: { budgetMs: number; ids?: string[]; types?: JobType[]; batch?: number },
): Promise<RunResult> {
  const started = Date.now();
  const result: RunResult = { done: [], retried: [], failed: [] };
  const seen = new Set<string>();
  await syncModelOverrides(prisma).catch(() => undefined);

  while (Date.now() - started < opts.budgetMs) {
    const remaining = opts.budgetMs - (Date.now() - started);
    const jobs = await claimJobs(prisma, {
      limit: opts.batch ?? 3,
      ids: opts.ids,
      types: typesThatFit(remaining, opts.types),
    });
    if (jobs.length === 0) break;
    await Promise.all(jobs.map((job) => runOne(prisma, job, result)));
    // With explicit ids, stop once each was attempted (a retry is due later, not now).
    if (opts.ids) {
      jobs.forEach((j) => seen.add(j.id));
      if (opts.ids.every((id) => seen.has(id))) break;
    }
  }
  return result;
}

async function runOne(prisma: PrismaClient, job: ClaimedJob, result: RunResult): Promise<void> {
  const handler = HANDLERS[job.type];
  try {
    if (!handler) throw new PermanentJobError(`unknown job type ${job.type}`);
    await handler(prisma, job);
    await completeJob(prisma, job.id);
    result.done.push(job.id);
  } catch (err) {
    // A used-up AI quota is waited out (hours, not minutes) without spending an attempt, and
    // without the other jobs of the batch hammering the same quota next tick.
    if (err instanceof AiQuotaError) {
      const until = quotaRetryAt(err);
      const error = humanizeJobError(err, until);
      await deferJob(prisma, job, error, until);
      result.retried.push({ id: job.id, error });
      console.warn(`[job ${job.type} ${job.id}] deferred to ${until.toISOString()}: ${error}`);
      return;
    }
    const error = humanizeJobError(err);
    // Google refused the mailbox: the mailbox carries the message (Settings shows it) and the
    // job stops; the tick keeps re-queueing it, so the first sync after reconnecting succeeds.
    const revoked = isGoogleAccessRevoked(err);
    const mailboxId = (job.payload as { mailboxId?: string } | null)?.mailboxId;
    if (revoked && mailboxId) {
      await prisma.mailboxConnection
        .updateMany({ where: { id: mailboxId }, data: { lastError: error } })
        .catch((e: unknown) => console.error(`[job ${job.id}] marking mailbox: ${String(e)}`));
    }
    // A missing or rejected AI key fails at once: retrying for minutes cannot fix it.
    const permanent =
      err instanceof PermanentJobError || err instanceof AiUnavailableError || revoked;
    const outcome = await failJob(
      prisma,
      permanent ? { ...job, attempts: job.maxAttempts } : job,
      error,
    );
    (outcome === "failed" ? result.failed : result.retried).push({ id: job.id, error });
    console.error(`[job ${job.type} ${job.id}] attempt ${job.attempts}: ${error}`);
    if (outcome === "failed" && job.type === "STATEMENT_EXTRACT") {
      await scrubWithoutFailedStatement(prisma, job).catch((e: unknown) =>
        console.error(`[job ${job.id}] queueing the scrub: ${String(e)}`),
      );
    }
  }
}

/** One unreadable statement must not hold back the scrub of the others on the deal. */
async function scrubWithoutFailedStatement(prisma: PrismaClient, job: ClaimedJob): Promise<void> {
  const { documentId } = job.payload as { documentId?: string };
  const doc = documentId
    ? await prisma.document.findUnique({ where: { id: documentId }, select: { dealId: true } })
    : null;
  if (!doc?.dealId) return;
  const extracted = await prisma.document.count({
    where: { dealId: doc.dealId, type: { in: [...STATEMENT_TYPES] }, extractedAt: { not: null } },
  });
  if (extracted > 0) await queueScrubWhenReady(prisma, job.tenantId, doc.dealId, documentId);
}
