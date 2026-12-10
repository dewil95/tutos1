import { SizedFileInput } from "@/app/SizedFileInput";
import type { MissingField, OwnerPii } from "@/server/ascendApplication";
import type { Draft } from "@/server/whatsapp/questions";
import { SignaturePad } from "@/app/application/[token]/SignaturePad";
import {
  createSigningLink,
  rereadApplication,
  applySignatureAtUpload,
  saveApplicationDetails,
  signHereNow,
  uploadSignedApplication,
} from "./applicationActions";

interface FileRef {
  id: string;
  fileName: string;
  driveWebViewLink: string | null;
  createdAt: Date;
}

const ENTITY_TYPES: [string, string][] = [
  ["LLC", "LLC"],
  ["CORP", "Corporation"],
  ["S_CORP", "S-Corp"],
  ["SOLE_PROP", "Sole proprietor"],
  ["PARTNERSHIP", "Partnership"],
  ["NONPROFIT", "Nonprofit"],
  ["OTHER", "Other"],
];

/**
 * Upload → Ascend application → signed copy. The other company's form stays team-only; the
 * signed Ascend application is the one that goes to lenders.
 */
export function AscendApplicationPanel({
  dealId,
  draft,
  pii,
  ownerIds,
  missing,
  source,
  signed,
  reading,
  signLink,
  signLinkEmailed,
  signHere,
  signedAtUpload,
}: {
  dealId: string;
  draft: Draft;
  pii: OwnerPii[];
  ownerIds: string[];
  missing: MissingField[];
  source: FileRef | null;
  signed: FileRef | null;
  reading: { state: "reading" | "failed" | "done" | "not_application"; error?: string } | null;
  /** A signing link just created (shown once; only its hash is stored). */
  signLink: string | null;
  /** Where it was emailed ("dry-run:…" in test mode). */
  signLinkEmailed: string | null;
  /** What the merchant signs right here on this screen (null once signed or while reading). */
  signHere: {
    fingerprint: string;
    authorization: string;
    agreement: string;
    ownerName: string;
  } | null;
  /** When the merchant signed at upload (New deal), if that signature is not applied yet. */
  signedAtUpload: string | null;
}) {
  const b = draft.business;
  const r = draft.request;
  const owners = [draft.owners[0] ?? {}, draft.owners[1] ?? {}];
  const open = (f: FileRef) =>
    f.driveWebViewLink ? (
      <a href={f.driveWebViewLink} target="_blank" rel="noreferrer">
        {f.fileName}
      </a>
    ) : (
      f.fileName
    );

  return (
    <section className="panel" id="ascend-application">
      <h2>Ascend application</h2>
      <ol className="steps">
        <li>
          <strong>Merchant&apos;s application</strong>{" "}
          {source ? (
            <>
              {open(source)} <span className="small muted">· team only, never sent to lenders</span>
              {reading?.state === "reading" ? (
                <div className="small">
                  {/* Reading takes seconds: the page refreshes itself until it is done. */}
                  <meta httpEquiv="refresh" content="4" />
                  Reading the application… this page refreshes by itself.
                </div>
              ) : null}
              {reading?.state === "done" ? (
                <div className="small ok">Read from the application. Check the details below.</div>
              ) : null}
              {reading?.state === "not_application" ? (
                <div className="small warn">
                  This file does not look like an application. Type the details below.
                </div>
              ) : null}
              {reading?.state === "failed" ? (
                <div className="small error">
                  Reading failed: {reading.error?.slice(0, 160)}. Type the details below, or read it
                  again.
                </div>
              ) : null}
              {reading?.state !== "reading" ? (
                <form action={rereadApplication.bind(null, dealId)} className="inline">
                  <input type="hidden" name="documentId" value={source.id} />
                  <button type="submit">Read again</button>
                </form>
              ) : null}
            </>
          ) : (
            <span className="small muted">
              none uploaded (start a deal from <a href="/deals/new">New deal</a> to have it filled
              in from the merchant&apos;s application).
            </span>
          )}
        </li>

        <li>
          <strong>Check the details</strong>{" "}
          {reading?.state === "reading" ? (
            <span className="small muted">Filled in as soon as the reading is done.</span>
          ) : missing.length ? (
            <span className="small warn">Missing: {missing.map((m) => m.label).join(", ")}</span>
          ) : (
            <span className="small ok">All required fields are filled.</span>
          )}
          {missing.length && reading?.state !== "reading" ? (
            /* Only what is missing, nothing else to scroll past; the same action saves it. */
            <form action={saveApplicationDetails.bind(null, dealId)} className="stack missing-form">
              {b.legalName && !missing.some((m) => m.inputs.some((i) => i.name === "legalName")) ? (
                <input type="hidden" name="legalName" value={b.legalName} />
              ) : null}
              {missing.some((m) => m.inputs.some((i) => i.name.endsWith("-0"))) ? (
                <>
                  <input type="hidden" name="ownerId-0" value={ownerIds[0] ?? ""} />
                  {owners[0]?.firstName &&
                  !missing.some((m) => m.inputs.some((i) => i.name === "firstName-0")) ? (
                    <>
                      <input type="hidden" name="firstName-0" value={owners[0].firstName} />
                      <input type="hidden" name="lastName-0" value={owners[0].lastName ?? ""} />
                    </>
                  ) : null}
                </>
              ) : null}
              {missing.map((m) => (
                <div className="row" key={m.label}>
                  {m.inputs.map((i) => (
                    <label className="field" key={i.name}>
                      {m.inputs.length > 1 ? `${m.label}: ${i.label}` : m.label}
                      <input
                        name={i.name}
                        type={i.type === "date" ? "date" : "text"}
                        inputMode={i.type === "numeric" ? "numeric" : undefined}
                        size={i.size}
                        autoComplete="off"
                        required
                      />
                    </label>
                  ))}
                </div>
              ))}
              <p>
                <button type="submit" className="primary">
                  Save what&apos;s missing
                </button>{" "}
                <span className="small muted">
                  Everything else stays as it is. SSN, DOB and EIN are stored encrypted.
                </span>
              </p>
            </form>
          ) : null}
          <details>
            <summary className="small">Edit everything</summary>
            <form action={saveApplicationDetails.bind(null, dealId)} className="stack appform">
              <fieldset>
                <legend>Business</legend>
                <div className="row">
                  <label className="field">
                    Legal name *
                    <input name="legalName" defaultValue={b.legalName ?? ""} required />
                  </label>
                  <label className="field">
                    DBA
                    <input name="dba" defaultValue={b.dba ?? ""} />
                  </label>
                  <label className="field">
                    Entity type
                    <select name="entityType" defaultValue={b.entityType ?? ""}>
                      <option value="">—</option>
                      {ENTITY_TYPES.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="row">
                  <label className="field">
                    EIN
                    <input
                      name="ein"
                      inputMode="numeric"
                      autoComplete="off"
                      placeholder={
                        b.ein ? `on file …${b.ein.slice(-4)} · blank keeps it` : "12-3456789"
                      }
                    />
                  </label>
                  <label className="field">
                    Start date
                    <input name="startDate" type="date" defaultValue={b.startDate ?? ""} />
                  </label>
                  <label className="field">
                    Industry
                    <input name="industry" defaultValue={b.industry ?? ""} />
                  </label>
                </div>
                <div className="row">
                  <label className="field">
                    Address
                    <input name="line1" defaultValue={b.address?.line1 ?? ""} />
                  </label>
                  <label className="field">
                    City
                    <input name="city" defaultValue={b.address?.city ?? ""} />
                  </label>
                  <label className="field">
                    State
                    <input
                      name="state"
                      maxLength={2}
                      size={3}
                      defaultValue={b.address?.state ?? ""}
                    />
                  </label>
                  <label className="field">
                    ZIP
                    <input name="postalCode" size={6} defaultValue={b.address?.postalCode ?? ""} />
                  </label>
                </div>
                <div className="row">
                  <label className="field">
                    Phone
                    <input name="phone" defaultValue={b.phone ?? ""} />
                  </label>
                  <label className="field">
                    Email
                    <input name="email" type="email" defaultValue={b.email ?? ""} />
                  </label>
                  <label className="field">
                    Website
                    <input name="website" defaultValue={b.website ?? ""} />
                  </label>
                </div>
              </fieldset>

              <fieldset>
                <legend>Funding request</legend>
                <div className="row">
                  <label className="field">
                    Amount requested
                    <input name="amount" inputMode="decimal" defaultValue={r.amount ?? ""} />
                  </label>
                  <label className="field">
                    Monthly revenue (stated)
                    <input
                      name="monthlyRevenue"
                      inputMode="decimal"
                      defaultValue={r.monthlyRevenue ?? ""}
                    />
                  </label>
                  <label className="field">
                    Use of funds
                    <input name="useOfFunds" defaultValue={r.useOfFunds ?? ""} />
                  </label>
                </div>
                <p className="small muted">
                  Current advances come from the positions box in &quot;Ship the file&quot;.
                </p>
              </fieldset>

              {owners.map((o, i) => (
                <fieldset key={i}>
                  <legend>
                    Owner {i + 1}
                    {i === 1 ? " (optional)" : ""}
                  </legend>
                  <input type="hidden" name={`ownerId-${i}`} value={ownerIds[i] ?? ""} />
                  <div className="row">
                    <label className="field">
                      First name
                      <input name={`firstName-${i}`} defaultValue={o.firstName ?? ""} />
                    </label>
                    <label className="field">
                      Last name
                      <input name={`lastName-${i}`} defaultValue={o.lastName ?? ""} />
                    </label>
                    <label className="field">
                      Ownership %
                      <input
                        name={`pct-${i}`}
                        inputMode="decimal"
                        size={5}
                        defaultValue={o.ownershipPct ?? ""}
                      />
                    </label>
                  </div>
                  <div className="row">
                    <label className="field">
                      SSN
                      <input
                        name={`ssn-${i}`}
                        inputMode="numeric"
                        autoComplete="off"
                        placeholder={
                          pii[i]?.ssn
                            ? `on file …${pii[i]!.ssn!.slice(-4)} · blank keeps it`
                            : "123-45-6789"
                        }
                      />
                    </label>
                    <label className="field">
                      Date of birth{" "}
                      {pii[i]?.dob ? <span className="small muted">(on file)</span> : null}
                      <input name={`dob-${i}`} type="date" autoComplete="off" />
                    </label>
                    <label className="field">
                      Credit score (est.)
                      <input
                        name={`score-${i}`}
                        inputMode="numeric"
                        size={4}
                        defaultValue={o.creditScore ?? ""}
                      />
                    </label>
                  </div>
                  <div className="row">
                    <label className="field">
                      Home address
                      <input name={`line1-${i}`} defaultValue={o.address?.line1 ?? ""} />
                    </label>
                    <label className="field">
                      City
                      <input name={`city-${i}`} defaultValue={o.address?.city ?? ""} />
                    </label>
                    <label className="field">
                      State
                      <input
                        name={`state-${i}`}
                        maxLength={2}
                        size={3}
                        defaultValue={o.address?.state ?? ""}
                      />
                    </label>
                    <label className="field">
                      ZIP
                      <input
                        name={`postalCode-${i}`}
                        size={6}
                        defaultValue={o.address?.postalCode ?? ""}
                      />
                    </label>
                  </div>
                  <div className="row">
                    <label className="field">
                      Email
                      <input name={`email-${i}`} type="email" defaultValue={o.email ?? ""} />
                    </label>
                    <label className="field">
                      Phone
                      <input name={`phone-${i}`} defaultValue={o.phone ?? ""} />
                    </label>
                  </div>
                </fieldset>
              ))}
              <p>
                <button type="submit">Save details</button>{" "}
                <span className="small muted">SSN, DOB and EIN are stored encrypted.</span>
              </p>
            </form>
          </details>
        </li>

        <li>
          <strong>Signature</strong>{" "}
          {signed ? (
            <>
              <span className="small ok">✓ Signed: {open(signed)} (ticked for lenders below).</span>
              <details className="small">
                <summary className="muted">Replace the signed copy</summary>
                <form action={uploadSignedApplication.bind(null, dealId)} className="row">
                  <SizedFileInput
                    name="signed"
                    accept="application/pdf,image/jpeg,image/png"
                    multiple
                    required
                  />
                  <button type="submit">Replace signed copy</button>
                </form>
              </details>
            </>
          ) : signedAtUpload ? (
            <div className="small">
              <span className="ok">
                ✓ The merchant signed at upload ({new Date(signedAtUpload).toLocaleString("en-US")}
                ).
              </span>{" "}
              {reading?.state === "reading" ? (
                <span className="muted">
                  It goes on Ascend&apos;s application as soon as the reading is done.
                </span>
              ) : missing.length ? (
                <span className="warn">
                  Fill in what is missing above: it goes on when you save.
                </span>
              ) : (
                <form action={applySignatureAtUpload.bind(null, dealId)} className="inline">
                  <button type="submit" className="primary">
                    Details are right: apply the merchant&apos;s signature
                  </button>
                </form>
              )}
            </div>
          ) : reading?.state === "reading" ? (
            <span className="small muted">
              The signature box appears as soon as the reading is done.
            </span>
          ) : !signHere ? null : missing.length ? (
            <span className="small warn">Fill in what is missing above first.</span>
          ) : (
            <form action={signHereNow.bind(null, dealId)} className="stack sign">
              <input type="hidden" name="fingerprint" value={signHere.fingerprint} />
              <span className="small muted">
                The merchant checks the details above, then signs on this screen (finger or mouse).
              </span>
              <p className="small consent">{signHere.authorization}</p>
              <label className="check small">
                <input type="checkbox" name="agree" value="yes" defaultChecked required />
                <span>{signHere.agreement}</span>
              </label>
              <SignaturePad
                name="drawing"
                label="Signature"
                clearLabel="Clear"
                requiredMessage="Draw the signature in the box."
              />
              <p>
                <button type="submit" className="primary">
                  Sign as {signHere.ownerName}
                </button>
              </p>
            </form>
          )}
          {signed ? null : (
            /* The merchant is not here: a link to sign online, or a PDF for DocuSign / paper. */
            <details className="other-ways" open={!!signLink}>
              <summary className="small muted">
                Merchant not here? Other ways to sign (link, DocuSign, paper)
              </summary>
              <ol className="steps">
                <li>
                  <strong>Send a link to sign online</strong>{" "}
                  <span className="small muted">
                    They check the details, add what&apos;s missing (SSN, date of birth, statements)
                    and sign. The signed PDF lands here by itself.
                  </span>
                  {signLink ? (
                    <div className="notice ok">
                      {signLinkEmailed?.startsWith("dry-run:")
                        ? `Emails to merchants are off: the email to ${signLinkEmailed.slice(8)} was written to the timeline, not sent. Send the link yourself:`
                        : signLinkEmailed
                          ? `Emailed to ${signLinkEmailed}. The link (works 14 days, shown only now):`
                          : "Send this link to the merchant (works 14 days, shown only now):"}
                      <input readOnly value={signLink} className="mono" />
                    </div>
                  ) : null}
                  <form action={createSigningLink.bind(null, dealId)} className="row">
                    <label className="check small">
                      <input type="checkbox" name="email" value="yes" defaultChecked />
                      Email it to the owner (only if merchant emails are on)
                    </label>
                    <button type="submit">Create signing link</button>
                  </form>
                </li>
                <li>
                  <strong>Download Ascend&apos;s application</strong>{" "}
                  <a className="button" href={`/deals/${dealId}/ascend-application.pdf`}>
                    Download PDF
                  </a>
                  <div className="small muted">
                    Filled from the details above, with an empty signature line. It shows the full
                    SSN and date of birth: send it through DocuSign or another secure channel, not
                    plain email.
                  </div>
                </li>
                <li>
                  <strong>Upload the signed copy</strong>{" "}
                  <form action={uploadSignedApplication.bind(null, dealId)} className="row">
                    <SizedFileInput
                      name="signed"
                      accept="application/pdf,image/jpeg,image/png"
                      multiple
                      required
                    />
                    <button type="submit">Upload signed copy</button>
                  </form>
                </li>
              </ol>
            </details>
          )}
        </li>
      </ol>
    </section>
  );
}
