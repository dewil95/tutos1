import { maskApplication, runApplicationReading } from "@mca/ai";
import type { ClaimedJob, Prisma, PrismaClient } from "@mca/db";
import { llmClient } from "../ai";
import { applyApplication } from "../applicationData";
import { readApplicationText } from "../applicationText";
import { fileAscendApplication } from "../applicationFile";
import { READING_PLACEHOLDER } from "../ascendApplication";
import { mergeDealInto, openDealOfBusiness } from "../dealMerge";
import { findMerchantMatch } from "../websiteApi";
import { tenantMailbox } from "../google";
import { autoApplyUploadSignature } from "../webApplication";
import { PermanentJobError } from "./errors";

export interface ApplicationReadPayload {
  documentId: string;
  /**
   * The deal was started from this file (another company's application uploaded on "New
   * deal"): its merchant is a placeholder, so the reading fills everything, and a returning
   * merchant is matched by name and EIN so they keep one record.
   */
  newDeal?: boolean;
  /**
   * Uploaded by the merchant on the public application page: never moved onto an existing
   * merchant, whose details the merchant's page would then show to whoever uploaded the file.
   */
  noMerchantMatch?: boolean;
}

/**
 * A5: reads an application file (PDF or photo) with Gemini and fills empty merchant, owner and
 * deal fields. Differences from what is already saved become conflicts on the deal page.
 */
export async function handleApplicationRead(prisma: PrismaClient, job: ClaimedJob): Promise<void> {
  const { documentId, newDeal, noMerchantMatch } = job.payload as unknown as ApplicationReadPayload;
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    include: { deal: { select: { id: true, merchantId: true } } },
  });
  if (!doc?.deal) throw new PermanentJobError(`document ${documentId} is not on a deal`);

  const mailbox = await tenantMailbox(prisma, doc.tenantId);
  const data = await mailbox.drive.download(doc.driveFileId);
  // A digital PDF is read from its text (no AI, no cost); scans and photos go to the AI.
  const fromText =
    doc.mimeType === "application/pdf" ? await readApplicationText(new Uint8Array(data)) : null;
  const reading =
    fromText ??
    (
      await runApplicationReading(llmClient(prisma), {
        file: { data, fileName: doc.fileName },
        tenantId: doc.tenantId,
        dealId: doc.deal.id,
      })
    ).data;

  if (!reading.isApplication) {
    await prisma.document.update({
      where: { id: doc.id },
      data: { type: "OTHER", typeConfidence: reading.confidence },
    });
    if (newDeal) {
      await prisma.deal.update({
        where: { id: doc.deal.id },
        data: {
          applicationData: {
            documentId: doc.id,
            readAt: new Date().toISOString(),
            notAnApplication: true,
            conflicts: [],
          },
        },
      });
    }
    return;
  }

  let merchantId = doc.deal.merchantId;
  let dealId = doc.deal.id;
  let joined = false;
  let mode: "fill" | "overwrite" = "fill";
  // The details were typed by hand while the AI was reading (or retrying): keep that work and
  // only fill what is still empty.
  const typedByHand =
    newDeal &&
    (await prisma.merchant.findUnique({ where: { id: merchantId }, select: { legalName: true } }))
      ?.legalName !== READING_PLACEHOLDER;
  if (newDeal && !typedByHand) {
    mode = "overwrite";
    const legalName = reading.business.legalName?.trim();
    // By EIN first (the same business whatever the name was typed as), then by name.
    const match =
      (legalName || reading.business.ein) && !noMerchantMatch
        ? await findMerchantMatch(
            prisma,
            doc.tenantId,
            legalName ?? "",
            reading.business.ein ?? undefined,
            merchantId,
          )
        : null;
    if (match) {
      // A returning merchant: move the deal onto their record; what they already have wins
      // and differences show as conflicts.
      const placeholder = merchantId;
      merchantId = match.id;
      mode = "fill";
      await prisma.deal.update({ where: { id: doc.deal.id }, data: { merchantId } });
      await prisma.document.updateMany({ where: { dealId: doc.deal.id }, data: { merchantId } });
      if (!(await prisma.deal.count({ where: { merchantId: placeholder } }))) {
        await prisma.merchant.delete({ where: { id: placeholder } }).catch(() => undefined);
      }
      // They already have a deal being worked: the new application and files go onto it,
      // instead of a second deal for the same business.
      const open = await openDealOfBusiness(prisma, {
        id: doc.deal.id,
        tenantId: doc.tenantId,
        merchantId,
      });
      if (open) {
        await mergeDealInto(prisma, { fromId: doc.deal.id, toId: open.id });
        dealId = open.id;
        merchantId = open.merchantId;
        joined = true;
      }
    }
  }
  const conflicts = await applyApplication(prisma, { dealId, merchantId }, reading, mode);
  const masked = maskApplication(reading);
  await prisma.$transaction([
    prisma.document.update({
      where: { id: doc.id },
      data: {
        extraction: masked as unknown as Prisma.InputJsonObject,
        typeConfidence: reading.confidence,
      },
    }),
    prisma.deal.update({
      where: { id: dealId },
      data: {
        applicationData: {
          documentId: doc.id,
          readAt: new Date().toISOString(),
          signed: reading.signed,
          ...(newDeal ? { fromOtherCompany: true } : {}),
          lowConfidenceFields: reading.lowConfidenceFields,
          conflicts,
        } as unknown as Prisma.InputJsonObject,
      },
    }),
    prisma.dealEvent.create({
      data: {
        dealId,
        type: "application_read",
        actorType: fromText ? "system" : "ai",
        payload: {
          documentId: doc.id,
          readFrom: fromText ? "text" : "ai",
          conflicts: conflicts.length,
          signed: reading.signed,
          ...(newDeal ? { internalOnly: true } : {}),
          ...(joined ? { receivedAgain: true } : {}),
        },
      },
    }),
  ]);
  // Signed at upload (New deal): the signature goes on Ascend's application as soon as it is
  // complete; then the signed copy is the one lenders get.
  await autoApplyUploadSignature(prisma, doc.tenantId, dealId).catch((err: unknown) =>
    console.error(`[deal ${dealId}] upload signature not applied`, err),
  );
  // The application lenders get, filled from what was just read (skipped once signed).
  await fileAscendApplication(prisma, doc.tenantId, dealId).catch((err: unknown) =>
    console.error(`[deal ${dealId}] Ascend application not filed`, err),
  );
}
