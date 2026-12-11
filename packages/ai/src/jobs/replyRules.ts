import type { FunderReply } from "../schemas/funderReply";

/**
 * Lender emails a rule can read without the model: templated receipts, templated declines
 * and marketing blasts. Anything that may carry terms (offers, revised offers, stips,
 * contracts, funding) goes to the AI as before. A rule answers only when it is sure; when in
 * doubt it returns null and the model decides.
 */
export interface ReplyRuleInput {
  subject: string;
  body: string;
  from: string;
  knownFunderName?: string | null;
  merchantName?: string | null;
}

/** The newest message only: everything under a quoted-history marker is dropped. */
export function newestPart(body: string): string {
  const markers = [
    // "On <date> <name> <address>" often wraps, leaving "wrote:" on the next line.
    /\n\s*On [^\n]{3,160}(?:\n[^\n]{0,100})?\s*wrote:/i,
    /\n\s*From:\s.{0,200}\n/i,
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n\s*El [^\n]{3,160}(?:\n[^\n]{0,100})?\s*escribi/i,
    /\n\s*Sent from my /i,
    /\n>/,
  ];
  let cut = body.length;
  for (const m of markers) {
    const i = body.search(m);
    if (i >= 0 && i < cut) cut = i;
  }
  return body.slice(0, cut);
}

const MONEY = /\$\s?\d{1,3}(,\d{3})+|\$\s?\d{4,}|\b\d{1,3}k\b/i;
const FACTOR = /\b1\.[0-9]{2,3}\b/;
/** Words that mean the email may carry terms or asks: never decided by a rule. */
const TERMS =
  /\b(approv|offer|pricing|rate|factor|points?|pts|daily|weekly|payback|term|stips?|missing|need|please (send|provide)|docusign|decisionlogic|contract|funded|funding call|revised|updated)\b/i;

