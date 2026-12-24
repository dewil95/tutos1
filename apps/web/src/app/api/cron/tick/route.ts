import { timingSafeEqual } from "node:crypto";
import { appUrl, tickBudgetMs } from "@/server/env";
import { enqueueJob, getPrisma } from "@mca/db";
import { alertJobFailures } from "@/server/jobs/alerts";
import { backfillEinHashes } from "@/server/merchants";
import { markRenewals } from "@/server/fundedProgress";
import { expireOffers } from "@/server/offerExpiry";
import { markQuietDeals } from "@/server/quiet";
import { pushTelegramUpdates } from "@/server/telegram";
import { runDueJobs } from "@/server/jobs/runner";
import { whatsappConfigured } from "@/server/whatsapp/config";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Heartbeat run by the server's timer every 2 minutes (ascend-crm-tick.timer calls it with
 * CRON_SECRET): queues an inbox check per funding mailbox (and the next batch of any history
 * import) and the automation jobs, then works
 * through due jobs for TICK_BUDGET_MS.
 */
async function tick(req: Request) {
  if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
  const prisma = getPrisma();
  const mailboxes = await prisma.mailboxConnection.findMany({
    select: { id: true, tenantId: true, purpose: true, importState: true },
  });
  for (const m of mailboxes) {
    if (m.purpose === "history" && !(m.importState as { finishedAt?: string } | null)?.finishedAt) {
      // Past mail is imported a batch per tick until done; after that the mailbox is watched
      // live by the ordinary inbox check below.
      await enqueueJob(prisma, {
        tenantId: m.tenantId,
        type: "HISTORY_IMPORT",
        payload: { mailboxId: m.id },
        dedupeKey: `history:${m.id}`,
      });
      continue;
    }
    await enqueueJob(prisma, {
      tenantId: m.tenantId,
      type: "INBOX_SYNC",
      payload: { mailboxId: m.id },
      dedupeKey: `sync:${m.id}`,
    });
  }
  // No automated emails: lenders and merchants only get what a person sends from the CRM.
  const tenants = await prisma.tenant.findMany({ select: { id: true } });
  for (const t of tenants) {
    // WhatsApp applications: reminders and any message left unprocessed.
    if (whatsappConfigured()) {
      await enqueueJob(prisma, {
        tenantId: t.id,
        type: "WHATSAPP_NUDGES",
        payload: {},
        dedupeKey: `wanudge:${t.id}`,
      });
    }
  }
  const result = await runDueJobs(prisma, { budgetMs: tickBudgetMs() });
  // Jobs that gave up are emailed to the admins (at most once an hour); never fails the tick.
  const alert = await alertJobFailures(prisma, result.failed, `${appUrl(req)}/settings`).catch(
    (err: unknown) => {
      console.error(`[alert] ${err instanceof Error ? err.message : String(err)}`);
      return { emailed: [] as string[] };
    },
  );
  // Offers past the lender's date (or 30 days old) are marked expired; the record stays.
  for (const t of tenants) {
    await expireOffers(prisma, t.id).catch((err: unknown) =>
      console.error(`[offers] ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  // Funded deals passing 40, 50, 60, 70 and 100% paid (an estimate) get a renewal line.
  for (const t of tenants) {
    await markRenewals(prisma, t.id).catch((err: unknown) =>
      console.error(`[renewals] ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  // Deals nothing has moved on for a week get a "quiet" event (board, deal page, Telegram).
  for (const t of tenants) {
    await markQuietDeals(prisma, t.id).catch((err: unknown) =>
      console.error(`[quiet] ${err instanceof Error ? err.message : String(err)}`),
    );
  }
  // Merchants recorded before the EIN key existed get theirs, a few hundred per tick.
  await backfillEinHashes(prisma).catch((err: unknown) =>
    console.error(`[ein] ${err instanceof Error ? err.message : String(err)}`),
  );
  // Deal updates to Telegram, per tenant; a Telegram hiccup never fails the tick.
  let telegram = 0;
  for (const t of tenants) {
    telegram += await pushTelegramUpdates(prisma, t.id, appUrl(req))
      .then((r) => r.sent)
      .catch((err: unknown) => {
        console.error(`[telegram] ${err instanceof Error ? err.message : String(err)}`);
        return 0;
      });
  }
  return Response.json({
    telegram,
    alerted: alert.emailed,
    mailboxes: mailboxes.length,
    done: result.done.length,
    retried: result.retried,
    failed: result.failed,
  });
}

export const GET = tick;
export const POST = tick;
