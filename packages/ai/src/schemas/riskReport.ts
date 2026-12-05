import { z } from "zod";

/**
 * Narrative half of the internal AI Risk Report. Scores, metrics and amounts are computed in code
 * and passed in; the model explains them, names the risks and drafts questions. Never sent to
 * lenders or merchants.
 *
 * The lengths below are asked for, not enforced here: models overshoot them, and a report with a
 * seventh risk is worth more than a failed job. trimNarrative cuts the answer to size instead.
 */
export const RISK_LIMITS = {
  headline: 160,
  summary: 900,
  topRisks: 6,
  riskTitle: 80,
  riskDetail: 300,
  mitigants: 5,
  questions: 6,
  line: 200,
  lenderStrategy: 500,
} as const;

export const RiskNarrativeSchema = z
  .object({
    headline: z
      .string()
      .describe("One line a closer can read in 3 seconds, at most 160 characters"),
    summary: z.string().describe("4-6 sentences for the team, factual, at most 900 characters"),
    topRisks: z
      .array(
        z
          .object({
            title: z.string().describe("At most 80 characters"),
            detail: z.string().describe("Cite the number from the facts; at most 300 characters"),
            severity: z.enum(["low", "medium", "high"]),
          })
          .strict(),
      )
      .describe("The 6 most important risks at most, most severe first"),
    mitigants: z.array(z.string()).describe("At most 5 strengths that offset the risks"),
    questionsForMerchant: z.array(z.string()).describe("At most 6 questions, most useful first"),
    lenderStrategy: z
      .string()
      .describe(
        "Which kind of lenders to send to first and why, using the ranked list given; at most 500 characters",
      ),
    confidence: z.number().min(0).max(1),
  })
  .strict();

export type RiskNarrative = z.infer<typeof RiskNarrativeSchema>;

/** Cuts text at a word, with an ellipsis, when it runs past the limit. */
function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The narrative cut to the sizes the report page is laid out for (the model lists the most important first). */
export function trimNarrative(n: RiskNarrative): RiskNarrative {
  const L = RISK_LIMITS;
  return {
    ...n,
    headline: clip(n.headline, L.headline),
    summary: clip(n.summary, L.summary),
    topRisks: n.topRisks.slice(0, L.topRisks).map((r) => ({
      ...r,
      title: clip(r.title, L.riskTitle),
      detail: clip(r.detail, L.riskDetail),
    })),
    mitigants: n.mitigants.slice(0, L.mitigants).map((m) => clip(m, L.line)),
    questionsForMerchant: n.questionsForMerchant.slice(0, L.questions).map((q) => clip(q, L.line)),
    lenderStrategy: clip(n.lenderStrategy, L.lenderStrategy),
  };
}
