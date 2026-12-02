import { hashInput, type LlmClient } from "@mca/ai";
import { getPrisma, purgeTenant, type PrismaClient } from "@mca/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ReusingLlmClient } from "./aiReuse";
import { databaseReady } from "./testDb";

const schema = z.object({ answer: z.number() });
const call = {
  job: "A8_INBOUND_PARSING" as const,
  promptVersion: "reuse.v1",
  system: "sys",
  user: [{ type: "text" as const, text: "What is 2+3?" }],
  schema,
};

describe.runIf(await databaseReady())("reusing stored AI answers (SQLite)", () => {
  let prisma: PrismaClient;
  let tenantId: string;
  const inner = {
    provider: "gemini" as const,
    structured: vi.fn(async () => ({
      data: { answer: 99 },
      record: {} as never,
      raw: null,
    })),
  } as unknown as LlmClient & { structured: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    prisma = getPrisma();
    tenantId = (
      await prisma.tenant.create({ data: { name: "Reuse Test", slug: `reuse-${Date.now()}` } })
    ).id;
    await prisma.aiRun.create({
      data: {
        tenantId,
        job: call.job,
        promptVersion: call.promptVersion,
        model: "gemini-3.5-flash-lite",
        inputHash: hashInput([call.system, call.user, call.promptVersion]),
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.001,
        latencyMs: 300,
        output: { answer: 5 },
      },
    });
  });

  afterAll(async () => {
    await purgeTenant(prisma, tenantId);
  });

  it("answers the same input from the stored run, free, and records that it did", async () => {
    const client = new ReusingLlmClient(inner, prisma);
    const r = await client.structured({ ...call, tenantId });
    expect(r.data).toEqual({ answer: 5 });
    expect(r.record.model).toBe("reused:gemini-3.5-flash-lite");
    expect(r.record.costUsd).toBe(0);
    expect(inner.structured).not.toHaveBeenCalled();
    expect(await prisma.aiRun.count({ where: { tenantId, stopReason: "reused" } })).toBe(1);
  });

  it("calls the model for a different input, a different prompt version, or a masked job", async () => {
    const client = new ReusingLlmClient(inner, prisma);
    await client.structured({ ...call, tenantId, user: [{ type: "text", text: "What is 2+4?" }] });
    await client.structured({ ...call, tenantId, promptVersion: "reuse.v2" });
    await client.structured({ ...call, tenantId, redactForLog: (d) => d });
    expect(inner.structured).toHaveBeenCalledTimes(3);
  });
});
