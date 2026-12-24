import { appetiteSummary, type LenderRow } from "@/server/lenders";
import { earlierLine } from "@/server/bringBack";

/** One lender in "Ship the file": the tick, the fit, what the sheet says, where the email goes. */
export function LenderItem({
  row,
  checked,
  insight,
}: {
  row: LenderRow;
  checked: boolean;
  /** What this lender usually does with Ascend's files (offer, speed, decline reason). */
  insight?: string;
}) {
  const { funder: f, to, cc, problem, already, before, eligible, basis, score, reasons: all } = row;
  const appetite = appetiteSummary(f);
  const reasons = all.filter((r) => !appetite.includes(r));
  return (
    <li className={already || problem ? "disabled" : eligible ? "" : "outside"}>
      <div className="lender-head">
        <label>
          <input
            type="checkbox"
            name="funderIds"
            value={f.id}
            disabled={already || !!problem}
            defaultChecked={checked}
            data-recommended={!already && !problem && eligible ? "1" : undefined}
          />{" "}
          <strong>{f.name}</strong>
        </label>{" "}
        {!already && !problem ? (
          <span
            className={`score ${eligible ? "fit" : "nofit"}`}
            title={
              basis === "record"
                ? "Chance of an offer, from what this lender did with files like this one"
                : "Fit against the lender sheet, 0-100"
            }
          >
            {!eligible
              ? "outside appetite"
              : basis === "record"
                ? `${score}% chance`
                : `fit ${score}`}
          </span>
        ) : null}
        {already ? <span className="small muted"> already has this deal</span> : null}
        {problem ? <span className="small error"> {problem}</span> : null}
      </div>
      {appetite || (reasons.length && !already) ? (
        <div className="lender-meta small">
          {appetite ? <span className="appetite">{appetite}</span> : null}
          {appetite && reasons.length && !already ? " · " : ""}
          {reasons.length && !already ? (
            <span className={eligible ? "muted" : "warn"}>{reasons.join(" · ")}</span>
          ) : null}
        </div>
      ) : null}
      {insight && !already ? <div className="lender-meta small insight">{insight}</div> : null}
      {before.length && !already ? (
        <div className={`lender-meta small before ${before[0]!.outcome}`}>
          Last time: {earlierLine(before[0]!)}
          {before.length > 1 ? ` · ${before.length} rounds` : ""}
        </div>
      ) : null}
      {!problem ? (
        <div
          className="addr"
          title={`To: ${to.join(", ")}${cc.length ? ` · CC: ${cc.join(", ")}` : ""}`}
        >
          To: {to.join(", ")}
          {cc.length ? ` · CC: ${cc.join(", ")}` : ""}
        </div>
      ) : null}
    </li>
  );
}
