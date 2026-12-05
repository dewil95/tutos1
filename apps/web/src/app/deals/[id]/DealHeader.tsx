import type { DealStage } from "@mca/db";
import { RepSelect } from "./RepSelect";

const STEPS: { label: string; stages: DealStage[] }[] = [
  { label: "Documents", stages: ["INTAKE", "DOCS_REQUESTED"] },
  { label: "Scrub", stages: ["DOCS_RECEIVED", "PRE_UNDERWRITING"] },
  { label: "Submitted", stages: ["READY_TO_SUBMIT", "SUBMITTED"] },
  { label: "Offers", stages: ["OFFERS_RECEIVED"] },
  { label: "Contract", stages: ["OFFER_ACCEPTED", "STIPS", "CONTRACT_OUT"] },
  { label: "Funded", stages: ["FUNDED", "RENEWAL_ELIGIBLE"] },
];

const SECTIONS = [
  ["merchant", "Merchant"],
  ["whatsapp", "WhatsApp"],
  ["lenders", "Lender status"],
  ["ship", "Ship the file"],
  ["files", "Files"],
  ["scrub", "Bank scrub"],
  ["risk", "Risk report"],
  ["timeline", "Timeline"],
] as const;

export interface DealHeaderProps {
  name: string;
  legalName: string;
  stage: DealStage;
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
  /** Server actions bound to this deal. */
  close: (form: FormData) => Promise<void>;
  reopen: () => Promise<void>;
  assign: (form: FormData) => Promise<void>;
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Where the deal is (stage stepper), the facts a closer asks first, and jump links. */
export function DealHeader(p: DealHeaderProps) {
  const closed = p.stage === "DECLINED" || p.stage === "DEAD";
  const current = STEPS.findIndex((s) => s.stages.includes(p.stage));
  return (
    <>
      <header className="deal-head">
        <div className="deal-title">
          <div>
            <p className="crumbs">
              <a href="/">Deals</a> / {p.name}
            </p>
            <h1>{p.name}</h1>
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
        {closed ? (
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
      <nav className="subnav" aria-label="Deal sections">
        {SECTIONS.filter(([id]) => id !== "whatsapp" || p.source === "whatsapp").map(
          ([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ),
        )}
      </nav>
    </>
  );
}
