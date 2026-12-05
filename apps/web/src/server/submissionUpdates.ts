import { DEFAULT_CONFIDENTIALITY_NOTICE } from "@mca/connectors";
import { enqueueJob, type PrismaClient, type SubmissionStatus } from "@mca/db";

/** Lenders that have the deal: an update can go to them (not drafts, not withdrawn). */
export const UPDATABLE: SubmissionStatus[] = [
  "SENT",
  "ACKNOWLEDGED",
  "IN_REVIEW",
  "STIPS_REQUESTED",
  "APPROVED",
  "DECLINED",
  "EXPIRED",
];
/** Ticked by default: lenders still working the file. A decline is a choice (reconsideration). */
export const UPDATE_BY_DEFAULT: SubmissionStatus[] = [
  "SENT",
  "ACKNOWLEDGED",
  "IN_REVIEW",
  "STIPS_REQUESTED",
  "APPROVED",
];

/** Files that arrived after the deal last went out: what an update most likely carries. */
export function newSince<T extends { createdAt: Date }>(docs: T[], lastSentAt: Date | null): T[] {
  return lastSentAt ? docs.filter((d) => d.createdAt > lastSentAt) : [];
}

/** The follow-up email: a reply on the lender's own thread, naming what is attached. */
export function buildUpdateEmail(input: {
  merchantName: string;
  fileNames: string[];
  note: string | null;
  links?: { fileName: string; url: string }[];
}): { subject: string; text: string } {
  const sections = [
    "Hello,",
    `Please see the updated files for ${input.merchantName.trim()}:\n` +
      input.fileNames.map((f) => `- ${f}`).join("\n"),
  ];
  if (input.note?.trim()) sections.push(input.note.trim());
  if (input.links?.length)
    sections.push(
      "Files (shared from Google Drive because they are too large to attach):\n" +
        input.links.map((l) => `${l.fileName}: ${l.url}`).join("\n"),
    );
  sections.push("Thank you.", DEFAULT_CONFIDENTIALITY_NOTICE);
  return {
    subject: `Re: New Deal Submission - ${input.merchantName.trim()}`,
    text: sections.join("\n\n"),
  };
}

export interface UpdateRequest {
  tenantId: string;
  userId: string;
  dealId: string;
  submissionIds: string[];
  documentIds: string[];
  note: string | null;
}

/**
 * One follow-up email per chosen lender, each on that lender's existing thread, with the chosen
 * files. Everything is checked first so nothing is queued when something is wrong.
 */
export async function queueSubmissionUpdates(
  prisma: PrismaClient,
  req: UpdateRequest,
): Promise<{ jobIds: string[] }> {
  if (req.submissionIds.length === 0) throw new Error("Pick at least one lender to update.");
  if (req.documentIds.length === 0) throw new Error("Pick at least one file to send.");
  const deal = await prisma.deal.findFirst({ where: { id: req.dealId, tenantId: req.tenantId } });
  if (!deal) throw new Error("Deal not found.");
  const docs = await prisma.document.findMany({
    where: { id: { in: req.documentIds }, dealId: deal.id },
    select: { id: true, internalOnly: true, type: true, uploadedVia: true },
  });
  if (docs.some((d) => d.internalOnly))
    throw new Error("Internal files cannot be sent to lenders.");
  if (docs.length !== new Set(req.documentIds).size)
    throw new Error("Some files are not on this deal.");
  if (
    docs.some((d) => d.type === "APPLICATION" && d.uploadedVia === "generated") &&
    !(await prisma.applicationSignature.findFirst({ where: { dealId: deal.id } }))
  )
    throw new Error(
      "The Ascend application is not signed yet. Have the merchant sign it, or upload the signed copy, before sending.",
    );
  const subs = await prisma.submission.findMany({
    where: { id: { in: req.submissionIds }, dealId: deal.id, status: { in: UPDATABLE } },
    select: { id: true },
  });
  if (subs.length !== new Set(req.submissionIds).size)
    throw new Error("Some of those lenders do not have this deal yet; send it to them first.");

  const stamp = Date.now();
  const jobIds: string[] = [];
  for (const s of subs) {
    jobIds.push(
      await enqueueJob(prisma, {
        tenantId: req.tenantId,
        type: "SEND_UPDATE",
        payload: {
          submissionId: s.id,
          documentIds: req.documentIds,
          note: req.note,
          userId: req.userId,
        },
        dedupeKey: `update:${s.id}:${stamp}`,
      }),
    );
  }
  return { jobIds };
}
