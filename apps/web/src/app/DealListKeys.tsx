"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** What the drawer shows about a deal: everything already on the list, read-only. */
export interface DealPeek {
  id: string;
  name: string;
  legalName: string | null;
  stage: string;
  requested: string;
  grade: string | null;
  rep: string | null;
  /** The business is marked as in default with a funder. */
  defaulted?: boolean;
  /** 2 or more: the business was brought back for another round. */
  round?: number;
  status: { label: string; tone: string } | null;
  offer: string | null;
  lenders: {
    sent: number;
    offers: number;
    review: number;
    expired: number;
    declined: number;
    silent: number;
  };
  lastActivity: string;
  inStage: string;
}

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName));

/**
 * The keyboard and the drawer of the deals list. J and K move down and up the rows, Enter opens
 * the deal, Space shows it in the drawer without leaving the list, X ticks it for a bulk change,
 * / goes to the search box, Esc closes the drawer. A click on a row (not on its name) opens the
 * drawer too. The rows themselves stay as the server rendered them.
 */
export function DealListKeys({ deals }: { deals: DealPeek[] }) {
  const [active, setActive] = useState<string | null>(null);
  const [peek, setPeek] = useState<string | null>(null);
  const [ticked, setTicked] = useState(0);
  const state = useRef({ active, peek });
  state.current = { active, peek };

  const rows = () => [...document.querySelectorAll<HTMLTableRowElement>("table.deals tbody tr")];
  const boxes = () => [
    ...document.querySelectorAll<HTMLInputElement>('table.deals tbody input[name="id"]'),
  ];
  const count = useCallback(() => {
    const all = boxes();
    const on = all.filter((b) => b.checked).length;
    setTicked(on);
    const head = document.querySelector<HTMLInputElement>("table.deals thead input.all");
    if (head) {
      head.checked = on > 0 && on === all.length;
      head.indeterminate = on > 0 && on < all.length;
    }
  }, []);

  const go = useCallback((id: string | null, scroll: boolean) => {
    setActive(id);
    if (state.current.peek) setPeek(id);
    for (const tr of rows()) {
      const on = tr.dataset.id === id;
      tr.classList.toggle("active", on);
      if (on && scroll) tr.scrollIntoView({ block: "nearest" });
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" && state.current.peek) {
        setPeek(null);
        return;
      }
      if (typing(e.target)) return;
      const list = rows();
      if (list.length === 0) return;
      const i = list.findIndex((tr) => tr.dataset.id === state.current.active);
      const key = e.key.toLowerCase();
      if (key === "j" || key === "k") {
        const next = key === "j" ? Math.min(list.length - 1, i + 1) : Math.max(0, i - 1);
        go(list[next]!.dataset.id!, true);
      } else if (key === "/") {
        document.querySelector<HTMLInputElement>('.filters input[type="search"]')?.focus();
      } else if (i < 0) {
        return;
      } else if (key === "enter") {
        window.location.assign(`/deals/${list[i]!.dataset.id}`);
      } else if (key === " ") {
        setPeek(state.current.peek ? null : list[i]!.dataset.id!);
      } else if (key === "x") {
        const box = list[i]!.querySelector<HTMLInputElement>('input[name="id"]');
        if (box) box.checked = !box.checked;
        count();
      } else {
        return;
      }
      e.preventDefault();
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      const tr = target.closest<HTMLTableRowElement>("table.deals tbody tr");
      if (!tr || target.closest("a, input, label, button, select")) return;
      setPeek(tr.dataset.id!);
      go(tr.dataset.id!, false);
    };
    const onChange = (e: Event) => {
      const target = e.target as HTMLInputElement;
      if (target.matches("table.deals thead input.all"))
        for (const b of boxes()) b.checked = target.checked;
      if (target.closest("table.deals")) count();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("click", onClick);
    document.addEventListener("change", onChange);
    count(); // the browser may bring ticks back after a reload
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("click", onClick);
      document.removeEventListener("change", onChange);
    };
  }, [go, count]);

  const clear = () => {
    for (const b of boxes()) b.checked = false;
    count();
  };
  const d = deals.find((x) => x.id === peek);
  const l = d?.lenders;

  return (
    <>
      <span className="bulk-count" aria-live="polite">
        {ticked} selected
        <button type="button" className="link" onClick={clear}>
          Clear
        </button>
      </span>
      {d && l ? (
        <aside className="drawer" aria-label={`${d.name} at a glance`}>
          <header>
            <div>
              <h2>{d.name}</h2>
              {d.legalName ? <div className="small faint">{d.legalName}</div> : null}
            </div>
            <button type="button" className="link" onClick={() => setPeek(null)} aria-label="Close">
              Close
            </button>
          </header>
          {d.status ? <span className={`st ${d.status.tone}`}>{d.status.label}</span> : null}
          {d.defaulted ? <span className="st bad default-mark">Default</span> : null}
          {(d.round ?? 1) > 1 ? (
            <span className="st wait default-mark">Round {d.round}</span>
          ) : null}
          <dl>
            <div>
              <dt>Stage</dt>
              <dd>{d.stage}</dd>
            </div>
            <div>
              <dt>In stage</dt>
              <dd>{d.inStage}</dd>
            </div>
            <div>
              <dt>Last activity</dt>
              <dd>{d.lastActivity}</dd>
            </div>
            <div>
              <dt>Requested</dt>
              <dd>{d.requested}</dd>
            </div>
            <div>
              <dt>Largest offer</dt>
              <dd className={d.offer ? "good" : ""}>{d.offer ?? "none yet"}</dd>
            </div>
            <div>
              <dt>Grade</dt>
              <dd>{d.grade ?? "—"}</dd>
            </div>
            <div>
              <dt>Rep</dt>
              <dd>{d.rep ?? "unassigned"}</dd>
            </div>
          </dl>
          <h3>Lenders</h3>
          {l.sent === 0 ? (
            <p className="small faint">Not sent to any lender yet.</p>
          ) : (
            <dl>
              <div>
                <dt>Sent</dt>
                <dd>{l.sent}</dd>
              </div>
              <div>
                <dt>Offers</dt>
                <dd>{l.offers}</dd>
              </div>
              <div>
                <dt>In review</dt>
                <dd>{l.review}</dd>
              </div>
              {l.expired ? (
                <div>
                  <dt>Expired offers</dt>
                  <dd>{l.expired}</dd>
                </div>
              ) : null}
              <div>
                <dt>Declined</dt>
                <dd>{l.declined}</dd>
              </div>
              <div>
                <dt>No reply</dt>
                <dd>{l.silent}</dd>
              </div>
            </dl>
          )}
          <footer>
            <a className="button primary" href={`/deals/${d.id}`}>
              Open deal
            </a>
            <a className="button" href={`/deals/${d.id}#lenders`}>
              Lenders
            </a>
            <a className="button" href={`/deals/${d.id}#files`}>
              Files
            </a>
          </footer>
          <p className="small faint keys">
            <kbd>J</kbd> <kbd>K</kbd> next and previous · <kbd>Enter</kbd> open · <kbd>Esc</kbd>{" "}
            close
          </p>
        </aside>
      ) : null}
    </>
  );
}
