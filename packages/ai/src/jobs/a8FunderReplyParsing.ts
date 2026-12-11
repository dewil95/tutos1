import { pdfBlock, textBlock, type StructuredCallResult, type LlmClient } from "../llm";

import { FunderReplySchema, type FunderReply, type OfferOption } from "../schemas/funderReply";
import { describeOffer, guardReply, splitReply } from "./replyGuard";

export const A8_PROMPT_VERSION = "a8.v5";

export const A8_SYSTEM = `You classify emails that MCA funders send back to a broker (ISO) about a submitted deal, and extract the structured facts. You receive the subject, sender, and plain-text body, and sometimes the files attached to the email (offer sheets, approval grids, pictures of a grid) as PDFs. Produce JSON per the schema.

Reading the email:
- The body comes in parts. NEWEST MESSAGE is what the lender just wrote: classify that. EARLIER MESSAGES is the quoted history under it, there only as context; it can hold other lenders' replies (several lenders answer in the same thread when the broker sent the file by BCC) and the broker's own lines. LAST OFFER, when present, is what this lender already offered on this file.
- Offers come from the newest message or its attached files, never from the earlier messages. A chase with no terms of its own ("What's needed here team?", "Any updates on this offer?", "In competition, first to sign docs wins!", "Let's fund", "REQ DOCS") is FOLLOW_UP with an empty offers list, even though the offer it chases is quoted below. "Docs out", "calling for FC", "funded" keep their own intent, also with an empty offers list.
- The one exception is a short change to the earlier offer: "50 days max", "would do 3" (= $3,000), "1.50 10%", "40 days", "9 weeks", "20 weeks approved", "weekly is also approved". That is OFFER_REVISED and you give the complete offer: LAST OFFER (or, without one, this lender's own most recent offer in the earlier messages) with the stated change applied; payback and payment stay null unless the message restates them. With no earlier offer to complete, give only what the message states. The amount is never 0: when no amount is known, give no row.
- The decision can be in the subject: "Decline: New Deal Submission - X", "Decline Notice: X", "RE: Declined - X" → DECLINED; "On Hold: ..." with a "Determination: need ..." → STIP_REQUEST.
- Ignore boilerplate: signatures, disclaimers, standing policy text (early-payoff discounts, origination policy, clawback terms in a signature) and generic lists such as "COMMON DECLINE REASONS" printed under the real "REASON FOR DECLINE". Copy only the reason that applies to this file.
- The broker's own negotiation lines quoted in the email ("can we match 35k 75 days?") are not offers.
- Attached files are part of the reply: read every option row from an attached offer sheet or picture exactly as you would from the body.
- If the lender says the offer is attached or only in a portal/HTML link and the numbers are in neither the text nor an attached file, set offerInImage=true and do not invent numbers.

Intent rules:
- ACKNOWLEDGED: templated receipt ("SUBMISSION RECEIVED", "FILE IN REVIEW", "Thank you for submitting your deal. We have received your submission"), even when it arrives as a new thread.
- IN_REVIEW: a human or system says the file is moving forward without a decision ("moving to final review", "management will review Monday", "we're open and funding, update later today").
- DECLINED: any pass/decline. Copy each reason verbatim into declineReasons (the reason itself, never the heading above it such as "the following reason(s):", "Rejection Details:" or "Reason"; when the reason is on the line under such a heading, take that line) and pick the closest declineCategory. "Does not meet minimum true revenue" → LOW_REVENUE; "bad balances"/"low balances" → BAD_BALANCES; "declining deposits"/"big drop in rev" → DECLINING_DEPOSITS; "multiple advances"/"too many positions" → TOO_MANY_POSITIONS; "took new funding in MTD"/"3 new MCA within 45 days"/"30-day post-funding waiting period" → NEW_FUNDING_MTD; "default"/"collections"/"bounced or stopped payments"/"NYSCEF" → PAYMENT_HISTORY; "pass no mca"/"minimum 2 months MCA history"/"cannot offer a first position" → NO_MCA_HISTORY; "small funding"/"low previous funding" → DEAL_TOO_SMALL; "excessive submissions"/"excessive MCA inquiries" → OVER_SHOPPED; "credit history"/"FICO" → CREDIT; "altered statements"/"inconsistent documents" → DOCUMENTS; "Black list, State - X" → STATE; "in debt settlement" → DEBT_SETTLEMENT. A decline with no reason → NO_REASON_GIVEN.
- APPROVED: an approval, offer, or pricing. Parse EVERY option row. Known formats:
  (a) Grid: "Approval amount $X / Number of payments N / Repayment Daily" then rows "payment rate commission points" — each row is an option; buyRate = the 0-point row's rate; approvalAmount = X.
  (b) Table with columns per term: "PURCHASE PRICE | RTR | Origination fee % | Origination fee $ | UCC | Wire | NET FUNDING AMOUNT | DAILY PAYMENT | Term (business days) | Broker's fee % | Broker's fee $" — one option per column; termDays = business days; commissionPoints = broker's fee %.
  (c) List: "15K 40 Days" then rows "factor fee% pts" — amount and term apply to every row; originationFeePct = fee%.
  (d) Short form: "Funding $X / Rate 1.50 / Daily $Y / Payback $Z / Term N days".
  (e) Block: "OFFER: $X / FEES: $F / NET FUNDING: $N / DAILY PAYMENTS: N / Factor/Daily/Commission: 1.499 - $P per day. 9%".
  (f) Labeled single offer: "APPROVAL ADVANCE $X RATE 1.50 PAYBACK $Y DAILY $Z # OF PAYMENTS N", "AMOUNT / TERM: 60 Business Days / PAYMENT / RATE", or an HTML card "Approval Amount / Term: 45 DAYS / Payment: $166.67 DAILY / Commission: 12 Points" whose factor may only appear in the notes.
  (g) Shorthand: "10k/65d" = $10,000 over 65 days; "5k 45p" = 45 payments; "25k 1.499 19 weeks" = factor 1.499, 19 weekly payments; "20K, 50 DAYS MAX OFFER"; "12K 50 Days" then factor/fee/points rows. "k" means thousands, and an amount under 1,000 is thousands too: "$12 @ 25 weeks" = $12,000 over 25 weekly payments. "20K 599 daily" = $20,000 with a $599 daily payment; "Offer: $20k, 13w" = 13 weekly payments. When no factor is given, factorRate is null — never guess one; an early-payoff discount ("a Rate as low as 1.14 if paid in full within 14 days") is not the factor.
  (h) Portal pre-approval: "Maximum advance $X … term … Total payback … Daily … Buy rate 1.38 … Upsell … Origination fee".
  (i) Reverse/consolidation offers are still offers; a later "ignore previous offer" / "that was a mistake" with new numbers is OFFER_REVISED, without new numbers it is OTHER.
- OFFER_REVISED: same as APPROVED but the text says revised/updated/reduced ("Revised offer due to recent funding", "Updated offer").
- An approval that also lists what the lender needs is APPROVED, not STIP_REQUEST: "Approval Notice / Pending final verification / Approved Amount $20,000.00 / Daily Payment / Term 30 Days / Documentation Required: Government ID, voided check" → one offer row (amount 20000, 30 days, daily; payment null when the email leaves it blank) and the documents in stips.
- Terms followed by a remark are still an offer: "$50k @ 26 weeks competing here", "$40k @ 22 weeks / Pending A/R" → APPROVED with the row.
- STIP_REQUEST: the funder needs something and gives no terms: missing statements, MTD, merchant phone, voided check, an explanation ("Where is payments to expansion?"), or a portal "missing items" notice. List each item in stips.
- CONTRACT_SENT / CONTRACT_SIGNED: "Contract Has Been Sent", "Docs sent", "Contract Has Been Signed", "CONTRACT SIGNED:". Capture DecisionLogic or DocuSign links.
- FUNDING_CALL: funding call scheduled or completed ("will call for FC", "FC complete").
- FUNDED: "DEAL FUNDED", "the deal below was funded". Extract amount, commission, clawback days and whether the broker must reply to confirm.
- FOLLOW_UP: funder chasing the broker about an outstanding offer ("How is our offer?", "what do you need to get this closed?", "Deal is in competition, first to sign docs wins").
- MARKETING: program blasts not tied to a deal.
- forwardedToAlternateFunder: set when the funder says it passed the file to another funder for pricing (e.g. "Rather than decline it, we have forwarded it to Fundzilla for alternative pricing"). That is not a decline: use IN_REVIEW unless the same message also gives a decision.
Numbers: strip $ and commas; "1.499" is a factor; "9%" after a factor row is commission points. Never invent rows that are not in the text. Set isAutomated=true for templated/portal messages and auto-acks.`;

