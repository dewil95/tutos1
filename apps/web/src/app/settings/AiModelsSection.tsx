import { currentProvider, fallbackModelFor, modelFor } from "@mca/ai";
import { getPrisma } from "@mca/db";
import { aiModelSettings } from "@/server/ai";
import { runWaitingJobsNow, saveAiModels } from "./aiModelActions";

/**
 * Which Gemini models do the work. The primary one reads applications and statements and
 * writes risk reports; the fast one reads lender replies. Google's quota is per model, so when
 * one is used up another keeps the CRM going.
 */
export async function AiModelsSection({
  tenantId,
  canEdit,
  flash,
}: {
  tenantId: string;
  canEdit: boolean;
  flash: { ok?: string; error?: string };
}) {
  const tenant = await getPrisma().tenant.findUniqueOrThrow({ where: { id: tenantId } });
  const saved = aiModelSettings(tenant.settings);
  const provider = currentProvider();
  return (
    <section className="panel" id="ai">
      <h2>AI models</h2>
      <p className="small muted">
        The primary model reads applications and bank statements and writes the risk report; the
        fast one reads lender replies. Google&apos;s free quota is per model, so when one is used up
        (&quot;AI quota used up&quot; in Background work), switch to another. Leave a box empty for
        the app&apos;s default.
      </p>
      {flash.ok ? <p className="notice ok">{flash.ok}</p> : null}
      {flash.error ? <p className="notice error">{flash.error}</p> : null}
      <p className="small">
        In use now: primary <code>{modelFor(provider, "primary")}</code> · fast{" "}
        <code>{modelFor(provider, "fast")}</code>
        {provider === "gemini" ? (
          <>
            {" "}
            · when Gemini cannot answer (quota, key, outage):{" "}
            {process.env.ANTHROPIC_API_KEY ? (
              <>
                Claude <code>{fallbackModelFor("primary")}</code> takes over
              </>
            ) : (
              <strong>no fallback (set ANTHROPIC_API_KEY on the server)</strong>
            )}
          </>
        ) : null}
      </p>
      {canEdit ? (
        <>
          <form action={saveAiModels} className="row">
            <label className="field">
              Primary
              <input
                name="primary"
                defaultValue={saved.primary ?? ""}
                placeholder="gemini-3.5-flash"
              />
            </label>
            <label className="field">
              Fast
              <input
                name="fast"
                defaultValue={saved.fast ?? ""}
                placeholder="gemini-3.5-flash-lite"
              />
            </label>
            <button type="submit">Save and test</button>
          </form>
          <form action={runWaitingJobsNow} className="row small">
            <button type="submit">Run the waiting jobs now</button>
            <span className="muted">
              Jobs paused by a quota wait try again at once with the models above.
            </span>
          </form>
        </>
      ) : null}
    </section>
  );
}