const ACK =
  /\b(submission received|file (is )?in review|we('ve| have) received your (submission|application|file|deal)|thank you for (submitting|your submission)|has been received|is being processed|under review|received and (is )?being (reviewed|processed)|application submission for .{3,120} with id \d+)\b/i;

const DECLINE =
  /\b(declined?|declination|decline notice|rejection notice|rejected|ineligible|not eligible|does not (meet|qualify)|do not (meet|qualify)|unable to (fund|proceed|move forward|approve)|not able to (fund|move forward|approve)|we (will|have to|are going to) pass|passing on|not a fit|cannot (fund|approve)|will not be (moving forward|able to))\b/i;

const MARKETING =
  /\b(unsubscribe|view (this|it) in (your )?browser|email preferences|manage (your )?subscription|webinar|newsletter|promo(tion)?|special (offer|pricing) for (all|every)|we('re| are) (open and )?funding|what we('re| are) funding|happy (holidays|thanksgiving)|black friday|cyber monday|referral bonus|iso (partners|update)|broker (update|bulletin)|product launch|now live)\b/i;

const REASON_RULES: [RegExp, FunderReply["declineCategory"]][] = [
  [
    /\b(low|minimum|insufficient|not enough|true) (monthly )?(revenue|deposits?|volume|sales)|revenue\b/i,
    "LOW_REVENUE",
  ],
  [/\b(bad|low|negative|weak) (daily |average |avg )?balances?|balances?\b/i, "BAD_BALANCES"],
  [/\b(declining|dropping|decreas\w+|drop in) (deposits|revenue|sales)/i, "DECLINING_DEPOSITS"],
  [
    /\b(too many|multiple|stack\w*|existing) (positions?|advances?)|positions?\b/i,
    "TOO_MANY_POSITIONS",
  ],
  [/\b(new|recent) (funding|advance)|mtd\b/i, "NEW_FUNDING_MTD"],
  [/\bindustr(y|ies)|restricted business|sic\b|naics\b/i, "INDUSTRY"],
  [/\b(restricted|black ?list\w*|prohibited) state|\bstate\b/i, "STATE"],
  [/\bdebt settlement|settlement company|relief\b/i, "DEBT_SETTLEMENT"],
  [/\btime in business|tib\b|too new|months in business/i, "TIME_IN_BUSINESS"],
];

function reasonFrom(text: string, funder: string | null | undefined): string | null {
  const m =
    /(?:reason(?: for decline)?s?|due to|because(?: of)?|ineligible\s*[-:–]|declined\s*[-:–]|dq\s*[-:–]|pass\w*\s*[-:–])\s*[:\-–]?\s*([^\n.;]{3,160})/i.exec(
      text,
    );
  if (!m) return null;
  let reason = m[1]!.trim();
  // "ineligible: MERCHANT - Industry" (Lendini): the reason is the last dash segment, unless
  // that segment is the lender itself ("... - Lendini" in the subject).
  if (reason.includes(" - ")) {
    const parts = reason.split(" - ").map((p) => p.trim());
    const last = parts[parts.length - 1]!;
    const first = (funder ?? "").split(/[\s/]/)[0]?.toLowerCase();
    if (first && last.toLowerCase().startsWith(first))
      return parts.length > 2 ? parts[parts.length - 2]! : null;
    reason = last;
  }
  return reason;
}

function categoryFor(reason: string | null): FunderReply["declineCategory"] {
  if (!reason) return "NO_REASON_GIVEN";
  for (const [re, cat] of REASON_RULES) if (re.test(reason)) return cat;
  return "OTHER";
}

function base(
  intent: FunderReply["intent"],
  summary: string,
  input: ReplyRuleInput,
  extra: Partial<FunderReply> = {},
): FunderReply {
  return {
    intent,
    isAutomated: true,
    merchantName: input.merchantName ?? null,
    funderName: input.knownFunderName ?? null,
    declineReasons: [],
    declineCategory: null,
    offers: [],
    offerBaseline: {
      approvalAmount: null,
      numberOfPayments: null,
      paymentFrequency: null,
      buyRate: null,
    },
    stips: [],
    questionsForBroker: [],
    links: [],
    funded: {
      amount: null,
      commissionAmount: null,
      clawbackDays: null,
      requiresConfirmationReply: false,
    },
    forwardedToAlternateFunder: null,
    offerInImage: false,
    summary: summary.slice(0, 300),
    confidence: 0.9,
    ...extra,
  };
}

/**
 * The reply, read by rules, or null when the model should look. Order matters: marketing
 * first (it mentions "offers" all the time), then templated declines, then receipts.
 */
export function classifyReplyByRules(input: ReplyRuleInput): FunderReply | null {
  const subject = input.subject.trim();
  const body = newestPart(input.body).trim();
  const head = body.slice(0, 1500);
  const text = `${subject}\n${head}`;
  const who = input.knownFunderName ?? "The lender";
  const file = input.merchantName ? ` for ${input.merchantName}` : "";
  const hasTerms = MONEY.test(text) || FACTOR.test(text) || TERMS.test(text);
  const aboutAFile = /new deal submission|submission|application|\bdeal\b/i.test(subject);

  // A renewal notice: the lender says the funded merchant can renew.
  if (/\b(eligible for renewal|renewal eligible|up for renewal|ready (for|to) renew)\b/i.test(text))
    return base(
      "OTHER",
      `${who}: ${input.merchantName ?? "the merchant"} is eligible for renewal.`,
      input,
    );

  // Marketing: a blast with no deal in the subject and no reply prefix.
  if (!aboutAFile && !/^\s*(re|fw|fwd)\s*:/i.test(subject) && MARKETING.test(text))
    return base("MARKETING", `${who}: a mailing, not about a file.`, input, { confidence: 0.85 });

  // Templated declines: the decision is in the subject or the first lines, no terms anywhere.
  if (DECLINE.test(subject) || DECLINE.test(head.slice(0, 400))) {
    if (hasTerms && !/\b(declin|ineligible|pass)/i.test(subject)) return null; // let the model weigh it
    const reason =
      reasonFrom(head, input.knownFunderName) ?? reasonFrom(subject, input.knownFunderName);
    const category = categoryFor(reason);
    return base(
      "DECLINED",
      reason ? `${who} declined${file}: ${reason}.` : `${who} declined${file}, no reason given.`,
      input,
      { declineReasons: reason ? [reason] : [], declineCategory: category },
    );
  }

  // Templated receipts: short, no terms, no asks.
  if (ACK.test(text) && !hasTerms && head.length < 1200)
    return base("ACKNOWLEDGED", `${who} acknowledged receipt of the submission${file}.`, input);

  return null;
}
