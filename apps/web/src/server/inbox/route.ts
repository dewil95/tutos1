import type { InboundEmail } from "@mca/connectors";

export interface FunderDomains {
  id: string;
  name: string;
  emailDomains: string[];
}

export type Route =
  /** A "New Deal Submission - X" the team sent by hand from Gmail: import it as a deal. */
  | { kind: "outbound_submission"; merchantName: string }
  /** Mail from a lender's domain: reply on a submission (or a lender blast). */
  | { kind: "funder"; funderId: string; funderName: string }
  /** Anything else from outside: may be a merchant sending documents. */
  | { kind: "external" }
  /** Team-internal or our own non-submission mail. */
  | { kind: "ignore" };

export const domainOf = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";

/**
 * True when an address belongs to the lender: its domain is one of the lender's domains, or
 * the lender is listed by full address (free mailboxes such as gmail.com).
 */
export function isLenderAddress(email: string, emailDomains: string[]): boolean {
  const addr = email.trim().toLowerCase();
  const domain = domainOf(addr);
  return emailDomains.some((k) => {
    const key = k.toLowerCase();
    return key.includes("@") ? key === addr : key === domain;
  });
}

const FREE_MAILBOX =
  /^(gmail|googlemail|yahoo|outlook|hotmail|live|icloud|aol|proton(mail)?)\.com$/i;

/**
 * How a lender's sender is remembered: its domain, or the full address when the lender writes
 * from a free mailbox (gmail.com must never match every Gmail user).
 */
export function lenderKeyFor(email: string): string {
  const addr = email.trim().toLowerCase();
  const domain = domainOf(addr);
  return FREE_MAILBOX.test(domain) ? addr : domain;
}

/** A subject that reads like lender mail about a file, even from a sender we do not know. */
export function looksLikeLenderMail(
  subject: string,
  openMerchantNames: (string | null)[],
): boolean {
  return (
    /new deal submission|submission|approval|approved|declin|offer|stips?\b|funded|contract/i.test(
      subject,
    ) || subjectMentions(subject, openMerchantNames)
  );
}

const SUBMISSION_SUBJECT = /new deal submission\s*[-–:]\s*(.+?)\s*$/i;
const PREFIXES = /^\s*((re|fw|fwd)\s*:\s*)+/i;
const IS_REPLY = /^\s*((fw|fwd)\s*:\s*)*re\s*:/i;

/**
 * The merchant in a submission subject, wherever it sits:
 * "RE: Fwd: New Deal Submission - Joe's Pizza LLC" and lenders' own
 * "Decline: New Deal Submission - Joe's Pizza LLC" → "Joe's Pizza LLC" (or null).
 */
export function merchantFromSubject(subject: string): string | null {
  return SUBMISSION_SUBJECT.exec(subject.replace(PREFIXES, ""))?.[1] ?? null;
}

export function routeMessage(
  m: Pick<InboundEmail, "from" | "subject" | "labelIds">,
  ctx: { ownDomain: string; funders: FunderDomains[] },
): Route {
  const fromDomain = domainOf(m.from);
  const ours = m.labelIds.includes("SENT") || fromDomain === ctx.ownDomain.toLowerCase();
  if (ours) {
    // A submission, or a re-shop forwarded to more lenders ("Fwd: New Deal Submission - X");
    // the team's replies inside lender threads ("RE: …") are not new submissions.
    const isOriginal =
      !IS_REPLY.test(m.subject) && /^new deal submission/i.test(m.subject.replace(PREFIXES, ""));
    const merchant = isOriginal ? merchantFromSubject(m.subject) : null;
    return merchant ? { kind: "outbound_submission", merchantName: merchant } : { kind: "ignore" };
  }
  const funder = ctx.funders.find((f) => isLenderAddress(m.from, f.emailDomains));
  if (funder) return { kind: "funder", funderId: funder.id, funderName: funder.name };
  return { kind: "external" };
}

/** Lenders addressed by a hand-sent submission (To + CC), matched by domain, in order. */
export function fundersAddressed(
  m: Pick<InboundEmail, "to" | "cc">,
  funders: FunderDomains[],
): FunderDomains[] {
  const out: FunderDomains[] = [];
  for (const addr of [...m.to, ...m.cc]) {
    const f = funders.find((x) => isLenderAddress(addr, x.emailDomains));
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(llc|inc|corp|co|ltd|l\.l\.c|dba|d\/b\/a)\b\.?/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * How well a merchant name matches an email subject: the length of the phrase found, or 0.
 * Lenders shorten names ("ADVANCED CHIROPRACTIC A JIMMY WANG PRO C" for "... PROFESSIONAL
 * CORPORATION"), so a name of three or more words also matches on its first three words.
 * LLC/Inc and punctuation are ignored.
 */
export function mentionScore(subject: string, name: string | null): number {
  const s = ` ${norm(subject)} `;
  const k = name ? norm(name) : "";
  if (k.length < 3) return 0;
  if (s.includes(` ${k} `)) return k.length;
  const words = k.split(" ").filter(Boolean);
  if (words.length >= 3) {
    const head = words.slice(0, 3).join(" ");
    if (s.includes(` ${head}`)) return head.length;
    // "MONCADA CLEANING" for "Moncada Cleaning Services LLC": two distinctive words will do.
    const [w1, w2] = words;
    if (w1!.length >= 5 && w2!.length >= 5 && s.includes(` ${w1} ${w2} `))
      return w1!.length + w2!.length;
  }
  return 0;
}

/** True when a merchant name appears in an email subject (ignores LLC/Inc and punctuation). */
export function subjectMentions(subject: string, names: (string | null)[]): boolean {
  return names.some((n) => mentionScore(subject, n) > 0);
}

/** Of several candidates, the one whose name the subject matches best (longest phrase). */
export function bestMention<T>(
  subject: string,
  candidates: T[],
  namesOf: (c: T) => (string | null)[],
): T | null {
  let best: T | null = null;
  let bestScore = 0;
  for (const c of candidates) {
    const score = Math.max(...namesOf(c).map((n) => mentionScore(subject, n)), 0);
    if (score > bestScore) {
      best = c;
      bestScore = score;
    }
  }
  return best;
}
