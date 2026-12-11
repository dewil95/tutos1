import type { FunderReply } from "../schemas/funderReply";

/**
 * Why a lender passed, read from the text of its decline, and the kind of reason it is.
 *
 * Learned from 1,318 real declines: templated notices put the reason on a line of its own under
 * a heading ("...for the following reason(s):", "Rejection Details:", "Reason"), and a reader
 * that stops at the heading keeps the heading. About one decline in five was stored that way.
 */

export type DeclineCategory = NonNullable<FunderReply["declineCategory"]>;

/** Plain words for each kind of reason, as shown to the team. */
export const DECLINE_CATEGORY_LABEL: Record<DeclineCategory, string> = {
  LOW_REVENUE: "Low revenue",
  BAD_BALANCES: "Low or negative balances",
  DECLINING_DEPOSITS: "Falling or uneven revenue",
  TOO_MANY_POSITIONS: "Too much existing debt",
  NEW_FUNDING_MTD: "Funded too recently",
  PAYMENT_HISTORY: "Defaults or missed payments",
  DOCUMENTS: "Statements or documents questioned",
  DEBT_SETTLEMENT: "Debt settlement",
  NO_MCA_HISTORY: "Needs an existing advance",
  DEAL_TOO_SMALL: "Deal too small",
  OVER_SHOPPED: "Shopped to too many lenders",
  INDUSTRY: "Industry",
  STATE: "State",
  TIME_IN_BUSINESS: "Time in business",
  CREDIT: "Credit",
  NO_REASON_GIVEN: "No reason given",
  OTHER: "Other",
};

/** First match wins: the order puts the more telling reason first when a line names several. */
const RULES: [RegExp, DeclineCategory][] = [
  [
    /\balter(ed)?\b|\bfraud|\btamper|\bfabricat|flagged the bank statements|inconsistent (business )?documents/i,
    "DOCUMENTS",
  ],
  [/\bdebt (settlement|consolidation|relief)|\bsettlement\b|\breverse\b/i, "DEBT_SETTLEMENT"],
  [
    /\bdefault|\bcollections?\b|stop(ped)? ?payments?|\bbounc|pay(ment)? (history|issues?)|slow pay|returning payments|debiting inconsistently|\bnyscef|\bjudge?ment|\blawsuit|\bliens?\b|datamerch|modified payment|around with payments|black ?list(ed)?,? (merchant|owner)/i,
    "PAYMENT_HISTORY",
  ],
  [
    /\b(declining|dropping|decreas\w+|drop in|inconsistent|uneven) (deposits|revenue|sales)/i,
    "DECLINING_DEPOSITS",
  ],
  [/\brev\b|\brevenue|\bdeposits?\b|\b(sales|monthly) volume|\bsales\b/i, "LOW_REVENUE"],
  [
    /\bsmall funding|(previous|prior|recent) funding[^.;]{0,20}\b(low|small)|low prev\w* funding|behind small|\btoo small\b|below (our )?minimum (funding|advance)/i,
    "DEAL_TOO_SMALL",
  ],
  [
    /\b(new|recent|recently) (funding|funded|advances?|mca)|\bmtd\b|waiting period|\d+ new (mca|advances?|positions?)|just funded|took \d+ deals/i,
    "NEW_FUNDING_MTD",
  ],
  [
    /\bno mca\b|mca history|no (prior|previous) (funding|advances?)|first[- ]position|\b1st pos/i,
    "NO_MCA_HISTORY",
  ],
  [
    /\bexcessive (submissions|(mca )?inquiries)|\binquiries\b|over ?shopped|\bshopped\b|duplicate (submission|file)|already (submitted|received)|another iso/i,
    "OVER_SHOPPED",
  ],
  [
    /\bbalances?\b|\bnegative\b|\bneg\b|\bledgers?\b|\boverdrafts?\b|\bod\b|\bnsfs?\b|\blow days\b|daily ending/i,
    "BAD_BALANCES",
  ],
  [
    /over ?leverag|\bleverage\b|\bdti\b|debt to revenue|overextended|\bstack|\bno room\b|\btight\b|\blvg\b|\blev\b|too many|multiple (positions?|advances?)|\bpositions?\b|\bexposure\b/i,
    "TOO_MANY_POSITIONS",
  ],
  [
    /\b(restricted|black ?list\w*|prohibited) state|\bstate\b|\b(texas|california|new york|florida)\b/i,
    "STATE",
  ],
  [
    /\bindustr(y|ies)|restricted business|\bsic\b|\bnaics\b|home[- ]based|not funding \w+ currently/i,
    "INDUSTRY",
  ],
  [
    /\btime in business|\btib\b|too new|months in business|less than \d+ (year|month)|start[- ]?up/i,
    "TIME_IN_BUSINESS",
  ],
  [/\bcredit\b|\bfico\b|\bscor(e|ing)\b/i, "CREDIT"],
];

