import type { AiRunSink, LlmClient } from "./llm";
import { currentProvider, type Provider } from "./models";
import { ClaudeClient } from "./providers/anthropic";
import { GeminiClient } from "./providers/gemini";
import { FallbackLlmClient } from "./fallback";

export interface CreateLlmClientOptions {
  /** Default true: Gemini falls back to Claude when an Anthropic key is set. */
  fallback?: boolean;
  sink?: AiRunSink;
  /** Defaults to MCA_AI_PROVIDER, which defaults to "gemini". */
  provider?: Provider;
}

/** The one place the app chooses a provider. */
export function createLlmClient(opts: CreateLlmClientOptions = {}): LlmClient {
  const provider = opts.provider ?? currentProvider();
  const sink = opts.sink ?? (() => undefined);
  if (provider === "anthropic") return new ClaudeClient({ sink, enableFallbacks: true });
  const gemini = new GeminiClient({ sink });
  // With an Anthropic key on the server, Claude takes the call when Gemini cannot answer.
  if (opts.fallback === false || !process.env.ANTHROPIC_API_KEY) return gemini;
  return new FallbackLlmClient(gemini, new ClaudeClient({ sink, enableFallbacks: true }));
}

/** Name of the env var holding the key for the active provider (for health checks). */
export function apiKeyEnvVar(provider: Provider = currentProvider()): string {
  return provider === "anthropic" ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY";
}
