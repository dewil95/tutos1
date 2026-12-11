"use server";

import { getPrisma, syncFunders } from "@mca/db";
import { after } from "next/server";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth";
import { inlineBudgetMs } from "@/server/env";
import { runDueJobs } from "@/server/jobs/runner";
import { rereadReplies } from "@/server/reread";

/**
 * Brings the lender directory up to date with the roster bundled in the app
 * (docs/funder-appetite-matrix.csv): addresses, minimums, states, positions, industries.
 * Adds lenders that are new on the roster and retires those taken off it; never deletes one.
 */
export async function updateLendersFromRoster() {
  const user = await requireUser();
  if (user.role !== "ADMIN" && user.role !== "MANAGER") redirect("/settings");
  const r = await syncFunders(getPrisma(), user.tenantId);
  redirect(
    `/settings?${new URLSearchParams({
      lenders: `Lenders updated from the roster: ${r.added} added, ${r.updated} updated, ${r.retired} retired.`,
    })}`,
  );
}

/**
 * Applies today's reading rules to the lender replies already read: finds offers that were
 * missed and removes offers that were only a copy of the quoted history. No AI call for that
 * part; replies whose offer may be a picture in the body are queued for the AI.
 */
export async function rereadLenderReplies() {
  const user = await requireUser();
  if (user.role !== "ADMIN" && user.role !== "MANAGER") redirect("/settings");
  const prisma = getPrisma();
  const r = await rereadReplies(prisma, user.tenantId);
  if (r.pictures)
    after(() =>
      runDueJobs(prisma, { budgetMs: inlineBudgetMs(), types: ["PARSE_REPLY"] }).then(
        () => undefined,
      ),
    );
  redirect(
    `/settings?${new URLSearchParams({
      lenders:
        `Re-read ${r.checked} lender replies: ${r.offersFound} missed offers found, ` +
        `${r.copiesRemoved} copied offers removed, ${r.reasonsFixed} decline reasons corrected, ${r.changed} changed in all.` +
        (r.pictures
          ? ` ${r.pictures} with a picture in the email are being checked now; any offer found shows on its deal in a few minutes.`
          : ""),
    })}`,
  );
}
