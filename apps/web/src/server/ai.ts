import { createLlmClient, setModelOverrides, type AiRunRecord, type LlmClient } from "@mca/ai";
import type { PrismaClient } from "@mca/db";
import { ReusingLlmClient } from "./aiReuse";

/** The model ids saved in Settings (Tenant.settings.ai.models), if any. */
export function aiModelSettings(settings: unknown): { primary?: string; fast?: string } {
  const m = (settings as { ai?: { models?: { primary?: string; fast?: string } } } | null)?.ai
    ?.models;
  return { primary: m?.primary || undefined, fast: m?.fast || undefined };
}

/**
 * Applies the models chosen in Settings to this process. Called before jobs run, so a choice
 * made on the site holds after a restart too (there is one tenant per install).
 */
export async function syncModelOverrides(prisma: PrismaClient): Promise<void> {
  const tenant = await prisma.tenant.findFirst({ select: { settings: true } });
  setModelOverrides(aiModelSettings(tenant?.settings));
}

/** Persists every model call (Gemini by default) to the AiRun table for cost and eval reporting. */
export function aiRunSink(prisma: PrismaClient) {
  return async (r: AiRunRecord) => {
    await prisma.aiRun.create({
      data: {
        tenantId: r.tenantId ?? null,
        dealId: r.dealId ?? null,
        job: r.job,
        promptVersion: r.promptVersion,
        // Model ids are provider-specific (gemini-… / claude-…), so the provider is implied.
        model: r.model,
        effort: r.effort,
        inputHash: r.inputHash,
        inputTokens: r.usage.inputTokens,
        outputTokens: r.usage.outputTokens,
        cacheReadTokens: r.usage.cacheReadTokens,
        cacheWriteTokens: r.usage.cacheWriteTokens,
        costUsd: r.costUsd,
        latencyMs: r.latencyMs,
        stopReason: r.stopReason,
        output: r.output === null || r.output === undefined ? undefined : (r.output as object),
        error: r.error,
      },
    });
  };
}

export function llmClient(prisma: PrismaClient): LlmClient {
  // Same input again (retry, re-match, re-run): the stored answer, no model call.
  return new ReusingLlmClient(createLlmClient({ sink: aiRunSink(prisma) }), prisma);
}