/** The kind of reason: from the lender's words, whatever lender or reader they came from. */
export function declineCategoryFor(reason: string | string[] | null | undefined): DeclineCategory {
  const text = (Array.isArray(reason) ? reason.join("; ") : (reason ?? "")).replace(/_/g, " ");
  if (!text.trim() || isReasonLabel(text)) return "NO_REASON_GIVEN";
  for (const [re, cat] of RULES) if (re.test(text)) return cat;
  return "OTHER";
}

/** The reason without bullets, emphasis marks, or a leading "Decline:" / "Pass -". */
export function cleanReason(line: string): string {
  let s = line
    .replace(/&#0?39;/g, "'")
    .replace(/^[\s>*•·\-–]+/, "")
    .replace(/[\s*]+$/, "")
    .replace(/\*/g, "")
    .trim();
  for (let i = 0; i < 2; i++)
    s = s.replace(/^(declined?|decline reason|pass(ed)?|reason|dq)\s*[-:–]+\s*/i, "");
  return s
    .replace(/\s+/g, " ")
    .replace(/[\s.;:,]+$/, "")
    .trim();
}

const LABEL =
  /^(the|following|the following|(for )?(the |one or more of the )?following reasons?|reasons?( for decline)?|decline reasons?|rejection details|details|for decline|s|(lead|merchant|business|deal|file) name.*|unfortunately,? your submission has been declined|no reason( given| provided)?)$/i;

/** A heading or lead-in a careless reader kept in place of the reason ("...reason(s):"). */
export function isReasonLabel(text: string): boolean {
  const key = cleanReason(text)
    .replace(/\(s\)|\/s\b/gi, "s")
    .replace(/[^a-z0-9' ]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return key.length < 3 || LABEL.test(key);
}

const ANCHOR =
  /reason(?: for decline)?(?:\(s\)|\/s|s)?|rejection details|due to|because(?: of)?|ineligible\s*[-:–]|declined?\s*[-:–]|dq\s*[-:–]|pass\w*\s*[-:–]/i;
const CLOSER =
  /^(thank|thanks|we appreciate|we look forward|if you (feel|believe|have)|sincerely|best\b|regards|kind regards|for any questions|please (feel|reach|take)|underwriting team|©|-{4,}|_{4,}|on .{5,80} wrote:|from:)/i;
/** Letters only: "*Reason(s):*" becomes "Reasons". */
const bare = (l: string) =>
  l
    .replace(/\(s\)|\/s\b/gi, "s")
    .replace(/[^a-z ]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
/** A heading that says the reason follows: later lines count from the last of these. */
const REASON_HEADING = /^(decline )?reasons?( for decline)?s?$/i;

/**
 * Reasons printed under a heading, on lines of their own. Returns none when the reason sits on
 * the heading's own line (the caller's same-line reader has it) or when there is none to find.
 */
export function reasonsUnderHeading(text: string): string[] {
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = ANCHOR.exec(lines[i]!);
    if (!m) continue;
    const rest = lines[i]!.slice(m.index + m[0].length);
    if (!isReasonLabel(rest)) continue; // the reason is on this line
    const window = lines.slice(i + 1, i + 14);
    // "Rejection Details: / Lead Name: X / Reason: / <the reason>": start under the last heading.
    let from = 0;
    window.forEach((l, j) => {
      if (REASON_HEADING.test(bare(l))) from = j + 1;
    });
    const out: string[] = [];
    for (const raw of window.slice(from)) {
      const line = raw.trim();
      if (!line) {
        if (out.length) break;
        continue;
      }
      if (CLOSER.test(cleanReason(line)) || /^\[(image|cid):/i.test(line)) break;
      if (isReasonLabel(line)) continue;
      out.push(cleanReason(line).slice(0, 200));
      if (out.length === 3) break;
    }
    if (out.length) return out;
  }
  return [];
}
