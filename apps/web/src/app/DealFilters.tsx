"use client";

import { useRef } from "react";

/** Search, rep and "quiet only" for the deals list; each change reloads the list at once. */
export function DealFilters({
  q,
  rep,
  quiet,
  reps,
  keep,
  clearHref,
}: {
  q: string;
  rep: string;
  quiet: boolean;
  reps: { id: string; name: string }[];
  /** Other query parameters to carry along (stage, sort, dir). */
  keep: Record<string, string>;
  clearHref: string;
}) {
  const form = useRef<HTMLFormElement>(null);
  const submit = () => form.current?.requestSubmit();
  const active = q !== "" || rep !== "" || quiet;
  return (
    <form ref={form} method="get" action="/" className="filters" role="search">
      {Object.entries(keep).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <input
        type="search"
        name="q"
        defaultValue={q}
        placeholder="Search business"
        aria-label="Search business"
        autoComplete="off"
        onBlur={(e) => {
          if (e.currentTarget.value.trim() !== q) submit();
        }}
      />
      <select name="rep" defaultValue={rep} aria-label="Rep" onChange={submit}>
        <option value="">All reps</option>
        <option value="none">Unassigned</option>
        {reps.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      <label className="check">
        <input type="checkbox" name="quiet" value="1" defaultChecked={quiet} onChange={submit} />
        Quiet only
      </label>
      <button type="submit" className="link">
        Apply
      </button>
      {active ? (
        <a className="small muted" href={clearHref}>
          Clear
        </a>
      ) : null}
    </form>
  );
}
