import { MAX_ATTACHMENT_BYTES, watermarkAttachment, type Attachment } from "@mca/connectors";
import { asList, type ClaimedJob, type Prisma, type PrismaClient } from "@mca/db";
import { emailDryRun } from "../env";
import { tenantMailbox } from "../google";
import { buildUpdateEmail, UPDATABLE } from "../submissionUpdates";
import { PermanentJobError } from "./errors";
import { merchantDisplayName, watermarkEnabled } from "./sendSubmission";

export interface SendUpdatePayload {
  submissionId: string;
  documentIds: string[];
  note: string | null;
  userId: string;
}

/**
 * Sends updated files to ONE lender that already has the deal: a reply on that lender's own
 * thread, to the same To and CC the submission went to. The submission keeps its status.
 */
export async function handleSendUpdate(prisma: PrismaClient, job: ClaimedJob): Promise<void> {
  const p = job.payload as unknown as SendUpdatePayload;
  const sub = await prisma.submission.findUnique({
    where: { id: p.submissionId },
    include: { deal: { include: { merchant: true, tenant: true } }, funder: true },
  });
  if (!sub) throw new PermanentJobError(`submission ${p.submissionId} not found`);
  if (!UPDATABLE.includes(sub.status))
    throw new PermanentJobError(`${sub.funder.name} does not have this deal (${sub.status})`);
  // A retry after the email went out must not send it twice.
  const marker = `update:${job.id}`;
  if (await prisma.dealEvent.findFirst({ where: { dealId: sub.dealId, actorId: marker } })) return;

  const deal = sub.deal;
  const to = asList(sub.toAddresses);
  const cc = asList(sub.ccAddresses);
  if (to.length !== 1)
    throw new PermanentJobError(`submission ${sub.id} must have exactly one To address`);
  const docs = await prisma.document.findMany({
    where: { id: { in: p.documentIds }, dealId: deal.id, internalOnly: false },
  });
  if (docs.length !== p.documentIds.length)
    throw new PermanentJobError("some selected files are no longer on this deal");
  const merchantName = merchantDisplayName(deal.merchant);
  const fileNames = docs.map((d) => d.fileName);

  const record = async (r: {
    messageId: string | null;
    threadId: string | null;
    subject: string;
    text: string;
    from: string;
    dryRun?: boolean;
    viaDriveLinks?: boolean;
  }) => {
    const now = new Date();
    const log = [
      ...((sub.rawStatusLog as Prisma.JsonArray | null) ?? []),
      { at: now.toISOString(), status: "UPDATED", files: fileNames, dryRun: r.dryRun ?? false },
    ] as Prisma.InputJsonArray;
    await prisma.$transaction([
      prisma.activity.create({
        data: {
          tenantId: deal.tenantId,
          dealId: deal.id,
          type: "EMAIL",
          direction: "OUTBOUND",
          userId: p.userId,
          subject: (r.dryRun ? `[DRY RUN] ${r.subject}` : r.subject).slice(0, 500),
          body: `${r.text}\n\n--- Attachments ---\n${fileNames.join("\n")}`,
          fromAddress: r.from,
          toAddress: [...to, ...cc.map((c) => `cc:${c}`)].join(", ").slice(0, 2000),
          externalId: r.messageId ?? `dry-run:${marker}`,
          threadId: r.threadId,
          occurredAt: now,
        },
      }),
      prisma.submission.update({
        where: { id: sub.id },
        data: {
          packageDocumentIds: [...new Set([...asList(sub.packageDocumentIds), ...p.documentIds])],
          rawStatusLog: log,
        },
      }),
      prisma.dealEvent.create({
        data: {
          dealId: deal.id,
          type: "submission_updated",
          actorType: "user",
          actorId: marker,
          payload: {
            submissionId: sub.id,
            funderName: sub.funder.name,
            files: fileNames,
            userId: p.userId,
            dryRun: r.dryRun ?? false,
            viaDriveLinks: r.viaDriveLinks ?? false,
          },
        },
      }),
    ]);
  };

  if (emailDryRun()) {
    const email = buildUpdateEmail({ merchantName, fileNames, note: p.note });
    await record({
      messageId: null,
      threadId: sub.gmailThreadId,
      ...email,
      from: deal.tenant.fromAddress ?? "funding@example.invalid",
      dryRun: true,
    });
    return;
  }

  const mailbox = await tenantMailbox(prisma, deal.tenantId);
  const from = deal.tenant.fromAddress ?? mailbox.connection.email;
  const attachments: Attachment[] = [];
  for (const d of docs) {
    attachments.push({
      fileName: d.fileName,
      mimeType: d.mimeType,
      data: await mailbox.drive.download(d.driveFileId),
    });
  }
  // Stamped for this lender with the same reference as the first send.
  if (sub.watermarkTag && watermarkEnabled(deal.tenant.settings)) {
    for (const [i, a] of attachments.entries()) {
      attachments[i] = (
        await watermarkAttachment(a, {
          brokerName: deal.tenant.name,
          lenderName: sub.funder.name,
          tag: sub.watermarkTag,
        })
      ).attachment;
    }
  }
  const tooBig = attachments.reduce((n, a) => n + a.data.length, 0) > MAX_ATTACHMENT_BYTES;
  let links: { fileName: string; url: string }[] | undefined;
  if (tooBig) {
    const lenderCc = asList(sub.funder.submissionCc);
    for (const d of docs)
      await mailbox.drive.shareWith(d.driveFileId, [
        ...to,
        ...cc.filter((e) => lenderCc.includes(e)),
      ]);
    links = docs.map((d) => ({
      fileName: d.fileName,
      url: d.driveWebViewLink ?? `https://drive.google.com/file/d/${d.driveFileId}/view`,
    }));
  }
  const email = buildUpdateEmail({ merchantName, fileNames, note: p.note, links });
  const sent = await mailbox.gmail.send({
    from,
    to,
    cc,
    subject: email.subject,
    text: email.text,
    attachments: tooBig ? [] : attachments,
    threadId: sub.gmailThreadId ?? undefined,
    correlationId: `${sub.id}:update`,
  });
  await record({
    messageId: sent.messageId,
    threadId: sent.threadId,
    ...email,
    from,
    viaDriveLinks: tooBig,
  });
}
