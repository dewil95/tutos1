import { SizedFileInput } from "@/app/SizedFileInput";
import { getPrisma } from "@mca/db";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import { mergedInto } from "@/server/dealMerge";
import {
  consentFor,
  hasSignedApplication,
  pendingUploadSignature,
  readingInProgress,
  reviewSnapshot,
} from "@/server/webApplication";
import { SignaturePad } from "@/app/application/[token]/SignaturePad";
import { SubmitButton } from "@/app/SubmitButton";
import { applySignatureAtUpload } from "../[id]/applicationActions";
import { createDealFromApplication } from "./actions";

/**
 * Step 2 of New deal, after the upload: the merchant signed in the upload form, so this only
 * waits for the reading and shows the signed Ascend application (or what is still missing).
 */
async function SignStep({ dealId, error }: { dealId: string; error?: string }) {
  const user = await requireUser();
  const prisma = getPrisma();
  const deal = await prisma.deal.findFirst({
    where: { id: dealId, tenantId: user.tenantId },
    select: { id: true },
  });
  if (!deal) notFound();
  // The business already had a deal being worked: the upload went onto it.
  const joinedDeal = await mergedInto(prisma, deal.id);
  if (joinedDeal) redirect(`/deals/${joinedDeal}?joined=1`);
  const dealPage = `/deals/${deal.id}`;
  if (await hasSignedApplication(prisma, deal.id)) {
    const signedDoc = await prisma.document.findFirst({
      where: {
        dealId: deal.id,
        type: "APPLICATION",
        internalOnly: false,
        uploadedVia: { not: "generated" },
      },
      orderBy: { createdAt: "desc" },
      select: { fileName: true, driveWebViewLink: true },
    });
    const merchant = await prisma.deal.findUnique({
      where: { id: deal.id },
      select: { merchant: { select: { legalName: true, dba: true } } },
    });
    return (
      <>
        <p className="notice ok">
          ✓ Signed. Ascend&apos;s application for{" "}
          {merchant?.merchant.dba ?? merchant?.merchant.legalName} is ready for lenders:{" "}
          {signedDoc?.driveWebViewLink ? (
            <a href={signedDoc.driveWebViewLink} target="_blank" rel="noreferrer">
              {signedDoc.fileName}
            </a>
          ) : (
            signedDoc?.fileName
          )}
        </p>
        <p>
          <a className="button primary" href={`${dealPage}#ascend-application`}>
            Open the deal
          </a>
        </p>
      </>
    );
  }
  const pending = await pendingUploadSignature(prisma, deal.id);
  const signedNote = pending ? (
    <p className="small ok">
      ✓ The merchant signed at upload ({new Date(pending.at).toLocaleString("en-US")}).
    </p>
  ) : null;
  if (await readingInProgress(prisma, deal.id)) {
    return (
      <>
        {/* Reading takes seconds: the page refreshes itself until it is done. */}
        <meta httpEquiv="refresh" content="4" />
        {signedNote}
        <p className="muted">
          {pending
            ? "Reading the application… the merchant's signature goes on Ascend's application as soon as it is filled in."
            : "Reading the application… the box to sign appears here as soon as it is done."}{" "}
          This page refreshes by itself.
        </p>
        <div className="spinner" aria-hidden="true" />
      </>
    );
  }
  const snap = await reviewSnapshot(prisma, {
    tenantId: user.tenantId,
    dealId: deal.id,
    lang: "en",
  });
  if (!snap) notFound();
  return (
    <>
      {error ? <p className="notice error">{error}</p> : null}
      {signedNote}
      {snap.missing.length ? (
        <>
          <p className="notice warn">
            The application could not be filled in completely. Missing: {snap.missing.join(", ")}.
            Photos and scans are read by the AI; a digital PDF is read without it.
          </p>
          <p>
            <a className="button primary" href={`${dealPage}#ascend-application`}>
              Fill in the details on the deal
            </a>{" "}
            <span className="small muted">
              {pending
                ? "The merchant's signature is kept: it goes on Ascend's application as soon as the details are saved."
                : 'Then the merchant signs in "Sign right here" on the deal page.'}
            </span>
          </p>
        </>
      ) : (
        <>
          <p className="muted">
            {pending
              ? "Check Ascend's application, then apply the merchant's signature."
              : "Ascend's application is complete but not signed yet."}
          </p>
          <div className="review">
            {snap.full.map((s) => (
              <section key={s.heading}>
                <h2>{s.heading}</h2>
                <dl>
                  {s.fields
                    .filter(([, v]) => v)
                    .map(([k, v]) => (
                      <div key={k}>
                        <dt>{k}</dt>
                        <dd>{v}</dd>
                      </div>
                    ))}
                </dl>
              </section>
            ))}
          </div>
          <p className="small">
            Something wrong? <a href={`${dealPage}#ascend-application`}>Fix it on the deal</a>.
          </p>
          {pending ? (
            <form action={applySignatureAtUpload.bind(null, deal.id)}>
              <input type="hidden" name="from" value="new" />
              <button type="submit" className="primary">
                Details are right: apply the merchant&apos;s signature
              </button>
            </form>
          ) : (
            <p>
              <a className="button primary" href={`${dealPage}#ascend-application`}>
                Sign on the deal page
              </a>
            </p>
          )}
        </>
      )}
      <p className="small">
        <a href={dealPage}>Skip, open the deal</a>
      </p>
    </>
  );
}

