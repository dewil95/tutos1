"use server";

import { createLlmClient, setModelOverrides } from "@mca/ai";
import { getPrisma, type Prisma } from "@mca/db";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { aiModelSettings } from "@/server/ai";
import { requireUser } from "@/server/auth";
import { inlineBudgetMs } from "@/server/env";
import { runDueJobs } from "@/server/jobs/runner";

const back = (params: Record<string, string>) => `/settings?${new URLSearchParams(params)}#ai`;

async function requireAdmin() {
  const user = await requireUser();
  if (user.role !== "ADMIN" && user.role !== "MANAGER") redirect("/settings");
  return user;
}

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{2,60}$/i;

/** A one-line structured call, the shape every job uses; the answer or Google's refusal. */
async function probe(model: string): Promise<string> {
  try {
    const client = createLlmClient();
    const r = await client.structured({
      job: "A8_INBOUND_PARSING",
      promptVersion: "probe",
      system: "Answer the question as JSON.",
      user: [{ type: "text", text: "What is 2 + 3? Put the number in `answer`." }],
      schema: z.object({ answer: z.number() }).strict(),
      model,
      effort: "low",
      maxTokens: 200,
    });
    return r.data.answer === 5 ? "works" : `answered ${JSON.stringify(r.data)}`;
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    const q = /limit: (\d+), model: ([\w.-]+), description: ([^.]+)/.exec(m);
    return q ? `${q[3]} (limit ${q[1]})` : m.replace(/\s+/g, " ").slice(0, 160);
  }
}

/** Saves the two model ids (empty = the app's default) and tries each once. */
export async function saveAiModels(form: FormData) {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const primary = String(form.get("primary") ?? "").trim();
  const fast = String(form.get("fast") ?? "").trim();
  for (const m of [primary, fast])
    if (m && !MODEL_ID.test(m)) redirect(back({ aiError: `"${m}" is not a model id.` }));
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: user.tenantId } });
  const settings = (tenant.settings ?? {}) as Record<string, unknown>;
  const models = { primary: primary || undefined, fast: fast || undefined };
  await prisma.tenant.update({
    where: { id: user.tenantId },
    data: {
      settings: JSON.parse(
        JSON.stringify({ ...settings, ai: { ...(settings.ai as object | undefined), models } }),
      ) as Prisma.InputJsonObject,
    },
  });
  setModelOverrides(aiModelSettings({ ai: { models } }));
  const [p, f] = await Promise.all([
    probe(primary || "default"),
    fast ? probe(fast) : Promise.resolve(null),
  ]);
  redirect(
    back({
      ai: `Saved. Primary (${primary || "default"}): ${p}.${fast ? ` Fast (${fast}): ${f}.` : ""}`,
    }),
  );
}

/** Jobs deferred by a quota wait run again now (the model may have changed). */
export async function runWaitingJobsNow() {
  const user = await requireAdmin();
  const prisma = getPrisma();
  const { count } = await prisma.job.updateMany({
    where: { tenantId: user.tenantId, status: "QUEUED", lastError: { not: null } },
    data: { runAt: new Date(), attempts: 0 },
  });
  after(() => runDueJobs(prisma, { budgetMs: inlineBudgetMs() }).then(() => undefined));
  redirect(back({ ai: `${count} waiting job(s) run again now; the rest follow every 2 minutes.` }));
}
