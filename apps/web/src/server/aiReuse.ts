import {
  hashInput,
  type AiJob,
  type AiRunRecord,
  type LlmClient,
  type StructuredCallInput,
  type StructuredCallResult,
} from "@mca/ai";
import { Prisma, type PrismaClient } from "@mca/db";
import type { z } from "zod";

/** Jobs whose answer depends on more than the input text, or is stored masked: always fresh. */
const NEVER_REUSE: AiJob[] = [
  "A5_APPLICATION_OCR",
  "A3_PRE_UNDERWRITING",
  "RISK_REPORT",
  "WHATSAPP_ANSWER",
  "A13_DEAL_DESK",
];
const MAX_AGE_MS = 90 * 86_400_000;

/**
 * The same input read twice (a retry after a crash, a re-match, a re-run) is answered from the
 * stored run instead of a new model call. The key is what the providers already record: the
 * prompt, the content (files by their bytes' hash) and the prompt version, so a changed prompt
 * or a changed file never matches. Masked outputs (applications) are never reused.
 */
export class ReusingLlmClient implements LlmClient {
  readonly provider: LlmClient["provider"];

  constructor(
    private readonly inner: LlmClient,
    private readonly prisma: PrismaClient,
  ) {
    this.provider = inner.provider;
  }

  async structured<T extends z.ZodType>(
    input: StructuredCallInput<T>,
  ): Promise<StructuredCallResult<z.output<T>>> {
    const reusable = !input.redactForLog && !NEVER_REUSE.includes(input.job);
    if (!reusable) return this.inner.structured(input);
    const inputHash = hashInput([input.system, input.user, input.promptVersion]);
    const prior = await this.prisma.aiRun.findFirst({
      where: {
        job: input.job,
        promptVersion: input.promptVersion,
        inputHash,
        error: null,
        NOT: { output: { equals: Prisma.AnyNull } },
        createdAt: { gt: new Date(Date.now() - MAX_AGE_MS) },
      },
      orderBy: { createdAt: "desc" },
      select: { model: true, output: true, effort: true },
    });
    const parsed = prior ? input.schema.safeParse(prior.output) : null;
    if (!prior || !parsed?.success) return this.inner.structured(input);

    const record: AiRunRecord = {
      job: input.job,
      promptVersion: input.promptVersion,
      provider: this.provider,
      model: `reused:${prior.model}`,
      effort: (prior.effort as AiRunRecord["effort"]) ?? null,
      inputHash,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      costUsd: 0,
      latencyMs: 0,
      stopReason: "reused",
      output: prior.output,
      error: null,
      tenantId: input.tenantId,
      dealId: input.dealId,
    };
    // On the record, for the cost report: a reused answer is a free run.
    await this.prisma.aiRun.create({
      data: {
        tenantId: input.tenantId ?? null,
        dealId: input.dealId ?? null,
        job: input.job,
        promptVersion: input.promptVersion,
        model: record.model,
        effort: record.effort,
        inputHash,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        latencyMs: 0,
        stopReason: "reused",
        output: prior.output as Prisma.InputJsonValue,
      },
    });
    return { data: parsed.data as z.output<T>, record, raw: null };
  }
}
