import { z } from "zod";
import {
  AiQuotaError,
  AiUnavailableError,
  type LlmClient,
  type StructuredCallInput,
  type StructuredCallResult,
} from "./llm";
import type { ModelTier, Provider } from "./models";

/** The Claude model used when Gemini cannot do the job; env can pick another. */
export function fallbackModelFor(tier: ModelTier): string {
  const env =
    tier === "primary"
      ? process.env.MCA_AI_FALLBACK_MODEL_PRIMARY
      : process.env.MCA_AI_FALLBACK_MODEL_FAST;
  return env || "claude-haiku-5-5";
}

/** Errors that mean "this provider cannot answer right now", not "this input is bad". */
export function shouldFallBack(err: unknown): boolean {
  if (err instanceof AiQuotaError || err instanceof AiUnavailableError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(503|529|UNAVAILABLE|overloaded|fetch failed|ECONNRESET|socket hang up)\b/i.test(msg);
}

/**
 * Gemini first; when it is out of quota, its key is rejected or it is down, the same call goes
 * to Claude (Haiku by default) so the CRM keeps reading. Bad input (schema failures, refusals)
 * is not retried elsewhere: the second model would fail the same way for more money.
 */
export class FallbackLlmClient implements LlmClient {
  readonly provider: Provider;

  constructor(
    private readonly first: LlmClient,
    private readonly second: LlmClient,
    private readonly secondModel: (tier: ModelTier) => string = fallbackModelFor,
  ) {
    this.provider = first.provider;
  }

  async structured<T extends z.ZodType>(
    input: StructuredCallInput<T>,
  ): Promise<StructuredCallResult<z.output<T>>> {
    try {
      return await this.first.structured(input);
    } catch (err) {
      if (!shouldFallBack(err)) throw err;
      console.warn(
        `[mca/ai] ${this.first.provider} could not answer (${err instanceof Error ? err.message.slice(0, 120) : String(err)}); using ${this.second.provider}`,
      );
      // The first provider's model id means nothing to the second: pick by tier.
      const { model: _ignored, ...rest } = input;
      return this.second.structured({ ...rest, model: this.secondModel(input.tier ?? "primary") });
    }
  }
}
