"use client";

import { useRef } from "react";

export interface DealFilterValues {
  q: string;
  rep: string;
  grade: string;
  amount: string;
  /** "only", "hide" or "": businesses in default with a funder. */
  inDefault: string;
  quiet: boolean;
  offer: boolean;
  back: boolean;
  attention: boolean;
}

/**
 * The deals list's filters as a row of pills: each change reloads the list at once, a filter
 * that is on is lit, and Clear drops them all.
 */
export function DealFilters({
  values,
  reps,
  amounts,
  keep,
  clearHref,
}: {
  values: DealFilterValues;
  reps: { id: string; name: string }[];
  amounts: { key: string; label: string }[];
  /** Other query parameters to carry along (stage, sort, dir, test). */
  keep: Record<string, string>;
  clearHref: string;
}) {
  const form = useRef<HTMLFormElement>(null);
  const submit = () => form.current?.requestSubmit();
  const v = values;
  const active =
    v.q !== "" ||
    v.rep !== "" ||
    v.grade !== "" ||
    v.amount !== "" ||
    v.inDefault !== "" ||
    v.quiet ||
    v.offer ||
    v.back;
  const toggle = (name: string, on: boolean, label: string) => (
    <label className={`pill-filter ${on ? "on" : ""}`}>
      <input type="checkbox" name={name} value="1" defaultChecked={on} onChange={submit} />
      {label}
    </label>
  );
  return (
    <form ref={form} method="get" action="/" className="filters" role="search">
      {Object.entries(keep).map(([k, value]) => (
        <input key={k} type="hidden" name={k} value={value} />
      ))}
      {v.attention ? <input type="hidden" name="attention" value="1" /> : null}
      <input
        type="search"
        name="q"
        defaultValue={v.q}
        placeholder="Search business"
        aria-label="Search business"
        autoComplete="off"
        onBlur={(e) => {
          if (e.currentTarget.value.trim() !== v.q) submit();
        }}
      />
      <select
        name="rep"
        defaultValue={v.rep}
        aria-label="Rep"
        onChange={submit}
        className={`pill-filter ${v.rep ? "on" : ""}`}
      >
        <option value="">Rep</option>
        <option value="none">Unassigned</option>
        {reps.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      <select
        name="grade"
        defaultValue={v.grade}
        aria-label="Grade"
        onChange={submit}
        className={`pill-filter ${v.grade ? "on" : ""}`}
      >
        <option value="">Grade</option>
        {["A", "B", "C", "D"].map((g) => (
          <option key={g} value={g}>
            Grade {g}
          </option>
        ))}
      </select>
      <select
        name="amount"
        defaultValue={v.amount}
        aria-label="Requested amount"
        onChange={submit}
        className={`pill-filter ${v.amount ? "on" : ""}`}
      >
        <option value="">Requested</option>
        {amounts.map((a) => (
          <option key={a.key} value={a.key}>
            {a.label}
          </option>
        ))}
      </select>
      <select
        name="default"
        defaultValue={v.inDefault}
        aria-label="In default with a funder"
        onChange={submit}
        className={`pill-filter ${v.inDefault ? "on" : ""}`}
      >
        <option value="">Default</option>
        <option value="only">Default only</option>
        <option value="hide">Hide default</option>
      </select>
      {toggle("offer", v.offer, "Has offer")}
      {toggle("back", v.back, "Brought back")}
      {toggle("quiet", v.quiet, "Quiet")}
      {active ? (
        <a className="small muted" href={clearHref}>
          Clear
        </a>
      ) : null}
    </form>
  );
}
