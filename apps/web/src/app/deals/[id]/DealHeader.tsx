import type { DealStage } from "@mca/db";
import { COLUMNS } from "@/server/dealList";
import { RepSelect } from "./RepSelect";

/** The same six steps, by the same names, as the columns of the deals board. */
const STEPS = COLUMNS.map((c) => ({ key: c.key, label: c.label }));

export interface DealHeaderProps {
  name: string;
  legalName: string;
  stage: DealStage;
  /** The board column the deal sits in (see columnOf). */
  column: string;
  grade: string | null;
  requested: number | null;
  state: string | null;
  ownerName: string | null;
  ownerId: string | null;
  /** Teammates who can own the deal. */
  reps: { id: string; name: string }[];
  source: string;
  driveFolderId: string | null;
  lostReason: string | null;
  /** Set when the business is marked as in default with a funder. */
  inDefault: { since: string; note: string | null } | null;
  /** Server actions bound to this deal. */
  close: (form: FormData) => Promise<void>;
  reopen: () => Promise<void>;
  assign: (form: FormData) => Promise<void>;
  markDefault: (form: FormData) => Promise<void>;
  clearDefault: () => Promise<void>;
  /** Which round of shopping this deal is, and the deals before and after it. */
  round: { number: number; previousId: string | null; nextId: string | null };
  /** Starts the next round as a new deal; null when this deal cannot be brought back. */
  bringBack: (() => Promise<void>) | null;
  /** The deal is funded: its next round is the renewal, and it stays funded. */
  funded: boolean;
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Where the deal is (the board's six steps) and the facts a closer asks first. */
export function DealHeader(p: DealHeaderProps) {
  const closed = p.stage === "DECLINED" || p.stage === "DEAD";
  const current = STEPS.findIndex((s) => s.key === p.column);
  return (
    <>
      <header className="deal-head">
        <div className="deal-title">
          <div>
            <p className="crumbs">
              <a href="/">Deals</a> / {p.name}
            </p>
            <h1>
              {p.name}{" "}
              {p.inDefault ? (
                <span className="st bad default-mark" title={`Marked ${p.inDefault.since}`}>
                  Default
                </span>
              ) : null}
              {p.round.number > 1 ? (
                <span
                  className="st wait default-mark"
                  title="This business was shopped before and brought back"
                >
                  Round {p.round.number}
                </span>
              ) : null}
            </h1>
            {p.legalName !== p.name ? <div className="small muted">{p.legalName}</div> : null}
            <div className="facts">
              <span>
                Requested <b className="num">{p.requested ? money(p.requested) : "—"}</b>
              </span>
              <span>
                Grade {p.grade ? <span className={`grade ${p.grade}`}>{p.grade}</span> : <b>—</b>}
              </span>
              {p.state ? (
                <span>
                  State <b>{p.state}</b>
                </span>
              ) : null}
              <span>
                Source <b>{p.source}</b>
              </span>
              <span>
                Rep <RepSelect reps={p.reps} ownerId={p.ownerId} action={p.assign} />
              </span>
            </div>
          </div>
          {p.driveFolderId ? (
            <a
              className="button"
              href={`https://drive.google.com/drive/folders/${p.driveFolderId}`}
              target="_blank"
              rel="noreferrer"
            >
              Open Drive folder
            </a>
          ) : null}
        </div>
        {p.round.nextId && !p.funded ? (
          <p className="notice">
            This business was brought back: <a href={`/deals/${p.round.nextId}`}>the new round</a>{" "}
            has its files. This deal keeps what each lender answered.
          </p>
        ) : closed ? (
          <form action={p.reopen} className="notice warn row">
            <span>
              This deal is closed ({p.stage.toLowerCase()}
              {p.lostReason ? `: ${p.lostReason}` : ""}). It is off the board.
            </span>
            <button type="submit">Reopen</button>
          </form>
        ) : (
          <details className="close-deal">
            <summary className="small muted">Close this deal…</summary>
            <form action={p.close} className="row">
              <select name="reason" defaultValue="duplicate" aria-label="Reason">
                <option value="duplicate">Duplicate of another deal</option>
                <option value="quiet">Merchant went quiet</option>
                <option value="declined">Declined by every lender</option>
                <option value="test">Test or not a real deal</option>
                <option value="other">Other</option>
              </select>
              <input name="note" placeholder="Note (optional)" />
              <button type="submit">Close deal</button>
              <span className="small muted">Takes it off the board; history is kept.</span>
            </form>
          </details>
        )}
        {p.round.previousId ? (
          <p className="small muted">
            Round {p.round.number} for this business ·{" "}
            <a href={`/deals/${p.round.previousId}?tab=lenders`}>the round before</a>
          </p>
        ) : null}
        {p.bringBack && p.funded ? (
          <details className="close-deal">
            <summary className="small muted">Start the renewal…</summary>
            <form action={p.bringBack} className="row">
              <button type="submit">Start the renewal as a new deal</button>
              <span className="small muted">
                Starts a new deal for this business, marked as a renewal, with its application and
                statements. Add the new statements there and shop it: every lender can be sent, with
                what it said last time next to its name. This deal stays funded.
              </span>
            </form>
          </details>
        ) : p.bringBack ? (
          <details className="close-deal">
            <summary className="small muted">Bring back with new statements…</summary>
            <form action={p.bringBack} className="row">
              <button type="submit">Bring back as a new deal</button>
              <span className="small muted">
                For a new month: starts a new deal for this business with its application and
                statements, to shop again from zero. Every lender can be sent again, with what it
                said this time shown next to its name. This deal is closed and keeps its lenders and
                their answers.
              </span>
            </form>
          </details>
        ) : null}
        {p.inDefault ? (
          <form action={p.clearDefault} className="notice warn row">
            <span>
              In default with a funder since {p.inDefault.since}
              {p.inDefault.note ? `: ${p.inDefault.note}` : ""}. Follow-up reminders come every 30
              days; everything else works as usual. The mark is on every deal of this business.
            </span>
            <button type="submit">Clear the mark</button>
          </form>
        ) : (
          <details className="close-deal">
            <summary className="small muted">Mark as default…</summary>
            <form action={p.markDefault} className="row">
              <input
                name="note"
                placeholder="With which funder, how much (optional)"
                aria-label="Note about the default"
                maxLength={300}
              />
              <button type="submit">Mark as default</button>
              <span className="small muted">
                For a business that defaulted on an advance: marked on the list and the board, and
                chased every 30 days in place of 7. The deal stays open.
              </span>
            </form>
          </details>
        )}
        <ol className={`stepper ${closed ? "closed" : ""}`} aria-label="Deal stage">
          {STEPS.map((s, i) => (
            <li
              key={s.label}
              className={i < current ? "done" : i === current ? "current" : ""}
              aria-current={i === current ? "step" : undefined}
            >
              {closed && i === Math.max(0, current) ? p.stage.toLowerCase() : s.label}
            </li>
          ))}
        </ol>
      </header>
    </>
  );
}
