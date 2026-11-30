"use server";

import { enqueueJob, getPrisma } from "@mca/db";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import { inlineBudgetMs } from "@/server/env";
import { learnReplyAddress } from "@/server/jobs/inboxSync";
import { runDueJobs } from "@/server/jobs/runner";

const back = (params: Record<string, string>) => `/settings?${new URLSearchParams(params)}`;

/**
 * A lender email the CRM could not place: the team says which deal and which lender it is.
 * The email joins that deal, the lender's row exists from now on, the sender's address is
 * remembered for that lender, and the AI reads the reply.
 */
export async function attachUnmatchedMail(form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const activityId = String(form.get("activityId") ?? "");
  const dealId = String(form.get("dealId") ?? "");
  const funderId = String(form.get("funderId") ?? "");
  const [activity, deal, funder] = await Promise.all([
    prisma.activity.findFirst({ where: { id: activityId, tenantId: user.tenantId, dealId: null } }),
    prisma.deal.findFirst({ where: { id: dealId, tenantId: user.tenantId } }),
    prisma.funder.findFirst({ where: { id: funderId, tenantId: user.tenantId } }),
  ]);
  if (!activity || !deal || !funder) redirect(back({ error: "Pick a deal and a lender." }));

  let sub = await prisma.submission.findFirst({ where: { dealId: deal.id, funderId: funder.id } });
  if (!sub) {
    // The reply proves the lender got the file: a row dated from the email itself.
    sub = await prisma.submission.create({
      data: {
        dealId: deal.id,
        funderId: funder.id,
        channel: "EMAIL",
        status: "SENT",
        sentAt: activity.occurredAt,
        sentById: user.id,
        toAddresses: funder.submissionTo ? [funder.submissionTo] : [],
        ccAddresses: [],
        packageDocumentIds: [],
        gmailThreadId: activity.threadId,
      },
    });
  }
  await prisma.activity.update({ where: { id: activity.id }, data: { dealId: deal.id } });
  if (activity.fromAddress) await learnReplyAddress(prisma, funder.id, activity.fromAddress);
  const jobId = await enqueueJob(prisma, {
    tenantId: user.tenantId,
    type: "PARSE_REPLY",
    payload: { activityId: activity.id, submissionId: sub.id },
    dedupeKey: `reply:${activity.rfcMessageId ?? activity.externalId ?? activity.id}`,
  });
  after(() =>
    runDueJobs(prisma, { budgetMs: inlineBudgetMs(), ids: [jobId] }).then(() => undefined),
  );
  redirect(back({ attached: `${funder.name} → ${deal.id}` }));
}

/** Not lender mail after all (a newsletter, a wrong guess): drop it from the list. */
export async function dismissUnmatchedMail(form: FormData) {
  const user = await requireUser();
  const prisma = getPrisma();
  const activityId = String(form.get("activityId") ?? "");
  await prisma.activity.deleteMany({
    where: { id: activityId, tenantId: user.tenantId, dealId: null },
  });
  redirect(back({ attached: "dismissed" }));
}
