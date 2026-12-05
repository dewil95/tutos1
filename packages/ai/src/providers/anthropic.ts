import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import {
  AiOutputError,
  AiQuotaError,
  AiRefusalError,
  AiUnavailableError,
  ZERO_USAGE,
  hashInput,
  stripSchemaKeys,
  type AiRunRecord,
  type AiRunSink,
  type ContentPart,
  type LlmClient,
  type StructuredCallInput,
  type StructuredCallResult,
} from "../llm";
import { estimateCostUsd, modelFor, type TokenUsage } from "../models";

/** Beta flag for the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * An explicit request timeout: without one the SDK refuses non-streaming calls that allow a
 * long answer (statement reading allows 32k tokens) with "Streaming is required".
 */
const LONG_REQUEST_MS = 10 * 60_000;

/** JSON-schema keywords Claude's structured output rejects ("property 'maxItems' is not supported"). */
const CLAUDE_DROP_KEYS = new Set([
  "$schema",
  "$id",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
]);

export interface ClaudeClientOptions {
  anthropic?: Anthropic;
  sink?: AiRunSink;
  /** Default false: fallbacks need the beta header; set true in prod on the Claude API. */
  enableFallbacks?: boolean;
}

function toAnthropicBlocks(parts: ContentPart[]): Anthropic.Beta.BetaContentBlockParam[] {
  return parts.map((p) =>
    p.type === "text"
      ? { type: "text", text: p.text }
      : {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: p.data.toString("base64"),
          },
          ...(p.title ? { title: p.title } : {}),
        },
  );
}

/**
 * Alternative LlmClient on the Anthropic Claude API (MCA_AI_PROVIDER=anthropic). Same contract
 * as GeminiClient: Zod-validated structured output, AiRun record per call, typed errors.
 */
export class ClaudeClient implements LlmClient {
  readonly provider = "anthropic" as const;
  private readonly anthropic: Anthropic;
  private readonly sink: AiRunSink;
  private readonly enableFallbacks: boolean;

  constructor(opts: ClaudeClientOptions = {}) {
    this.anthropic = opts.anthropic ?? new Anthropic();
    this.sink = opts.sink ?? (() => undefined);
    this.enableFallbacks = opts.enableFallbacks ?? false;
  }

  async structured<T extends z.ZodType>(
    input: StructuredCallInput<T>,
  ): Promise<StructuredCallResult<z.output<T>>> {
    const model = input.model ?? modelFor("anthropic", input.tier ?? "primary");
    const effort = input.effort ?? "medium";
    const started = Date.now();
    const inputHash = hashInput([input.system, input.user, input.promptVersion]);
    // Claude's structured output takes the shape (types, enums, required, no extra keys) but
    // refuses value constraints; those still hold, because the answer is parsed with the zod
    // schema below.
    const jsonSchema = stripSchemaKeys(
      z.toJSONSchema(input.schema, { target: "draft-2020-12" }),
      CLAUDE_DROP_KEYS,
    );
    const base = {
      job: input.job,
      promptVersion: input.promptVersion,
      provider: this.provider,
      effort,
      inputHash,
      tenantId: input.tenantId,
      dealId: input.dealId,
    };

    const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
      model,
      max_tokens: input.maxTokens ?? 16_000,
      system: [
        { type: "text", text: input.system, cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [{ role: "user", content: toAnthropicBlocks(input.user) }],
      output_config: {
        effort,
        format: { type: "json_schema", schema: jsonSchema as Record<string, unknown> },
      },
    };

    let raw: Anthropic.Beta.BetaMessage;
    try {
      raw = this.enableFallbacks
        ? await this.anthropic.beta.messages.create(
            {
              ...params,
              betas: [FALLBACK_BETA],
              fallbacks: "default",
            } as Anthropic.Beta.MessageCreateParamsNonStreaming,
            { timeout: LONG_REQUEST_MS },
          )
        : await this.anthropic.beta.messages.create(params, { timeout: LONG_REQUEST_MS });
    } catch (err) {
      await this.sink({
        ...base,
        model,
        usage: ZERO_USAGE,
        costUsd: 0,
        latencyMs: Date.now() - started,
        stopReason: null,
        output: null,
        error: describeAnthropicError(err),
      });
      // Same classes as the Gemini client, so the job runner treats both providers alike:
      // a bad key fails at once; a rate limit or an overloaded API is waited out.
      if (
        err instanceof Anthropic.AuthenticationError ||
        err instanceof Anthropic.PermissionDeniedError
      )
        throw new AiUnavailableError(describeAnthropicError(err));
      if (
        err instanceof Anthropic.RateLimitError ||
        (err instanceof Anthropic.APIError && err.status === 529)
      )
        throw new AiQuotaError(describeAnthropicError(err), anthropicRetryAfterMs(err));
      throw err;
    }

    const usage: TokenUsage = {
      inputTokens: raw.usage.input_tokens,
      outputTokens: raw.usage.output_tokens,
      cacheReadTokens: raw.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: raw.usage.cache_creation_input_tokens ?? 0,
    };
    const record: AiRunRecord = {
      ...base,
      model: raw.model,
      usage,
      costUsd: estimateCostUsd(raw.model, usage),
      latencyMs: Date.now() - started,
      stopReason: raw.stop_reason,
      output: null,
      error: null,
    };

    if (raw.stop_reason === "refusal") {
      const details = raw.stop_details;
      const category = details && "category" in details ? (details.category ?? null) : null;
      const explanation =
        details && "explanation" in details ? (details.explanation ?? null) : null;
      record.error = `refusal:${category ?? "unknown"}`;
      await this.sink(record);
      throw new AiRefusalError(category, explanation);
    }
    if (raw.stop_reason === "max_tokens") {
      record.error = "max_tokens";
      await this.sink(record);
      throw new AiOutputError("output truncated at max_tokens; raise maxTokens", "");
    }

    const text = raw.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

    let parsed: z.output<T>;
    try {
      parsed = input.schema.parse(JSON.parse(text));
    } catch (err) {
      record.error = `invalid_output: ${describeAnthropicError(err)}`;
      await this.sink(record);
      throw new AiOutputError(
        `structured output failed validation: ${describeAnthropicError(err)}`,
        text,
      );
    }

    record.output = input.redactForLog ? input.redactForLog(parsed) : parsed;
    await this.sink(record);
    return { data: parsed, record, raw };
  }
}

/** The wait the API asks for (retry-after header, seconds), else 30 s. */
export function anthropicRetryAfterMs(err: unknown): number {
  const headers = (
    err as { headers?: Record<string, string> | { get?: (k: string) => string | null } }
  ).headers;
  const raw =
    headers && typeof (headers as { get?: unknown }).get === "function"
      ? (headers as { get: (k: string) => string | null }).get("retry-after")
      : ((headers as Record<string, string> | undefined)?.["retry-after"] ?? null);
  const secs = raw ? Number(raw) : NaN;
  return Number.isFinite(secs) && secs > 0 ? Math.ceil(secs * 1000) : 30_000;
}

export function describeAnthropicError(err: unknown): string {
  if (err instanceof Anthropic.RateLimitError) return `rate_limited: ${err.message}`;
  if (err instanceof Anthropic.AuthenticationError) return `auth: ${err.message}`;
  if (err instanceof Anthropic.BadRequestError) return `bad_request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return `connection: ${err.message}`;
  if (err instanceof Anthropic.APIError) return `api_${err.status}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}