/** Step 1 done: what was uploaded for this deal. */
async function Uploaded({ dealId }: { dealId: string }) {
  const user = await requireUser();
  const docs = await getPrisma().document.findMany({
    where: {
      dealId,
      tenantId: user.tenantId,
      OR: [{ type: "BANK_STATEMENT" }, { type: "APPLICATION", internalOnly: true }],
    },
    select: { id: true, fileName: true, type: true },
    orderBy: { createdAt: "asc" },
  });
  return (
    <>
      <ul className="small">
        {docs.map((d) => (
          <li key={d.id}>
            <span className="ok">✓</span> {d.type === "APPLICATION" ? "Application" : "Statement"}:{" "}
            {d.fileName}
          </li>
        ))}
      </ul>
      <p className="small">
        <a href="/deals/new">Start another deal</a>
      </p>
    </>
  );
}

async function createDeal(form: FormData) {
  "use server";
  const user = await requireUser();
  const prisma = getPrisma();
  const text = (k: string) => String(form.get(k) ?? "").trim() || null;
  const legalName = text("legalName");
  if (!legalName) redirect("/deals/new?error=Business+name+is+required");
  const amount = Number(String(form.get("requestedAmount") ?? "").replace(/[$,\s]/g, ""));
  const merchant = await prisma.merchant.create({
    data: {
      tenantId: user.tenantId,
      legalName,
      dba: text("dba"),
      email: text("email")?.toLowerCase() ?? null,
      phone: text("phone"),
      state: text("state")?.toUpperCase().slice(0, 2) ?? null,
      industry: text("industry"),
    },
  });
  const deal = await prisma.deal.create({
    data: {
      tenantId: user.tenantId,
      merchantId: merchant.id,
      ownerId: user.id,
      requestedAmount: Number.isFinite(amount) && amount > 0 ? amount : null,
      stage: "DOCS_REQUESTED",
    },
  });
  redirect(`/deals/${deal.id}`);
}

export default async function NewDealPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; deal?: string }>;
}) {
  const user = await requireUser();
  const { error, deal } = await searchParams;
  const consent = deal ? null : await consentFor(getPrisma(), user.tenantId, "en");
  return (
    <section className="panel narrow">
      <h1>New deal</h1>
      {error && !deal ? <p className="notice error">{error}</p> : null}

      <h2>1. Merchant&apos;s application and bank statements</h2>
      {deal ? (
        <Uploaded dealId={deal} />
      ) : (
        <>
          <p className="small muted">
            Upload the application the merchant signed with another company (PDF, or photos of the
            pages). AI reads it and fills Ascend&apos;s application. That file stays with the team
            and is never sent to lenders.
          </p>
          <form action={createDealFromApplication} className="stack">
            <label className="field">
              Application (PDF or JPG/PNG photos) *
              <SizedFileInput
                name="application"
                accept="application/pdf,image/jpeg,image/png"
                multiple
                required
              />
            </label>
            <label className="field">
              Bank statements (optional, PDF)
              <SizedFileInput name="statements" accept="application/pdf" multiple />
            </label>
            <p className="small muted">Up to 24 MB in total per upload.</p>

            <h2>2. Merchant signs Ascend&apos;s application here</h2>
            <div className="stack sign">
              <p className="small consent">{consent!.authorization}</p>
              <label className="check">
                <input type="checkbox" name="agree" value="yes" defaultChecked required />
                <span>{consent!.agreement}</span>
              </label>
              <SignaturePad
                name="drawing"
                label="Signature *"
                clearLabel="Clear"
                requiredMessage="The merchant signs in the box before the upload."
              />
              <p className="small muted">
                The signature goes on Ascend&apos;s application as soon as it is filled in from the
                upload.
              </p>
            </div>
            <SubmitButton busy="Uploading and reading… one moment">
              Upload, read and sign
            </SubmitButton>
          </form>
        </>
      )}

      {deal ? (
        <>
          <h2>2. Merchant signs Ascend&apos;s application here</h2>
          <SignStep dealId={deal} error={error} />
        </>
      ) : null}

      {deal ? null : (
        <details>
          <summary className="small">No application? Type the deal in</summary>
          <form action={createDeal} className="stack">
            <label className="field">
              Business legal name *
              <input name="legalName" required />
            </label>
            <label className="field">
              DBA (used in the email subject if set)
              <input name="dba" />
            </label>
            <label className="field">
              Merchant email (their attachments get filed automatically)
              <input name="email" type="email" />
            </label>
            <label className="field">
              Phone
              <input name="phone" />
            </label>
            <div className="row">
              <label className="field">
                State
                <input name="state" maxLength={2} size={3} />
              </label>
              <label className="field">
                Industry
                <input name="industry" />
              </label>
              <label className="field">
                Requested amount
                <input name="requestedAmount" inputMode="decimal" />
              </label>
            </div>
            <button type="submit">Create deal</button>
          </form>
        </details>
      )}
    </section>
  );
}