export interface A8Input {
  subject: string;
  from: string;
  body: string;
  /** Known funder name if the sender domain is already mapped; helps disambiguation. */
  knownFunderName?: string | null;
  /** Files attached to the email, already as PDFs (pictures converted), small ones only. */
  attachments?: { fileName: string; data: Buffer }[];
  /** The offer this lender already gave on this file: completes "50 days max" or "would do 3". */
  previousOffer?: OfferOption[] | null;
  tenantId?: string;
  dealId?: string;
}

export async function runFunderReplyParsing(
  client: LlmClient,
  input: A8Input,
): Promise<StructuredCallResult<FunderReply>> {
  const header =
    `From: ${input.from}\nSubject: ${input.subject}` +
    (input.knownFunderName ? `\nKnown funder: ${input.knownFunderName}` : "");
  const { newest, quoted } = splitReply(input.body);
  const parts =
    `--- NEWEST MESSAGE ---\n${newest.trim()}` +
    (quoted.trim()
      ? `\n\n--- EARLIER MESSAGES (context only) ---\n${quoted.trim().slice(0, 8_000)}`
      : "") +
    (input.previousOffer?.length
      ? `\n\n--- LAST OFFER FROM THIS LENDER ON THIS FILE ---\n${describeOffer(input.previousOffer)}`
      : "");
  const result = await client.structured({
    job: "A8_INBOUND_PARSING",
    promptVersion: A8_PROMPT_VERSION,
    system: A8_SYSTEM,
    user: [
      textBlock(`${header}\n\n${parts}`),
      ...(input.attachments ?? []).map((a) => pdfBlock(a.data, a.fileName)),
    ],
    schema: FunderReplySchema,
    // High-volume (every funder email): fast tier. Offers are re-checked by a human on the
    // confirm screen before they become Offer rows, so a cheaper model is acceptable here.
    tier: "fast",
    effort: "low",
    maxTokens: 8_000,
    tenantId: input.tenantId,
    dealId: input.dealId,
  });
  // What the model read, checked by rules learned from real misreads (replyGuard.ts).
  const { reply } = guardReply(result.data, {
    subject: input.subject,
    body: input.body,
    attachments: input.attachments?.length ?? 0,
    previousOffer: input.previousOffer,
  });
  return { ...result, data: reply };
}
