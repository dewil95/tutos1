import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLlmClient } from "./factory";
import { FallbackLlmClient, shouldFallBack } from "./fallback";
import { AiOutputError, AiQuotaError, AiUnavailableError, type LlmClient } from "./llm";

const call = {
  job: "A8_INBOUND_PARSING" as const,
  promptVersion: "t",
  system: "s",
  user: [{ type: "text" as const, text: "u" }],
  schema: z.object({ answer: z.number() }),
  tier: "fast" as const,
  model: "gemini-3-flash-preview",
};

const fake = (impl: (input: unknown) => Promise<unknown>, provider: "gemini" | "anthropic") =>
  ({ provider, structured: vi.fn(impl) }) as unknown as LlmClient & {
    structured: ReturnType<typeof vi.fn>;
  };

describe("Gemini first, Claude when Gemini cannot", () => {
  afterEach(() => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.MCA_AI_PROVIDER;
  });

  it("hands a quota or key problem to Claude Haiku, by tier, dropping the Gemini model id", async () => {
    const gemini = fake(async () => {
      throw new AiQuotaError("quota", 60_000);
    }, "gemini");
    const claude = fake(async () => ({ data: { answer: 5 }, record: {}, raw: null }), "anthropic");
    const client = new FallbackLlmClient(gemini, claude);
    expect((await client.structured(call)).data).toEqual({ answer: 5 });
    expect(claude.structured).toHaveBeenCalledTimes(1);
    expect(claude.structured.mock.calls[0]![0]).toMatchObject({
      model: "claude-haiku-5-5",
      tier: "fast",
    });
    gemini.structured.mockImplementation(async () => {
      throw new AiUnavailableError("key rejected");
    });
    await client.structured(call);
    expect(claude.structured).toHaveBeenCalledTimes(2);
  });

  it("does not send bad input to the second model", async () => {
    const gemini = fake(async () => {
      throw new AiOutputError("schema", "raw");
    }, "gemini");
    const claude = fake(async () => ({ data: { answer: 5 }, record: {}, raw: null }), "anthropic");
    await expect(new FallbackLlmClient(gemini, claude).structured(call)).rejects.toBeInstanceOf(
      AiOutputError,
    );
    expect(claude.structured).not.toHaveBeenCalled();
    expect(shouldFallBack(new Error("503 Service Unavailable"))).toBe(true);
    expect(shouldFallBack(new Error("bad request"))).toBe(false);
  });

  it("is what the factory builds once an Anthropic key is present", () => {
    expect(createLlmClient()).not.toBeInstanceOf(FallbackLlmClient);
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    expect(createLlmClient()).toBeInstanceOf(FallbackLlmClient);
    expect(createLlmClient({ fallback: false })).not.toBeInstanceOf(FallbackLlmClient);
  });
});
