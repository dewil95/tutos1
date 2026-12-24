import {
  FREQUENCIES,
  RENEWAL_MARKS,
  type FundedProgress,
  type FundedTerms,
} from "@/server/fundedProgress";

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const dateInput = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const longDay = (d: Date) =>
  d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  });
const FREQUENCY_LABEL: Record<(typeof FREQUENCIES)[number], string> = {
  DAILY: "Every business day",
  WEEKLY: "Weekly",
  BIWEEKLY: "Every 2 weeks",
  MONTHLY: "Monthly",
};

interface Props {
  /** The deal is in the Funded column; otherwise only "Mark as funded…" shows. */
  funded: boolean;
  terms: FundedTerms;
  progress: FundedProgress | null;
  /** Lenders that approved the deal: one of them funded it. */
  lenders: string[];
  /** The renewal deal, once it was started. */
  renewalId: string | null;
  save: (form: FormData) => Promise<void>;
}

function TermsForm({ funded, terms, lenders, save }: Props) {
  return (
    <form action={save} className="funded-form">
      {funded ? null : <input type="hidden" name="mark" value="1" />}
      <label>
        Lender
        <select name="lender" defaultValue={terms.lender ?? ""}>
          <option value="">—</option>
          {lenders.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <label>
        Funded on
        <input type="date" name="fundedAt" defaultValue={dateInput(terms.fundedAt)} required />
      </label>
      <label>
        Amount funded
        <input name="amount" inputMode="decimal" defaultValue={terms.amount ?? ""} />
      </label>
      <label>
        Payback
        <input name="payback" inputMode="decimal" defaultValue={terms.payback ?? ""} />
      </label>
      <label>
        Payment
        <input name="payment" inputMode="decimal" defaultValue={terms.payment ?? ""} />
      </label>
      <label>
        Paid
        <select name="frequency" defaultValue={terms.frequency ?? ""}>
          <option value="">—</option>
          {FREQUENCIES.map((f) => (
            <option key={f} value={f}>
              {FREQUENCY_LABEL[f]}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">{funded ? "Save the terms" : "Mark as funded"}</button>
    </form>
  );
}

/** A funded deal: an estimate of how much is paid, the renewal marks, and the terms behind it. */
export function FundedPanel(p: Props) {
  if (!p.funded)
    return (
      <details className="close-deal">
        <summary className="small muted">Mark as funded…</summary>
        <TermsForm {...p} />
        <p className="small muted">
          Moves the deal to Funded and starts the estimate of how much is paid. A lender&apos;s own
          &quot;funded&quot; email does this by itself.
        </p>
      </details>
    );
  const { terms, progress } = p;
  return (
    <section className="panel funded-panel" aria-label="Funded progress">
      <h2>
        Funded{terms.lender ? ` · ${terms.lender}` : ""}
        <span className="small muted"> · {longDay(terms.fundedAt)}</span>
      </h2>
      {progress ? (
        <>
          <p className="funded-figure">
            <b className="num">About {progress.pct}% paid</b>{" "}
            <span className="st wait">estimate</span>
            {progress.mark && !p.renewalId ? (
              <span className="st good">Renewal mark {progress.mark}% reached</span>
            ) : null}
          </p>
          <div
            className="funded-bar"
            role="img"
            aria-label={`About ${progress.pct}% paid; renewal marks at ${RENEWAL_MARKS.join(", ")}%`}
          >
            <i style={{ width: `${progress.pct}%` }} />
            {RENEWAL_MARKS.map((m) => (
              <span
                key={m}
                className={progress.pct >= m ? "mark reached" : "mark"}
                style={{ left: `${m}%` }}
              >
                {m}
              </span>
            ))}
          </div>
          <p className="small">
            {progress.paid !== null && terms.payback
              ? `About ${money(progress.paid)} of ${money(terms.payback)} paid · ${money(progress.remaining ?? 0)} left`
              : "Payback not known: the percent comes from the number of payments"}
            {progress.payoffAt ? ` · last payment around ${longDay(progress.payoffAt)}` : ""}
            {progress.nextMark && progress.pct < 100 ? ` · next mark ${progress.nextMark}%` : ""}
          </p>
        </>
      ) : (
        <p className="notice warn">
          Not enough to estimate how much is paid: add the payback and the payment below.
        </p>
      )}
      {p.renewalId ? (
        <p className="small">
          The renewal was started: <a href={`/deals/${p.renewalId}`}>open the renewal deal</a>.
        </p>
      ) : null}
      <p className="small muted">
        An estimate, not the lender&apos;s balance: every payment since the funding is counted as
        made on time (Monday to Friday, no bank holidays).
        {terms.guessed
          ? " Some of the terms come from the lender's offer or the contract request: check them."
          : ""}
        {progress?.assumedDaily ? " Payments are taken as daily." : ""}
      </p>
      <details className="close-deal">
        <summary className="small muted">Correct the funded terms…</summary>
        <TermsForm {...p} />
      </details>
    </section>
  );
}
