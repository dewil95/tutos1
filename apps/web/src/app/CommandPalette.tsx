"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { searchDeals, type DealHit } from "./actions";

const PAGES = [
  { label: "Deals", href: "/" },
  { label: "Board", href: "/?view=board" },
  { label: "My deals", href: "/?rep=me" },
  { label: "Needs follow-up", href: "/?attention=1" },
  { label: "New deal", href: "/deals/new" },
  { label: "Lenders", href: "/lenders" },
  { label: "Closed deals", href: "/?show=closed" },
  { label: "Settings", href: "/settings" },
];

interface Item {
  label: string;
  href: string;
  hint: string;
}

/**
 * Ctrl+K (Cmd+K on a Mac) from any page: type a business name or a page, arrows to pick,
 * Enter to go. The button in the sidebar opens the same box.
 */
export function CommandPalette() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState("");
  const [hits, setHits] = useState<DealHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [at, setAt] = useState(0);

  const open = () => {
    if (dialog.current?.open) return;
    setText("");
    setHits([]);
    setAt(0);
    dialog.current?.showModal();
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Look the name up a moment after the typing stops; an older answer never replaces a newer one.
  useEffect(() => {
    const q = text.trim();
    if (q.length < 2) {
      setHits([]);
      setBusy(false);
      return;
    }
    let stale = false;
    setBusy(true);
    const timer = setTimeout(() => {
      searchDeals(q)
        .then((found) => {
          if (!stale) setHits(found);
        })
        .catch(() => {
          if (!stale) setHits([]);
        })
        .finally(() => {
          if (!stale) setBusy(false);
        });
    }, 180);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [text]);

  const items = useMemo<Item[]>(() => {
    const q = text.trim().toLowerCase();
    const pages = PAGES.filter((p) => !q || p.label.toLowerCase().includes(q)).map((p) => ({
      ...p,
      hint: "Go to",
    }));
    const deals = hits.map((h) => ({ label: h.name, href: `/deals/${h.id}`, hint: h.where }));
    return [...deals, ...pages];
  }, [text, hits]);
  const current = Math.min(at, Math.max(0, items.length - 1));

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length)
        setAt((current + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = items[current];
      if (item) window.location.assign(item.href);
    }
  };

  return (
    <>
      <button type="button" className="palette-open" onClick={open}>
        <span>Search</span>
        <kbd>Ctrl K</kbd>
      </button>
      <dialog
        ref={dialog}
        className="palette"
        aria-label="Search deals and pages"
        onClick={(e) => {
          if (e.target === dialog.current) dialog.current?.close();
        }}
      >
        <input
          type="search"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setAt(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Business name or page"
          aria-label="Business name or page"
          autoComplete="off"
          autoFocus
        />
        <ul role="listbox" aria-label="Results">
          {items.map((item, i) => (
            <li key={item.href} role="option" aria-selected={i === current}>
              <a href={item.href} onMouseEnter={() => setAt(i)}>
                <span className="label">{item.label}</span>
                <span className="hint">{item.hint}</span>
              </a>
            </li>
          ))}
          {items.length === 0 ? (
            <li className="none">{busy ? "Searching…" : "Nothing matches."}</li>
          ) : null}
        </ul>
        <p className="keys">
          <kbd>↑</kbd>
          <kbd>↓</kbd> pick · <kbd>Enter</kbd> open · <kbd>Esc</kbd> close
        </p>
      </dialog>
    </>
  );
}
